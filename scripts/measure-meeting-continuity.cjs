#!/usr/bin/env node
/**
 * Guided measurement of the meeting continuity counters around the triggers
 * of docs/bridge/features/meeting-continuity-contract.md: camera sessions
 * opened and closed, helper starts and exits, virtual-camera connects, ticks
 * without a camera picture and the age of the camera picture on air.
 *
 * Reads GET /meeting/continuity of the local bridge before and after each
 * step and once a second in between. Writes JSON and a Markdown table into a
 * folder outside the repository after every step.
 *
 *   node scripts/measure-meeting-continuity.cjs [--out <folder>] [--bridge <url>]
 *
 * Defaults: ~/broadify-messungen, http://127.0.0.1:8787.
 */
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:8787";
const DEFAULT_OUT_DIRNAME = "broadify-messungen";
const REPORT_FORMAT = "broadify-meeting-continuity/1";
const POLL_INTERVAL_MS = 1000;
const READ_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 5000;
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * The triggers, in the order of the session. `action`: counters before, the
 * person acts and presses Enter, counters after. `hold`: the person prepares
 * and presses Enter, then the script waits `holdMs` between before and after.
 */
const STEPS = Object.freeze([
  {
    id: "camera_switch",
    title: "Kamerawechsel",
    kind: "action",
    lines: [
      "Schneide in der Web-App auf die andere offene Kamera.",
      "Warte, bis sie im Bild ist. Drücke dann Enter.",
    ],
  },
  {
    id: "keying_on_off",
    title: "Keying an und aus",
    kind: "action",
    lines: [
      "Schalte Keying ein. Warte fünf Sekunden.",
      "Schalte Keying wieder aus.",
      "Warte, bis das Bild ruhig ist. Drücke dann Enter.",
    ],
  },
  {
    id: "format_switch",
    title: "Formatwechsel",
    kind: "action",
    lines: [
      "Wechsle das Format, zum Beispiel von Querformat zu Hochformat.",
      "Warte, bis das Bild wieder da ist. Drücke dann Enter.",
    ],
  },
  {
    id: "web_reload",
    title: "Web-App neu laden",
    kind: "action",
    lines: [
      "Lade die Web-App neu (Cmd+R oder F5).",
      "Warte, bis sie wieder verbunden ist. Drücke dann Enter.",
    ],
  },
  {
    id: "helper_kill",
    title: "Helfer-Abbruch",
    kind: "action",
    lines: [
      "Beende den Meeting-Helfer hart.",
      "macOS: Aktivitätsanzeige, BroadifyMeetingHelper, Sofort beenden.",
      "Windows: Task-Manager, meeting-helper.exe, Task beenden.",
      "Warte, bis das Bild zurück ist. Drücke dann Enter.",
    ],
  },
  {
    id: "static_picture_60s",
    title: "Standbild 60 Sekunden",
    kind: "hold",
    holdMs: 60_000,
    lines: [
      "Schalte die Kamera aus. Im Programm bleibt ein Standbild.",
      "Teams oder Zoom zeigt weiter die Broadify-Kamera.",
      "Drücke Enter. Das Skript wartet dann 60 Sekunden.",
    ],
  },
]);

const USAGE =
  "Aufruf: node scripts/measure-meeting-continuity.cjs [--out <Ordner>] [--bridge <URL>]";

/** Parses the arguments; returns `{ outDir, bridgeUrl }` or `{ error }`. */
function parseArgs(argv, homedir = os.homedir()) {
  const result = {
    outDir: path.join(homedir, DEFAULT_OUT_DIRNAME),
    bridgeUrl: DEFAULT_BRIDGE_URL,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg !== "--out" && arg !== "--bridge") {
      return { error: `Unbekanntes Argument: ${arg}\n${USAGE}` };
    }
    const value = argv[index + 1];
    if (!value) {
      return { error: `${arg} braucht einen Wert.\n${USAGE}` };
    }
    index += 1;
    if (arg === "--out") {
      result.outDir = path.resolve(value);
    } else {
      result.bridgeUrl = value;
    }
  }
  return result;
}

