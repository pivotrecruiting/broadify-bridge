const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const test = require("node:test");

const {
  STEPS,
  computeStepDelta,
  outsideRepoError,
  parseArgs,
  readContinuity,
  renderMarkdown,
  reportFileStem,
  runMeasurement,
} = require("./measure-meeting-continuity.cjs");

const repoRoot = path.join(__dirname, "..");
const KEY_A = "usb-camera-key";
const KEY_B = "builtin-camera-key";

const exits = (overrides = {}) => ({
  stopped: 0,
  crashed: 0,
  control_channel_lost: 0,
  start_failed: 0,
  ...overrides,
});

const snapshot = ({
  starts = 1,
  exitCounts = exits(),
  helper = {},
  noHelper = false,
} = {}) => ({
  helper_process: { starts, exits: exitCounts },
  helper: noHelper
    ? null
    : {
        camera_sessions: {
          [KEY_A]: { session_token: "aa-1", opens: 1, closes: 0 },
          [KEY_B]: { session_token: "aa-2", opens: 1, closes: 0 },
        },
        program_camera: {
          current_ms: 30,
          max_ms: 900,
          max_10s_ms: 40,
          stale_total_ms: 1200,
        },
        vcam_raw_connects: 1,
        ticks_without_camera_layer: 2,
        ...helper,
      },
});

test("results go under the home folder unless --out says otherwise", () => {
  assert.deepEqual(parseArgs([], "/home/someone"), {
    outDir: path.join("/home/someone", "broadify-messungen"),
    bridgeUrl: "http://127.0.0.1:8787",
  });
  const custom = parseArgs(
    ["--out", "/tmp/messung", "--bridge", "http://127.0.0.1:9000"],
    "/home/someone",
  );
  assert.equal(custom.outDir, path.resolve("/tmp/messung"));
  assert.equal(custom.bridgeUrl, "http://127.0.0.1:9000");
  assert.match(parseArgs(["--verbose"]).error, /Unbekanntes Argument/);
  assert.match(parseArgs(["--out"]).error, /braucht einen Wert/);
});

test("a folder inside the repository is refused", () => {
  assert.match(outsideRepoError(repoRoot, repoRoot), /liegt im Repository/);
  assert.match(
    outsideRepoError(path.join(repoRoot, "docs", "messung"), repoRoot),
    /liegt im Repository/,
  );
  assert.equal(
    outsideRepoError(path.join(repoRoot, "..", "messung"), repoRoot),
    null,
  );
  assert.equal(
    outsideRepoError("/home/someone/broadify-messungen", repoRoot),
    null,
  );
});

test("file names carry time and platform only", () => {
  assert.equal(
    reportFileStem(new Date("2026-12-10T14:03:22.517Z"), "darwin"),
    "kontinuitaet-2026-12-10T14-03-22Z-darwin",
  );
});

test("deltas within one helper process", () => {
  const before = snapshot();
  const after = snapshot({
    helper: {
      camera_sessions: {
        [KEY_A]: { session_token: "aa-3", opens: 2, closes: 1 },
        [KEY_B]: { session_token: "aa-2", opens: 1, closes: 0 },
      },
      program_camera: {
        current_ms: 31,
        max_ms: 900,
        max_10s_ms: 35,
        stale_total_ms: 1500,
      },
      vcam_raw_connects: 2,
      ticks_without_camera_layer: 5,
    },
  });
  const samples = [
    { at_ms: 1000, starts: 1, current_ms: 400, max_10s_ms: 420 },
    { at_ms: 2000, error: "HTTP 500" },
  ];
  assert.deepEqual(computeStepDelta(before, after, samples), {
    helper_starts: 0,
    helper_exits: exits(),
    helper_restarted: false,
    counts_since_helper_start: false,
    camera_sessions: {
      [KEY_A]: { opened: 1, closed: 1, token_changed: true },
      [KEY_B]: { opened: 0, closed: 0, token_changed: false },
    },
    sessions_opened: 1,
    sessions_closed: 1,
    vcam_raw_connects: 1,
    ticks_without_camera_layer: 3,
    max_age_ms: 420,
    stale_ms: 300,
  });
});

