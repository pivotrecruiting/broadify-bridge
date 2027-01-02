// Which tags the release workflow builds and publishes.
//
//   v1.2.3        stable, channel "latest", only from main
//   v1.2.3-rc.4   release candidate, channel "rc", from any branch
//
// The tag must name the version in package.json: the updater compares versions,
// not tags.
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-rc\.[1-9]\d*)?$/;

/**
 * @param {{ refType: string, refName: string, packageVersion: string, isOnMain: boolean }} input
 * @returns {{ channel: "latest" | "rc" }}
 */
function resolveReleaseTag({ refType, refName, packageVersion, isOnMain }) {
  if (refType !== "tag") {
    throw new Error(`Releases are built from a tag, not from ${refType || "an unknown ref"} "${refName}".`);
  }
  const match = VERSION_PATTERN.exec(packageVersion);
  if (!match) {
    throw new Error(`Version "${packageVersion}" in package.json is neither x.y.z nor x.y.z-rc.n.`);
  }
  if (refName !== `v${packageVersion}`) {
    throw new Error(`Tag "${refName}" does not match version "${packageVersion}" in package.json.`);
  }
  if (match[4]) {
    return { channel: "rc" };
  }
  if (!isOnMain) {
    throw new Error(`Stable tag "${refName}" must point to a commit on main.`);
  }
  return { channel: "latest" };
}

module.exports = { resolveReleaseTag };
