# Task: Native compile and tests on every pull request into dev (`ci/native-tests-on-pr`)

## Raw request
Stage 0a of the camera connection cleanup: the native compile plus ctest (Windows and macOS) and the bridge tests
have to run on every pull request into `dev`. Today `.github/workflows/pgm-windows-native.yml` triggers only on
`workflow_dispatch` and on pushes to `feature/pgm-win-**`, so Windows native code in a `dev` pull request is first
compiled by a release build. The later stages change the Windows camera backend, which cannot be compiled on the
development machine; this workflow is their only compile before a device session.

Local commits only; nothing is pushed. No source change, `release.yml` and `test-release.yml` stay untouched.

## Context
- Customer / project: broadify bridge (public repo)
- Worktree / branch: `continuity` worktree, `ci/native-tests-on-pr`
- Base branch: dev (197bc036 = v0.27.3-rc.30)
- Zones touched: `.github/workflows/pgm-windows-native.yml`, its contract tests under `scripts/`, the feature doc
  that describes the workflow.

## Plan
1. **Trigger.** `pull_request` for base branch `dev`, with the path list of the push trigger. The list exists once:
   the push trigger anchors it (`&trigger_paths`), the pull request trigger reuses it by alias. `workflow_dispatch`
   and the push trigger stay as they are.
2. **Concurrency.** The existing group is `pgm-windows-native-${{ github.ref }}` with `cancel-in-progress: true`.
   For a pull request `github.ref` is `refs/pull/<number>/merge`, so the group already is one per pull request and a
   newer push replaces the run in progress. Left unchanged (pushes and manual runs keep today's behaviour); a
   comment says what the group means for pull requests.
3. **Jobs on a pull request.** Checked every job for secrets, signing, self-hosted runners and hardware encoders:

   | Job | Runner | Needs any of them | On a pull request |
   |---|---|---|---|
   | `core` | windows-2022 | no (no network dependency at all) | runs |
   | `bridge-tests` | windows-2022 | no (public npm registry only) | runs |
   | `encoder` | windows-2022 | no (in-test MFT, Microsoft's software MFT through the test seam; the hardware smoke test skips) | runs |
   | `full` | windows-2022 | no (public sources: vcpkg, libdatachannel, opus; must end in `encoder_unavailable`) | runs, without the artifact upload |
   | `meeting` (default, `BROADIFY_PGM_WINDOWS=1`) | windows-2022 | no (pinned public OpenVINO archive, SHA-256 checked) | runs, both legs |
   | `meeting-macos` | macos-15 | no (ad hoc signature of the helper bundle, no certificate) | runs |

   No job gets an `if`. One step does: the upload of the unsigned `pgm-helper.exe` is skipped for pull requests
   (the run only reports; code from a fork must not end up as a downloadable helper of this repository; a manual
   run on the branch still provides the exe).
4. **Contract test.** `scripts/pgm-helper-windows-contract.test.cjs` pins the trigger, the shared path list, the
   concurrency group, "no secrets, no `pull_request_target`, hosted runners only" and the upload condition.
   `scripts/pgm-helper-windows-release-contract.test.cjs` finds the path list by its anchored key.
5. **Docs.** `docs/bridge/features/pgm-live-preview-windows.md`: triggers, what holds for pull request runs, where
   the unsigned exe comes from.

## Acceptance criteria
1. The workflow parses as YAML; the parsed `on.pull_request` is `{branches: [dev], paths: <the 34 entries of
   on.push.paths>}`; `on.push`, `on.workflow_dispatch`, `permissions`, `concurrency`, `defaults`, `env` and every job
   are identical to the base commit except for the `if` of the upload step.
2. `npm run test:release-contracts` passes; the new test fails on the base workflow.
3. No expression in the workflow reads `secrets.`, no job uses a runner other than `windows-2022` / `macos-15`.
4. `release.yml`, `test-release.yml` and all sources are unchanged.
5. `npm run lint`, `npm run build:protocol`, `npm run build:bridge`, `npm run test:jest` and the native ctest of the
   meeting helper pass as on the base commit.

## Review
- Round: 1/3
- Verdict: PASS (all criteria met; checks below run on the development machine, outputs recorded)
- Must-fix (open): none
- Notes (non-blocking):
  - The concurrency block is unchanged on purpose: switching `cancel-in-progress` off for pushes and manual runs
    would change today's behaviour of the existing triggers.
  - actionlint was not available; the file was parsed with js-yaml 4 and compared with the base commit instead.
  - If a job of this workflow ever becomes a required status check, the path filter has to go first: a pull request
    that touches none of the paths never reports the check.
  - A pull request from a `feature/pgm-win-*` branch gets two runs (push and pull request).
- Handoff to human (if any): the workflow has not run on the hosted service in this form (nothing is pushed). The
  first pull request that touches one of the paths shows whether the alias in the trigger is accepted and how long
  the cold caches take.

## Verification
- [x] Tests pass: `npm run test:release-contracts` 143 tests / 143 pass; `npm run test:jest` 249 suites / 3347 tests
  passed; native ctest of the meeting helper (macOS, MODNet off, nothing launched) 77/77
- [x] Lint / type-check pass: `npm run lint` clean; `npm run build:protocol` and `npm run build:bridge` (tsc) clean
- [ ] Browser-verified (if UI-affecting): n/a
- [x] Before/after: with the base workflow the new contract test fails ("The input did not match ...
  paths: &trigger_paths"); with the change it passes. js-yaml: `on.pull_request` = `{branches: [dev], paths: 34
  entries equal to on.push.paths}`, everything else equal to the base commit except the `if` of the upload step
