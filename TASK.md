# Task: Native compile and tests on every pull request into dev (`ci/native-tests-on-pr`)

## Raw request
Stage 0a of the camera connection cleanup: the native compile plus ctest (Windows and macOS) and the bridge tests
have to run on every pull request into `dev`. Today `.github/workflows/pgm-windows-native.yml` triggers only on
`workflow_dispatch` and on pushes to `feature/pgm-win-**`, so Windows native code in a `dev` pull request is first
compiled by a release build. The later stages change the Windows camera backend, which cannot be compiled on the
development machine; this workflow is their only compile before a device session.

Review round: pin that no job or step drops out of pull request runs unnoticed, and say plainly what a pull request
run does not compile and when no run starts at all.

No source change except one compile fix the first pull request run found (below); `release.yml` and
`test-release.yml` stay untouched.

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
4. **Contract test.** `scripts/pgm-helper-windows-contract.test.cjs` pins the trigger (nothing narrows it: no
   `types`, no ignore list), the shared path list, the concurrency group, "no secrets, no `pull_request_target`,
   hosted runners only" and the upload condition. It also pins that nothing but that upload asks for the event, the
   ref or the branches, as an expression or from the environment: a job or step that is left out of pull request
   runs has to be named in the test. `scripts/pgm-helper-windows-release-contract.test.cjs` finds the path list by
   its anchored key.
5. **Docs.** `docs/bridge/features/pgm-live-preview-windows.md`: triggers, what holds for pull request runs, where
   the unsigned exe comes from, which native code no pull request job compiles, and that a pull request with a merge
   conflict gets no run.

## Acceptance criteria
1. The workflow parses as YAML; the parsed `on.pull_request` is `{branches: [dev], paths: <the 34 entries of
   on.push.paths>}`; `on.push`, `on.workflow_dispatch`, `permissions`, `concurrency`, `defaults`, `env` and every job
   are identical to the base commit except for the `if` of the upload step.
2. `npm run test:release-contracts` passes; the new test fails on the base workflow, and it fails when a job or
   step gets an event condition or the trigger gets a further filter.
3. No expression in the workflow reads `secrets.`, no job uses a runner other than `windows-2022` / `macos-15`.
4. `release.yml`, `test-release.yml` and all sources are unchanged.
5. `npm run lint`, `npm run build:protocol`, `npm run build:bridge`, `npm run test:jest` and the native ctest of the
   meeting helper pass as on the base commit.

## Review
- Round: 2/3
- Verdict: PASS (all criteria met; checks below run on the development machine, outputs recorded)
- Must-fix (open): none
- Notes (non-blocking):
  - The concurrency block is unchanged on purpose: switching `cancel-in-progress` off for pushes and manual runs
    would change today's behaviour of the existing triggers.
  - actionlint was not available; the file was parsed with js-yaml 4 and compared with the base commit instead.
  - If a job of this workflow ever becomes a required status check, the path filter has to go first: a pull request
    that touches none of the paths never reports the check.
  - A pull request from a `feature/pgm-win-*` branch gets two runs (push and pull request).
  - Not every native component is compiled for a pull request. No job builds the Windows virtual camera DLL
    (`vcam-helper/windows`: `media_source.cpp`, `media_stream.cpp`, `raw_frame_client.cpp`, `dllmain.cpp`; only
    `shm_frame_reader.cpp` and `vcam_log.cpp` are compiled, by a test of the meeting helper), the display helper, the
    ATEM USB helper, the DeckLink helper, the FrameBus addon, the macOS camera extension or the PGM helper on macOS.
    The release build (`dist:win`, `dist:mac:arm64`) is their first compile. A pull request that breaks only
    `media_source.cpp` starts a run (its path matches) and still ends green.
  - A pull request with a merge conflict gets no run and no check, which looks like "no path matched". Merge `dev`
    into the branch or start the workflow by hand on the branch
    (`gh workflow run pgm-windows-native.yml --ref <branch>`); the manual run tests the branch head, not the merge
    result.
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
  entries equal to on.push.paths}`, everything else equal to the base commit except the `if` of the upload step.
  Ten in-memory mutants of the workflow (event condition on a job, on a step, through `github.event`,
  `github.head_ref`, `github.ref` and `GITHUB_EVENT_NAME`; `types` and `paths-ignore` on the trigger; upload without
  its condition) each turn the contract test red; eight of them passed before the review round

## First pull request run
The first run on the pull request found a compile error that is already on `dev` since the program stream
heartbeat: `mf_encoder.cpp` called the private `Session::failed()` from the encoder (`broken()`), error C2248.
Releases do not build the Media Foundation encoder, so nothing noticed it. Fix: `failed()` moved into the public
section of `Session`; no behaviour change.