test("a new all-time maximum is the step's maximum age", () => {
  const after = snapshot({
    helper: {
      program_camera: {
        current_ms: 30,
        max_ms: 2500,
        max_10s_ms: 40,
        stale_total_ms: 3400,
      },
    },
  });
  assert.equal(computeStepDelta(snapshot(), after, []).max_age_ms, 2500);
  assert.equal(computeStepDelta(snapshot(), snapshot(), []).max_age_ms, 40);
});

test("after a helper restart the helper counts start over", () => {
  const before = snapshot();
  const after = snapshot({
    starts: 2,
    exitCounts: exits({ crashed: 1 }),
    helper: {
      camera_sessions: {
        [KEY_A]: { session_token: "bb-1", opens: 1, closes: 0 },
      },
      program_camera: {
        current_ms: 20,
        max_ms: 3100,
        max_10s_ms: 3100,
        stale_total_ms: 2900,
      },
      vcam_raw_connects: 1,
      ticks_without_camera_layer: 0,
    },
  });
  const delta = computeStepDelta(before, after, []);
  assert.equal(delta.helper_starts, 1);
  assert.deepEqual(delta.helper_exits, exits({ crashed: 1 }));
  assert.equal(delta.helper_restarted, true);
  assert.equal(delta.counts_since_helper_start, true);
  assert.deepEqual(delta.camera_sessions, {
    [KEY_A]: { opened: 1, closed: 0, token_changed: true },
  });
  assert.equal(delta.vcam_raw_connects, 1);
  assert.equal(delta.stale_ms, 2900);
  assert.equal(delta.max_age_ms, 3100);
  // A restart seen only in a sample (the counter went up and the step's
  // after read hit the same count) is a restart too.
  const sampled = computeStepDelta(before, snapshot({ starts: 1 }), [
    { at_ms: 1000, starts: 2 },
  ]);
  assert.equal(sampled.helper_restarted, true);
  assert.equal(sampled.counts_since_helper_start, true);
});

test("without a helper after the step the helper columns are empty", () => {
  const delta = computeStepDelta(
    snapshot(),
    snapshot({ exitCounts: exits({ crashed: 1 }), noHelper: true }),
    [],
  );
  assert.equal(delta.sessions_opened, null);
  assert.equal(delta.max_age_ms, null);
  assert.deepEqual(delta.helper_exits, exits({ crashed: 1 }));
});

test("the table has one row per step and no device keys", () => {
  const steady = computeStepDelta(snapshot(), snapshot(), []);
  const restarted = computeStepDelta(
    snapshot(),
    snapshot({ starts: 2, exitCounts: exits({ crashed: 1 }) }),
    [],
  );
  const gone = computeStepDelta(snapshot(), snapshot({ noHelper: true }), []);
  const markdown = renderMarkdown({
    platform: "darwin",
    bridge_url: "http://127.0.0.1:8787",
    started_at: "2026-12-10T14:03:22.000Z",
    steps: [
      { title: "Kamerawechsel", delta: steady },
      { title: "Helfer-Abbruch", delta: restarted },
      { title: "Standbild 60 Sekunden", delta: gone },
    ],
  });
  assert.match(
    markdown,
    /\| Schritt \| Helfer-Starts \| Helfer-Enden \| Kamera-Sitzungen auf \/ zu \|/,
  );
  assert.ok(
    markdown.includes("| Kamerawechsel | 0 | 0 | 0 / 0 | 0 | 0 | 40 | 0 |"),
  );
  assert.ok(
    markdown.includes(
      "| Helfer-Abbruch | 1 | 1 crashed | 2* / 0* | 1* | 2* | 900 | 1200* |",
    ),
  );
  assert.ok(
    markdown.includes("| Standbild 60 Sekunden | 0 | 0 | – | – | – | – | – |"),
  );
  assert.ok(!markdown.includes(KEY_A) && !markdown.includes(KEY_B));
});

