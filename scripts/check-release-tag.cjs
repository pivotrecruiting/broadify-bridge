// First step of .github/workflows/release.yml: stops the run unless the pushed
// tag may be released, and hands the channel to the following jobs.
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { resolveReleaseTag } = require("./lib/release-tag-policy.cjs");

function isOnMain() {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", "HEAD", "origin/main"], { stdio: "pipe" });
    return true;
  } catch (error) {
    if (error.status === 1) {
      return false;
    }
    throw error;
  }
}

try {
  const { channel } = resolveReleaseTag({
    refType: process.env.GITHUB_REF_TYPE ?? "",
    refName: process.env.GITHUB_REF_NAME ?? "",
    packageVersion: JSON.parse(fs.readFileSync("package.json", "utf8")).version,
    isOnMain: isOnMain(),
  });
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `channel=${channel}\n`);
  }
  console.log(`Release tag ${process.env.GITHUB_REF_NAME}: channel ${channel}`);
} catch (error) {
  console.error(`[ReleaseTag] ${error.message}`);
  process.exit(1);
}
