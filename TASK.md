# Task: Companion takes the address as typed (`feature/companion-host-url`)

## Raw request
The owner's first real test of the Companion connection (2026-12-30) ended in "Die Bridge hat die Angaben nicht
angenommen" (`companion_invalid_payload`): the host field takes only a bare IP or host name, while Companion's launcher
shows its address as `http://127.0.0.1:8000`. Offered: accept that address and split it. The owner (2026-12-31): if
it is a bridge change, "direkt bauen und schneiden", so the RC app can be updated on dev.

## Context
- Customer / project: broadify bridge; no web change needed (the web form passes the host as typed).
- Worktree / branch: `../broadify-bridge-worktrees/companion-host-url`, `feature/companion-host-url`.
- Base branch: `dev` (d557828a).

## Plan
1. `companion-schemas.ts`: `splitCompanionAddress` splits a typed address (`http(s)://`, `host:port`, path, IPv6 in
   brackets) into host and port; `CompanionConfigureSchema` preprocesses the payload with it. A port in the address
   is the one of Companion's web interface and replaces `http_port`. Anything that does not split is left for the
   strict schema to refuse. The stored and reported host stays an IP literal or a DNS name.
2. Tests: the accepted forms and the refused ones (`companion-command-handler.test.ts`).
3. `apps/bridge/tsconfig.build.json` also leaves out `src/**/*.test-helper.ts` (the fake Companion server of the
   tests shipped in the app as well; only tests import it).
4. Doc: `docs/bridge/features/companion.md`.

## Acceptance criteria
1. `http://127.0.0.1:8000` → host `127.0.0.1`, HTTP port 8000; `10.0.0.5:8888` → port 8888 even when `http_port` says
   8000; `[fe80::1]:8000` → `fe80::1`.
2. Still refused: spaces, empty, another scheme, user info, port 0 or above 65535, extra keys, a non-IPv6 in brackets.
3. Without the schema change the new acceptance cases fail.
4. A clean `build:bridge` has no `*fixture*`, `*test-helper*` or `*.test.js` in `apps/bridge/dist`.
5. Full jest suite and lint pass.

## Review
- Round: 1/3
- Verdict: PASS
- Must-fix (open): none
- Notes (non-blocking): the hint for Companion before 4.3 (no Satellite subscriptions, same error code as
  "switched off") needs the web app and is not part of this task.
  `tsc -p apps/bridge/tsconfig.json --noEmit` still reports the 175 errors of older test files that dev has; none in
  Companion.
- Handoff to human (if any): none

## Verification
- [x] Before: the schema of dev with the new tests → 8 failed, 25 passed (the 8 new address forms).
- [x] After: `npx jest apps/bridge/src/services/companion --runInBand` → 6 suites, 101 tests passed.
- [x] Clean `npm run build:bridge`: `dist/services/companion/` 40 files (dev: 44), 0 test files in `dist`; the
      compiled schema turns `http://127.0.0.1:8000` into `{ host: "127.0.0.1", http_port: 8000 }` and refuses
      `http://x y`.
- [x] `npm run test:jest` (full suite) → 276 suites, 4067 tests passed.
- [x] `npm run lint` → exit 0
- [ ] Browser-verified: not UI-affecting (the web form is unchanged).