test("every step has its row in the continuity contract", () => {
  const contract = fs.readFileSync(
    path.join(
      repoRoot,
      "docs",
      "bridge",
      "features",
      "meeting-continuity-contract.md",
    ),
    "utf8",
  );
  // Column "Test" of the contract table: | Ausloeser | Erlaubt | Beleg | Test | Stand heute |
  const testCells = contract
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .map((line) => line.split("|"))
    .filter((cells) => cells.length === 7)
    .map((cells) => cells[4]);
  assert.equal(new Set(STEPS.map((step) => step.id)).size, STEPS.length);
  for (const step of STEPS) {
    assert.ok(
      testCells.some((cell) => cell.includes(`\`${step.id}\``)),
      `${step.id} has no row in the contract table`,
    );
  }
});

test("a step reads before, polls while the person acts, and reads after", async () => {
  let clock = 0;
  let reads = 0;
  let enters = 0;
  let finishAction = null;
  const report = { steps: [] };
  const printed = [];
  const saved = [];
  const read = async () => {
    reads += 1;
    // The person presses Enter during the second poll of the action step.
    if (reads === 3) {
      finishAction();
    }
    return snapshot();
  };
  await runMeasurement({
    steps: [
      {
        id: "camera_switch",
        title: "Kamerawechsel",
        kind: "action",
        lines: ["Los."],
      },
      {
        id: "static_picture_60s",
        title: "Standbild",
        kind: "hold",
        holdMs: 3000,
        lines: ["Warte."],
      },
    ],
    read,
    // The action step's Enter comes during its polls, the hold step's at once.
    waitForEnter: () => {
      enters += 1;
      return enters === 1
        ? new Promise((resolve) => {
            finishAction = resolve;
          })
        : Promise.resolve();
    },
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    print: (text) => printed.push(text),
    save: (current) => saved.push(current.steps.length),
    report,
    pollIntervalMs: 1000,
  });
  assert.deepEqual(saved, [1, 2]);
  assert.deepEqual(
    report.steps.map((step) => step.id),
    ["camera_switch", "static_picture_60s"],
  );
  const [action, hold] = report.steps;
  assert.equal(enters, 2);
  assert.equal(action.samples.length, 2);
  assert.deepEqual(action.samples[0], {
    at_ms: 1000,
    starts: 1,
    current_ms: 30,
    max_10s_ms: 40,
  });
  // The hold step waits its full time after the Enter, polling once a second.
  assert.equal(hold.duration_ms, 3000);
  assert.deepEqual(
    hold.samples.map((sample) => sample.at_ms),
    [1000, 2000, 3000],
  );
  assert.equal(hold.delta.helper_starts, 0);
  assert.ok(printed.includes("\nSchritt 1 von 2: Kamerawechsel"));
  assert.ok(printed.includes("  Warte."));
});

test("the bridge route is read over HTTP and a failure is reported", async (t) => {
  const answers = [
    { status: 200, body: JSON.stringify(snapshot()) },
    { status: 403, body: JSON.stringify({ success: false }) },
    { status: 200, body: "{}" },
  ];
  const paths = [];
  const server = http.createServer((request, response) => {
    paths.push(request.url);
    const answer = answers.shift();
    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(answer.body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await readContinuity(url), snapshot());
  await assert.rejects(readContinuity(url), /HTTP 403/);
  await assert.rejects(readContinuity(url), /helper_process/);
  assert.deepEqual(paths, [
    "/meeting/continuity",
    "/meeting/continuity",
    "/meeting/continuity",
  ]);
});

test("a failed read is tried again before it ends the session", async () => {
  const step = {
    id: "web_reload",
    title: "Web-App neu laden",
    kind: "action",
    lines: [],
  };
  const pauses = [];
  const run = (read) =>
    runMeasurement({
      steps: [step],
      read,
      waitForEnter: () => Promise.resolve(),
      sleep: async (ms) => {
        pauses.push(ms);
      },
      now: () => 0,
      print: () => {},
      save: () => {},
      report: { steps: [] },
    });
  let calls = 0;
  const report = await run(async () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("ECONNREFUSED");
    }
    return snapshot();
  });
  assert.equal(report.steps.length, 1);
  assert.equal(report.steps[0].delta.sessions_opened, 0);
  assert.equal(pauses[0], 1000);
  await assert.rejects(
    run(async () => {
      throw new Error("ECONNREFUSED");
    }),
    /ECONNREFUSED/,
  );
});