/** Why `outDir` may not take the results (inside the repository), or null. */
function outsideRepoError(outDir, repoRoot = REPO_ROOT) {
  const relative = path.relative(path.resolve(repoRoot), path.resolve(outDir));
  const inside =
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative));
  return inside
    ? `Der Ordner ${outDir} liegt im Repository. Messwerte gehören nicht ins Repository.`
    : null;
}

/** File name without extension: time and platform, never a device name. */
function reportFileStem(startedAt, platform) {
  const stamp = startedAt
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/:/g, "-");
  return `kontinuitaet-${stamp}-${platform}`;
}

const sum = (values) => values.reduce((total, value) => total + value, 0);

/**
 * Counter changes of one step. Helper-side values are differences within one
 * helper process; after a helper restart (or without a helper before) they
 * count since the new helper started (`counts_since_helper_start`). Without a
 * helper after the step they are null. `max_age_ms` is the highest camera
 * picture age seen: every sample's `max_10s_ms` and, when it grew, `max_ms`.
 */
function computeStepDelta(before, after, samples = []) {
  const bridgeBefore = before.helper_process;
  const bridgeAfter = after.helper_process;
  const helperExits = {};
  for (const [reason, count] of Object.entries(bridgeAfter.exits)) {
    helperExits[reason] = count - (bridgeBefore.exits[reason] ?? 0);
  }
  const delta = {
    helper_starts: bridgeAfter.starts - bridgeBefore.starts,
    helper_exits: helperExits,
    helper_restarted:
      bridgeAfter.starts !== bridgeBefore.starts ||
      samples.some(
        (sample) =>
          sample.starts !== undefined && sample.starts !== bridgeBefore.starts,
      ),
    counts_since_helper_start: false,
    camera_sessions: null,
    sessions_opened: null,
    sessions_closed: null,
    vcam_raw_connects: null,
    ticks_without_camera_layer: null,
    max_age_ms: null,
    stale_ms: null,
  };
  const helper = after.helper;
  if (!helper) {
    return delta;
  }
  const base = delta.helper_restarted ? null : before.helper;
  delta.counts_since_helper_start = base === null;
  delta.camera_sessions = {};
  for (const [stableKey, sessions] of Object.entries(helper.camera_sessions)) {
    const was = base?.camera_sessions[stableKey];
    delta.camera_sessions[stableKey] = {
      opened: sessions.opens - (was?.opens ?? 0),
      closed: sessions.closes - (was?.closes ?? 0),
      token_changed: was?.session_token !== sessions.session_token,
    };
  }
  const sessions = Object.values(delta.camera_sessions);
  delta.sessions_opened = sum(sessions.map((entry) => entry.opened));
  delta.sessions_closed = sum(sessions.map((entry) => entry.closed));
  delta.vcam_raw_connects =
    helper.vcam_raw_connects - (base?.vcam_raw_connects ?? 0);
  delta.ticks_without_camera_layer =
    helper.ticks_without_camera_layer - (base?.ticks_without_camera_layer ?? 0);
  delta.stale_ms =
    helper.program_camera.stale_total_ms -
    (base?.program_camera.stale_total_ms ?? 0);
  const ages = [helper.program_camera.max_10s_ms];
  for (const sample of samples) {
    if (typeof sample.max_10s_ms === "number") {
      ages.push(sample.max_10s_ms);
    }
  }
  if (!base || helper.program_camera.max_ms > base.program_camera.max_ms) {
    ages.push(helper.program_camera.max_ms);
  }
  delta.max_age_ms = Math.max(...ages);
  return delta;
}

const cell = (value, sinceStart) =>
  value === null ? "–" : `${value}${sinceStart ? "*" : ""}`;

const exitsCell = (exits) => {
  const named = Object.entries(exits)
    .filter(([, count]) => count !== 0)
    .map(([reason, count]) => `${count} ${reason}`);
  return named.length > 0 ? named.join(", ") : "0";
};

