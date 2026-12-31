# DeckLink Helper Deploy (GitHub Release + Secrets)

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Ziel

Deploy des DeckLink Helper Binaries als GitHub Release Asset und Update der Secrets im Bridge Repo.

## Voraussetzungen

- macOS Build-Maschine mit installiertem Blackmagic Desktop Video.
- DeckLink SDK lokal installiert (nur fuer Build).
- Schreibzugriff auf das Bridge-Repo (Release Assets und Secrets).
- Der Helper wird nur fuer macOS gebaut; einen Windows-Build gibt es nicht (kein `build.ps1` in diesem Verzeichnis).
- Compatibility rule: land/deploy the TS side first, then publish the new helper
  asset. Older helpers remain valid but do not emit `helperVersion`,
  `playback_started`, diagnostics envelopes or fatal codes.

## Ablauf (arm64)

Standardweg vom Repo-Root:

```bash
DECKLINK_SDK_ROOT="<Pfad zum DeckLink SDK>" npm run prepare:decklink-helper-release
```

Das Skript (`scripts/prepare-decklink-helper-release.sh`) baut den Helper und legt ihn als `decklink-helper-arm64` (auf einem x86_64-Mac `decklink-helper-x64`) im Helper-Verzeichnis ab. Der zuletzt dokumentierte Release-Build nutzte das DeckLink SDK 16.0.

Rueckfall von Hand:

```bash
cd apps/bridge/native/decklink-helper
DECKLINK_SDK_ROOT="<Pfad zum DeckLink SDK>" ./build.sh
mv decklink-helper decklink-helper-arm64
shasum -a 256 decklink-helper-arm64
```

Danach:

1) GitHub Release Asset hochladen

- Die Assets liegen in einem Release des Bridge-Repos (siehe "Asset-Standort"), nicht in einem eigenen Helper-Repo.
- Asset hochladen: `decklink-helper-arm64`.
- Kein `v*`-Tag verwenden und das Release nicht als "Latest" markieren, sonst reagieren App-Updater und Release-Workflow darauf.

2) Secrets im Bridge-Repo aktualisieren

- Bridge-Repo -> **Settings** -> **Secrets and variables** -> **Actions**.
- Secrets setzen:
  - `DECKLINK_HELPER_URL_ARM64` =
    `https://github.com/<owner>/<repo>/releases/download/<tag>/decklink-helper-arm64`
  - `DECKLINK_HELPER_SHA256_ARM64` = SHA256 des Binaries

## x64 Build

Nur fuer lokale Builds mit `dist:mac:x64` (ruft `download:decklink-helper` und `check:decklink-helper` auf). Der Release-Workflow reicht `DECKLINK_HELPER_URL_X64` zwar durch, baut auf macOS aber nur arm64. Build auf einem x86_64 Mac wiederholen:

- Binary Name: `decklink-helper-x64`
- Secrets:
  - `DECKLINK_HELPER_URL_X64`
  - `DECKLINK_HELPER_SHA256_X64`

## Hinweise

- SDK Dateien niemals als Release Asset hochladen.
- Die Bridge laedt das Binary zur Build-Zeit und verifiziert per SHA256.

## Asset-Standort (Stand 24.9.2026)

Die aktuell in den Secrets referenzierten Assets liegen im Release
`helper-assets-20260924` des Bridge-Repos (`pivotrecruiting/broadify-bridge`),
weil das Helper-Repo fuer den CI-Account nicht beschreibbar ist. Das Release ist
bewusst nicht als „Latest" markiert und traegt kein `v*`-Tag, damit weder der
App-Updater noch der Release-Workflow darauf reagieren.
