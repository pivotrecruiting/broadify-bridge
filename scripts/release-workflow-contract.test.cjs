const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { resolveReleaseTag } = require("./lib/release-tag-policy.cjs");

const root = path.resolve(__dirname, "..");
const workflowDir = path.join(root, ".github", "workflows");
const workflows = fs.readdirSync(workflowDir).filter((file) => file.endsWith(".yml"));
const read = (file) => fs.readFileSync(path.join(workflowDir, file), "utf8");

const SIGNING_SECRETS = [
  "CSC_LINK",
  "CSC_KEY_PASSWORD",
  "APPLE_API_KEY",
  "APPLE_API_KEY_ID",
  "APPLE_API_ISSUER",
  "VCAM_APP_PROVISION_PROFILE",
  "AZURE_TENANT_ID",
  "AZURE_CLIENT_ID",
  "AZURE_CLIENT_SECRET",
];
const SIGNING_STEPS = new Set([
  "Validate macOS release secrets",
  "Validate Windows release secrets",
  "Validate signing configuration",
  "Diagnose Windows Trusted Signing context",
  "Import macOS signing certificate for native helper codesign",
  "Import macOS signing certificate",
  "Prepare Apple notary API key file",
  "Install vcam provisioning profile (macOS)",
  "Build Electron App",
]);

const tag = (packageVersion, change = {}) => ({
  refType: "tag",
  refName: `v${packageVersion}`,
  packageVersion,
  isOnMain: false,
  ...change,
});

test("a release candidate is released from any branch, a stable version only from main", () => {
  assert.deepEqual(resolveReleaseTag(tag("0.27.3-rc.38")), { channel: "rc" });
  assert.deepEqual(resolveReleaseTag(tag("0.28.0", { isOnMain: true })), { channel: "latest" });
  assert.throws(() => resolveReleaseTag(tag("0.28.0")), /commit on main/);
});

test("other refs, other versions and other suffixes are not released", () => {
  assert.throws(() => resolveReleaseTag(tag("0.28.0", { refType: "branch", refName: "dev", isOnMain: true })), /from a tag/);
  assert.throws(() => resolveReleaseTag(tag("0.27.3-rc.38", { refName: "v0.28.0", isOnMain: true })), /does not match/);
  for (const version of ["0.28.0-beta.1", "0.28.0-rc1", "0.28.0-rc.0", "0.28", "00.28.0", "0.28.0-rc.1.2", ""]) {
    assert.throws(() => resolveReleaseTag(tag(version, { isOnMain: true })), /neither x\.y\.z/, version);
  }
});

test("the check reads version and branch from the checked out commit", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-tag-"));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
  const commit = (version) => {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ version }));
    git("add", ".");
    git("commit", "-q", "-m", version);
  };
  const check = (refName) => {
    const output = path.join(dir, "output.txt");
    fs.rmSync(output, { force: true });
    const run = spawnSync(process.execPath, [path.join(root, "scripts", "check-release-tag.cjs")], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GITHUB_REF_TYPE: "tag", GITHUB_REF_NAME: refName, GITHUB_OUTPUT: output },
    });
    return { status: run.status, output: fs.existsSync(output) ? fs.readFileSync(output, "utf8") : "" };
  };
  try {
    git("init", "-q");
    commit("1.0.0");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    assert.deepEqual(check("v1.0.0"), { status: 0, output: "channel=latest\n" });
    commit("1.1.0");
    assert.deepEqual(check("v1.1.0"), { status: 1, output: "" });
    commit("1.1.0-rc.1");
    assert.deepEqual(check("v1.1.0-rc.1"), { status: 0, output: "channel=rc\n" });
    git("update-ref", "-d", "refs/remotes/origin/main");
    assert.equal(check("v1.1.0-rc.1").status, 1, "an unknown main stops the release");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("release.yml starts only from a version tag and checks it before building", () => {
  const source = read("release.yml");
  const triggers = source.slice(source.indexOf("\non:"), source.indexOf("\npermissions:"));
  assert.equal(triggers.trim(), 'on:\n  push:\n    tags:\n      - "v*"');
  assert.match(source, /\n {2}build:\n {4}needs: check-tag\n/);
  assert.match(source, /\n {2}release:\n {4}needs: \[check-tag, build\]\n/);
  assert.match(source, /prerelease: \$\{\{ needs\.check-tag\.outputs\.channel == 'rc' \}\}/);
});

test("every action is pinned to a commit", () => {
  for (const file of workflows) {
    for (const [, reference] of read(file).matchAll(/^\s*(?:- )?uses: (.+)$/gm)) {
      assert.match(reference, /^[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${file}: ${reference}`);
    }
  }
});

test("the TrustedSigning module is installed in a fixed version", () => {
  for (const file of ["release.yml", "test-release.yml"]) {
    assert.match(read(file), /Install-Module -Name TrustedSigning -RequiredVersion \d+\.\d+\.\d+ /, file);
  }
});

test("signing secrets reach only the steps that sign, in the release environment", () => {
  const secret = new RegExp(`secrets\\.(${SIGNING_SECRETS.join("|")})\\b`);
  for (const file of workflows) {
    const source = read(file);
    if (!secret.test(source)) {
      continue;
    }
    assert.match(source, /\n {4}environment: release\n/, file);
    const [head, ...steps] = source.split(/^ {6}- name: /m);
    assert.doesNotMatch(head, secret, `${file}: job environment`);
    for (const step of steps) {
      const name = step.slice(0, step.indexOf("\n"));
      if (secret.test(step)) {
        assert.ok(SIGNING_STEPS.has(name), `${file}: step "${name}"`);
      }
    }
  }
});