const tableRow = (cells) => `| ${cells.join(" | ")} |`;

const TABLE_HEADER = [
  "Schritt",
  "Helfer-Starts",
  "Helfer-Enden",
  "Kamera-Sitzungen auf / zu",
  "VCam-Verbindungen",
  "Takte ohne Kamerabild",
  "Bildalter max (ms)",
  "Bild älter als 250 ms (ms)",
];

/** The Markdown summary: one row per step, totals only (no device keys). */
function renderMarkdown(report) {
  const rows = report.steps.map(({ title, delta }) => {
    const since = delta.counts_since_helper_start;
    return tableRow([
      title,
      delta.helper_starts,
      exitsCell(delta.helper_exits),
      delta.sessions_opened === null
        ? "–"
        : `${cell(delta.sessions_opened, since)} / ${cell(delta.sessions_closed, since)}`,
      cell(delta.vcam_raw_connects, since),
      cell(delta.ticks_without_camera_layer, since),
      cell(delta.max_age_ms, false),
      cell(delta.stale_ms, since),
    ]);
  });
  return [
    "# Kamera-Kontinuität: Messung",
    "",
    `Plattform: ${report.platform}. Bridge: ${report.bridge_url}. Start: ${report.started_at}.`,
    "",
    tableRow(TABLE_HEADER),
    tableRow(TABLE_HEADER.map(() => "---")),
    ...rows,
    "",
    "`*` zählt seit dem Start des neuen Helfers (Helfer neu gestartet oder vorher keiner). `–` heißt: kein Helfer nach dem Schritt.",
    "Bildalter max: höchstes `max_10s_ms` während des Schritts; es kann bis zu 10 s vor dem Schritt einschließen.",
    "Die erlaubten Werte je Schritt stehen in `docs/bridge/features/meeting-continuity-contract.md`.",
    "",
  ].join("\n");
}

/** GET /meeting/continuity of the bridge as an object; rejects on any failure. */
function readContinuity(bridgeUrl, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const request = http.get(
      new URL("/meeting/continuity", bridgeUrl),
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error(`HTTP ${response.statusCode}`));
            return;
          }
          try {
            const parsed = JSON.parse(body);
            if (typeof parsed?.helper_process?.starts !== "number") {
              reject(new Error("Antwort ohne helper_process"));
              return;
            }
            resolve(parsed);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`keine Antwort nach ${timeoutMs} ms`));
    });
    request.on("error", reject);
  });
}

/** `read()` with up to READ_ATTEMPTS tries, `pauseMs` apart. */
async function readWithRetry(read, sleep, pauseMs) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await read();
    } catch (error) {
      if (attempt >= READ_ATTEMPTS) {
        throw error;
      }
      await sleep(pauseMs);
    }
  }
}

/**
 * Runs the steps. Every dependency is injected: `read()` the counters,
 * `waitForEnter()`, `sleep(ms)`, `now()` in ms, `print(text)`, and
 * `save(report)` after every step.
 */
