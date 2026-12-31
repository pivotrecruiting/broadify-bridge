# Broadify Bridge

Status: 2026-12-31 (checked against code, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Broadify Bridge is the desktop application that runs at the customer's production site. It connects local video hardware and software (ATEM, vMix, Tricaster, RØDECaster, DeckLink, HDMI displays, cameras, Stream Deck, Companion) to the Broadify web app.

The npm package name is still `electron-vite-template` (`package.json`, field `name`); the product name is Broadify Bridge.

## Architecture

- The Electron app (`src/electron`, UI in `src/ui`) owns windows, IPC, auto-update and the lifecycle of the bridge process.
- The bridge server (`apps/bridge/src`, Fastify) runs as a separate local process and executes device, engine, graphics and meeting actions.
- The web app does not talk to the bridge directly: commands arrive through the relay over an outbound WebSocket and are signature-checked, allowlisted and schema-validated before they run.
- Graphics are rendered by a single renderer that writes into the FrameBus (shared memory); native helpers under `apps/bridge/native` read from it and drive DeckLink and display outputs, and further helpers cover meeting keying, PGM preview, ATEM USB and the virtual camera.
- Contracts shared with the relay and the web app live in `packages/protocol`.

Details: `docs/README.md` (entry point), `docs/integration/architecture-overview.md`, `docs/bridge/architecture/adr/`. Rules for contributors and coding agents: `AGENTS.md`.

## Platforms

Release targets are macOS (arm64, x64) and Windows x64 (`dist:mac:arm64`, `dist:mac:x64`, `dist:win`). A `dist:linux` script exists, but the release workflow (`.github/workflows/release.yml`) builds only on `macos-15` and `windows-2022`.

## Prerequisites

- Node.js 22 (the version the release workflow uses; there is no `.nvmrc` and no `engines` field).
- macOS development: Xcode command line tools, CMake, SDL2 (`brew install sdl2`), a Python that `node-gyp` can use, and an installed and activated `/Applications/BroadifyVCam.app`.
- Windows development: see `docs/windows-build-guide.md`.

Setup guides for the native parts:

- `docs/bridge/dev/meeting-helper-dev-setup.md`
- `docs/bridge/dev/framebus-dev-setup.md`
- `docs/bridge/dev/vcam-local-commands.md`
- `docs/windows-build-guide.md`

## Setup

The repository does not use npm workspaces. Three installs are needed:

```bash
npm install
npm --prefix apps/bridge install
npm --prefix packages/protocol install
```

Create a `.env` file in the repository root. There is no `.env.example`; `.env` is git-ignored.

| Variable | Purpose |
| --- | --- |
| `PORT` | Port of the Vite dev server. Required: Vite reads it with `strictPort` and has no default, Electron assumes `5173` when it is unset. |
| `DEVELOPMENT_STUDIO_CONTROL_WEBAPP_URL` | Web app URL in development. Default `http://localhost:3000`. |
| `PRODUCTION_STUDIO_CONTROL_WEBAPP_URL` | Web app URL in packaged builds. Default `https://app.broadify.de`. |
| `RELAY_URL` | Relay WebSocket URL. Default `wss://broadify-relay.fly.dev`. |
| `BRIDGE_RELAY_JWKS_URL` | JWKS URL used to verify relay command signatures. |
| `BRIDGE_RELAY_SIGNING_KID` (or `RELAY_SIGNING_KID`) | Key id of the relay signing key. |

Local release builds additionally need the helper and signing variables (`DECKLINK_HELPER_URL_*`, `MODNET_COREML_MODEL_URL`, `APPLE_*`, `AZURE_*` and others). They are described in `docs/RELEASE_PROCESS.md` and `docs/signing/`.

## Development

```bash
npm run dev
```

`npm run dev` starts Vite and Electron in parallel. The Electron part (`dev:electron`) first prepares the presentation runtime and builds the display helper, meeting helper, FrameBus addon and graphics renderer, and it verifies the installed virtual camera. The script as written targets macOS on Apple Silicon and expects `BroadifyVCam.app` under `/Applications`.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` | Development start (see above). |
| `npm run lint` | ESLint. |
| `npm run test:jest` | Jest suite (`--runInBand`). |
| `npm test` | Jest plus the release contract tests (`test:release-contracts`). |
| `npm run build` | Runs `npm test` first, then builds protocol, bridge, graphics renderer and app. |
| `npm run build:protocol` / `build:bridge` / `build:graphics-renderer` | Individual TypeScript builds. |
| `npm run build:framebus` / `build:display-helper` / `build:meeting-helper` / `build:pgm-helper` / `build:atem-usb-helper` / `build:vcam-helper` | Native builds. |
| `npm run dist:mac:arm64` / `dist:mac:x64` / `dist:win` | Packaged builds per platform (`dist:mac` is an alias for arm64). |

## Tests

```bash
npm run lint
npm test
npx jest path/to/file.test.ts --runInBand
```

Native tests: `npm run test:meeting-helper-native`, `npm run test:pgm-helper-native`. There is no type-check script.

## Releases

- `docs/RELEASE_PROCESS.md` (full process), `docs/SHORT_RELEASE_PROCESS.md` (short form), `docs/RELEASES.md`
- Signing: `docs/signing/apple-signing.md`, `docs/signing/windows-signing.md`
- Helper assets: the `DEPLOY.md` files under `apps/bridge/native/*/` and `apps/bridge/vendor/presentation-runtime/`

## License

See `LICENSE` and `NOTICES.md`.
