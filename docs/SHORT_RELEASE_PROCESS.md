# Short Release Process

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Spickzettel der Befehle. Verbindlich ist [RELEASE_PROCESS.md](./RELEASE_PROCESS.md) (Ablauf, alle Pflicht-Secrets, Warnungen).

## DeckLink Helper

```bash
npm run prepare:decklink-helper-release
```

## MODNet Model (Windows)

```bash
npm run prepare:modnet-model-release
```

Details: `apps/bridge/native/meeting-helper/models/DEPLOY.md`

Benötigtes GitHub-Secret:

- `MODNET_MODEL_URL` (GitHub Release Asset URL)

## MODNet CoreML Model (macOS)

```bash
npm run prepare:modnet-coreml-model
```

Benötigtes GitHub-Secret:

- `MODNET_COREML_MODEL_URL` (ZIP mit `MODNet.mlpackage`)

## SDL2 macOS Bundle

```bash
npm run prepare:sdl2-macos-release
```

Oder in GitHub Actions:

- `Build SDL2 macOS Asset`
- mit `runner_label=macos-15`

Nicht zwingend:

- Test- und Live-Release bauen SDL2 jetzt automatisch selbst, falls keine SDL2-Secrets gesetzt sind.

## Presentation Runtime (LibreOffice, macOS arm64)

Einmalig oder bei LibreOffice-Versionswechsel:

GitHub Actions:

- `Build Presentation Runtime macOS Asset`
- mit `runner_label=macos-15`

Oder lokal auf Apple Silicon:

```bash
npm run prepare:presentation-runtime-macos-release
```

Details: `apps/bridge/vendor/presentation-runtime/DEPLOY.md`

Benötigte GitHub-Secrets (Pflicht im Release-Workflow):

- `PRESENTATION_RUNTIME_URL_ARM64`
- `PRESENTATION_RUNTIME_SHA256_ARM64`

## RC / Test Release

Benötigte GitHub-Secrets:

- `RELAY_URL_RC`
- `BRIDGE_RELAY_JWKS_URL_RC`

Standardweg (Release-Branch, Pull Request nach `dev`, Tag auf dem Merge-Commit):

```bash
git checkout dev && git pull origin dev
git checkout -b chore/release-v0.27.3-rc.37
npm version --no-git-tag-version 0.27.3-rc.37
git commit -am "chore(release): v0.27.3-rc.37"
git push origin chore/release-v0.27.3-rc.37
# Pull Request nach dev öffnen und mergen, danach:
git checkout dev && git pull origin dev
git tag -a v0.27.3-rc.37 -m "v0.27.3-rc.37"
git push origin v0.27.3-rc.37
```

## Live Release

Benötigte GitHub-Secrets:

- `RELAY_URL`
- `BRIDGE_RELAY_JWKS_URL`

Nur auf `main`. Die Versionsbasis `0.27.3` ist bereits veröffentlicht, der nächste Stable braucht einen Bump-Schalter.

### Bugfix

```bash
npm run release:live -- --bugfix
```

### Feature

```bash
npm run release:live -- --feature
```

### Nur anzeigen

```bash
npm run release:live -- --bugfix --dry-run
```