async function runMeasurement({
  steps = STEPS,
  read,
  waitForEnter,
  sleep,
  now,
  print,
  save,
  report,
  pollIntervalMs = POLL_INTERVAL_MS,
}) {
  for (const [index, step] of steps.entries()) {
    print(`\nSchritt ${index + 1} von ${steps.length}: ${step.title}`);
    for (const line of step.lines) {
      print(`  ${line}`);
    }
    const samples = [];
    let startedAt = now();
    const sample = async () => {
      const at_ms = now() - startedAt;
      try {
        const snapshot = await read();
        samples.push({
          at_ms,
          starts: snapshot.helper_process.starts,
          current_ms: snapshot.helper?.program_camera.current_ms ?? null,
          max_10s_ms: snapshot.helper?.program_camera.max_10s_ms ?? null,
        });
      } catch (error) {
        samples.push({ at_ms, error: error.message });
      }
    };
    let before;
    if (step.kind === "hold") {
      await waitForEnter();
      before = await readWithRetry(read, sleep, pollIntervalMs);
      startedAt = now();
      const endAt = startedAt + step.holdMs;
      let nextNotice = startedAt + 10_000;
      while (now() < endAt) {
        await sleep(Math.min(pollIntervalMs, endAt - now()));
        await sample();
        if (now() >= nextNotice && now() < endAt) {
          print(`  Noch ${Math.ceil((endAt - now()) / 1000)} Sekunden.`);
          nextNotice += 10_000;
        }
      }
    } else {
      before = await readWithRetry(read, sleep, pollIntervalMs);
      startedAt = now();
      let entered = false;
      const enter = waitForEnter().then(() => {
        entered = true;
      });
      while (!entered) {
        await Promise.race([enter, sleep(pollIntervalMs)]);
        if (!entered) {
          await sample();
        }
      }
    }
    const after = await readWithRetry(read, sleep, pollIntervalMs);
    report.steps.push({
      id: step.id,
      title: step.title,
      duration_ms: now() - startedAt,
      before,
      after,
      samples,
      delta: computeStepDelta(before, after, samples),
    });
    save(report);
  }
  return report;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.error) {
    console.error(args.error);
    return 2;
  }
  const repoError = outsideRepoError(args.outDir);
  if (repoError) {
    console.error(repoError);
    return 2;
  }
  let first;
  try {
    first = await readContinuity(args.bridgeUrl);
  } catch (error) {
    console.error(
      `Die Bridge antwortet nicht unter ${args.bridgeUrl}: ${error.message}`,
    );
    return 1;
  }
  const startedAt = new Date();
  const stem = reportFileStem(startedAt, process.platform);
  const jsonPath = path.join(args.outDir, `${stem}.json`);
  const markdownPath = path.join(args.outDir, `${stem}.md`);
  const report = {
    format: REPORT_FORMAT,
    started_at: startedAt.toISOString(),
    finished_at: null,
    platform: process.platform,
    bridge_url: args.bridgeUrl,
    steps: [],
  };
  const save = (current) => {
    fs.mkdirSync(args.outDir, { recursive: true });
    fs.writeFileSync(jsonPath, `${JSON.stringify(current, null, 2)}\n`);
    fs.writeFileSync(markdownPath, renderMarkdown(current));
  };

  console.log("Messung der Kamera-Kontinuität.");
  console.log("Vorbereitung:");
  console.log("  Broadify Bridge läuft. Das Meeting ist gestartet.");
  console.log("  Zwei Kameras sind offen (Mehrkamera).");
  console.log("  Teams oder Zoom zeigt die Broadify-Kamera.");
  console.log("  Die Web-App ist offen.");
  console.log("Jeder Schritt braucht ein Enter. Ctrl+C bricht ab.");
  console.log(`Ergebnisse: ${args.outDir}`);
  if (!first.helper) {
    console.log(
      "Achtung: Der Meeting-Helfer läuft nicht. Starte zuerst das Meeting.",
    );
  }

  const input = readline.createInterface({ input: process.stdin });
  input.on("close", () => {
    console.log("\nEingabe beendet. Bis hier ist alles gespeichert.");
    process.exit(130);
  });
  await runMeasurement({
    read: () => readContinuity(args.bridgeUrl),
    waitForEnter: () => new Promise((resolve) => input.once("line", resolve)),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Math.round(performance.now()),
    print: (text) => console.log(text),
    save,
    report,
  });
  report.finished_at = new Date().toISOString();
  save(report);
  input.removeAllListeners("close");
  input.close();
  console.log(`\n${renderMarkdown(report)}`);
  console.log(`Gespeichert: ${jsonPath}`);
  console.log(`Gespeichert: ${markdownPath}`);
  return 0;
}

module.exports = {
  STEPS,
  computeStepDelta,
  outsideRepoError,
  parseArgs,
  readContinuity,
  renderMarkdown,
  reportFileStem,
  runMeasurement,
};

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`Abbruch: ${error.message}`);
      process.exit(1);
    },
  );
}
