# Release-Prozess

Stand: 2027-01-02 (gegen Code geprüft, Bridge v0.27.3-rc.37 / Relay main ed40a09 / Webapp dev 40fbb586)

Diese Datei ist die einzige verbindliche Beschreibung des Release-Ablaufs der Broadify Bridge Desktop App. Maßgeblich ist der Workflow `.github/workflows/release.yml`; weicht diese Datei davon ab, gilt der Workflow. `docs/SHORT_RELEASE_PROCESS.md` ist nur ein Spickzettel der Befehle.

## Überblick

- Auslöser: jeder gepushte Tag `v*` startet den Workflow `Release Build`. Andere Auslöser gibt es nicht. Der erste Job `check-tag` prüft den Tag (`scripts/check-release-tag.cjs`, Regeln unter „Release-Kanäle“) und stoppt den Lauf, bevor etwas gebaut wird.
- Gebaut werden genau zwei Plattformen: macOS arm64 (`macos-15`, `dist:mac:arm64`) und Windows x64 (`windows-2022`, `dist:win`), mit Node 22. Es gibt keinen macOS-x64- und keinen Linux-Build im Release-Workflow; die npm-Skripte `dist:mac:x64`, `dist:linux` und `dist:all` ruft kein Workflow auf.
- Der Job `build` läuft im GitHub-Environment `release`. Ist dort eine Freigabe eingestellt, wartet er, bis eine berechtigte Person in GitHub Actions zustimmt. Dasselbe gilt für `Test Release Build` und `Build Presentation Runtime macOS Asset`.
- Nach den Builds veröffentlicht der Job `release` sofort ein GitHub Release (`draft: false`) mit allen Artefakten. Installierte Apps ziehen ihre Updates aus diesen Releases.

## Voraussetzungen

- GitHub CLI `gh` bzw. Schreibzugriff auf das Repository (Tags pushen, Pull Requests mergen)
- DeckLink-Helper-Binary (macOS) ist als Release-Asset verfügbar (siehe unten)
- GitHub Secrets wie folgt. Fehlt ein Pflicht-Secret, bricht der jeweilige Job in den Schritten „Validate macOS release secrets" bzw. „Validate Windows release secrets" ab.

Pflicht für den macOS-Job:

- `APPLE_SIGNING_IDENTITY`, `CSC_LINK`, `CSC_KEY_PASSWORD` (Code-Signing)
- `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` (Notarisierung)
- `VCAM_APP_PROVISION_PROFILE` (Provisioning-Profil der virtuellen Kamera)
- `MODNET_COREML_MODEL_URL` (macOS MODNet CoreML ZIP)
- `DECKLINK_HELPER_URL_ARM64`, `DECKLINK_HELPER_SHA256_ARM64`
- `PRESENTATION_RUNTIME_URL_ARM64`, `PRESENTATION_RUNTIME_SHA256_ARM64`

Pflicht für den Windows-Job:

- `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`
- `AZURE_CODE_SIGNING_ENDPOINT`, `AZURE_CODE_SIGNING_ACCOUNT_NAME`, `AZURE_CODE_SIGNING_CERTIFICATE_PROFILE_NAME`, `AZURE_CODE_SIGNING_PUBLISHER_NAME`
- `MODNET_MODEL_URL` (Windows MODNet ONNX, GitHub Release Asset URL)

Pflicht je Kanal (sonst Abbruch im Schritt „Resolve release channel and relay config"):

- Stable: `RELAY_URL` und `BRIDGE_RELAY_JWKS_URL`
- RC: `RELAY_URL_RC` und `BRIDGE_RELAY_JWKS_URL_RC`

Optional:

- `SDL2_MACOS_URL_ARM64`, `SDL2_MACOS_SHA256_ARM64`
- `ATEM_USB_HELPER_URL_ARM64`/`_SHA256_ARM64`, `ATEM_USB_HELPER_URL_WIN`/`_SHA256_WIN`
- `PRESENTATION_RUNTIME_URL_WIN`, `PRESENTATION_RUNTIME_SHA256_WIN`

Derzeit ungenutzt (der Workflow reicht sie durch, baut aber kein macOS-x64): `DECKLINK_HELPER_URL_X64`/`_SHA256_X64`, `SDL2_MACOS_URL_X64`/`_SHA256_X64`, `ATEM_USB_HELPER_URL_X64`/`_SHA256_X64`.

Signierung im Detail: `docs/signing/apple-signing.md`, `docs/signing/windows-signing.md`.

## Release-Kanäle

- `latest`: Normales produktives Release für alle Nutzer
- `rc`: Downloadbarer Produktions-Testbuild vor dem finalen Rollout

Tag-Regel:

- `v0.27.4` => normales Release auf Kanal `latest`
- `v0.27.4-rc.1` => GitHub Pre-Release auf Kanal `rc`

Der Job `check-tag` bricht ab, wenn

- der Tag nicht `v` plus die Version aus `package.json` ist,
- die Version weder `x.y.z` noch `x.y.z-rc.n` ist (zum Beispiel `-beta.1`),
- ein Stable-Tag auf einem Commit sitzt, der nicht auf `main` liegt.

Wirkung:

- RC-Builds sind installierbar und live testbar
- aktive Nutzer auf `latest` bekommen dadurch kein Auto-Update
- erst ein Tag ohne `-rc.` triggert den echten Produktions-Rollout
- RC-Builds werden mit dem RC/Test-Relay verpackt, Live-Builds mit dem Production-Relay
- RC-Builds öffnen nach dem Bridge-Start die Dev-Web-App (`https://studio-control-git-dev-broadify.vercel.app`), Live-Builds die Production-Web-App (`https://app.broadify.de`)
- RC-Builds verwenden eine eigene App-ID (`com.broadify.bridge.rc`) und einen eigenen App-Namen (`Broadify Bridge RC`), damit sie die Live-App bei der Installation nicht ersetzen
- Auf dem Windows-Runner setzt der Workflow für RC-Tags `BROADIFY_PGM_WINDOWS=1` (ADR-0015); Stable-Builds setzen den Schalter nie

Relay-Routing:

- `vX.Y.Z-rc.N` nutzt `RELAY_URL_RC` und `BRIDGE_RELAY_JWKS_URL_RC`
- `vX.Y.Z` nutzt `RELAY_URL` und `BRIDGE_RELAY_JWKS_URL`
- die gepackte App überschreibt diese releaseverwalteten Werte bewusst gegen alte `userData/.env`-Werte, damit ein installierter Live-Build einen RC-Build nicht auf Production zurückzieht

Web-App-Routing:

- der Workflow-Schritt „Resolve release channel and relay config" setzt zusätzlich `RESOLVED_WEBAPP_URL` (Konstante im Workflow, kein Secret): `rc` → `https://studio-control-git-dev-broadify.vercel.app`, `latest` → `https://app.broadify.de`
- der Schritt „Prepare Bridge config for packaging" schreibt den Wert als `PRODUCTION_STUDIO_CONTROL_WEBAPP_URL` in `apps/bridge/dist/.env` (gepackt unter `resources/bridge/dist/.env`); `test-release.yml` schreibt immer die Dev-Web-App
- `PRODUCTION_STUDIO_CONTROL_WEBAPP_URL` ist wie die Relay-Werte releaseverwaltet (`src/electron/services/env-loader.ts`) und gewinnt über `userData/.env`; Vertrag gepinnt in `scripts/release-webapp-url-contract.test.cjs` (`npm run test:release-contracts`)
- derselbe Schlüssel ist die Plattform-Adresse des Aufnahme-Uploads der Bridge (ADR-0011, `resolvePlatformApiUrl()` in `apps/bridge/src/config.ts`): ein RC-Build lädt Aufnahmen zur Dev-Web-App, ein Live-Build zu `app.broadify.de`. Der Wert muss eine öffentliche https-URL auf Port 443 sein, sonst ist der Upload auf dieser Bridge nicht verfügbar. Hochgeladen wird erst nach Opt-in des Nutzers; `POSTPRO_API_URL` (Session-Event-Log, ADR-0008) bleibt davon getrennt und wird von keinem Release gesetzt

## Versionierung

- Semantic Versioning: Major (Breaking Changes), Minor (neue Features), Patch (Bugfixes); RC-Stände tragen das Suffix `-rc.N`.
- Die Version steht in `package.json` und `package-lock.json`. Tags haben das Format `v{VERSION}`, z. B. `v0.27.4` oder `v0.27.4-rc.1`.
- Stand heute: `package.json` steht auf `0.27.3-rc.36`. `v0.27.3` wurde bereits am 2026-10-17 veröffentlicht; die RC-Reihe `0.27.3-rc.N` läuft seitdem auf `dev` weiter. Vor dem nächsten Stable muss deshalb die Versionsbasis angehoben werden (`--bugfix` oder `--feature`), siehe „Stable-Release".

## RC-Release (Standardweg)

RCs entstehen auf `dev` über einen Release-Branch und einen Pull Request. Der Tag sitzt auf dem Merge-Commit.

1. Release-Branch von `dev` anlegen: `chore/release-v<version>`, z. B. `chore/release-v0.27.3-rc.37`.
2. Version in `package.json` und `package-lock.json` setzen (z. B. `npm version --no-git-tag-version 0.27.3-rc.37`) und committen: `chore(release): v0.27.3-rc.37`.
3. Pull Request nach `dev` öffnen und mergen.
4. Annotierten Tag auf den Merge-Commit setzen und pushen:

```bash
git checkout dev
git pull origin dev
git tag -a v0.27.3-rc.37 -m "v0.27.3-rc.37"
git push origin v0.27.3-rc.37
```

5. Workflow `Release Build` und das Pre-Release prüfen (siehe „Release verifizieren").

Ist ein RC-Tag fehlerhaft, wird eine neue RC-Nummer vergeben. Ein veröffentlichter Tag wird nicht überschrieben (siehe „Häufige Probleme").

## Stable-Release

Für Stable-Releases gibt es das Skript `scripts/push-release.mjs`:

```bash
# Stable mit Patch-Bump (aus 0.27.3-rc.36 wird 0.27.4)
npm run release:live -- --bugfix

# Stable mit Minor-Bump (aus 0.27.3-rc.36 wird 0.28.0)
npm run release:live -- --feature

# Ablauf nur anzeigen
npm run release:live -- --bugfix --dry-run
```

Verhalten des Skripts:

- läuft nur auf Branch `main` und nur auf sauberem Working Tree
- führt zuerst lokal `npm run build` aus; schlägt der Build fehl, wird weder die Version geändert noch ein Tag erstellt
- setzt die Version, erstellt den Commit `chore(release): cut vX.Y.Z` und den annotierten Tag, pusht `main` und den Tag
- bricht ab, wenn der Ziel-Tag lokal schon existiert

Hinweise zum heutigen Stand:

- `npm run release:live` ohne Bump-Schalter würde aus `0.27.3-rc.36` den Tag `v0.27.3` bilden, der bereits existiert. Der nächste Stable braucht `--bugfix` oder `--feature`.
- `main` endet am 2026-10-17 (`v0.27.3`) und liegt 619 Commits hinter `dev`. Bevor das Skript auf `main` laufen kann, muss der Stand von `dev` nach `main` gebracht werden. Dieser Schritt ist ein Merge und wird bewusst entschieden; ein fester Ablauf dafür ist nicht festgelegt.
- Ein Stable-Build spricht das Production-Relay und öffnet `app.broadify.de`. Relay und Web-App müssen in Produktion auf einem dazu passenden Stand sein.

Das Skript kennt auch `npm run release:test` (RC-Tag direkt vom aktuellen Branch, mit direktem Push auf diesen Branch). Für RCs auf `dev` gilt der Weg über den Pull Request oben.

## Testbuild ohne Veröffentlichung

`Release Build` lässt sich nicht von Hand starten. Für Testbuilds den Workflow `Test Release Build` (`.github/workflows/test-release.yml`) nutzen, er lädt die Installer nur als Artefakte hoch.

## Workflows ändern

`scripts/release-workflow-contract.test.cjs` (`npm run test:release-contracts`) prüft:

- Jede Action ist auf einen Commit festgelegt, die Version steht als Kommentar dahinter. Beim Aktualisieren beides ändern.
- Signier-Secrets stehen nur an den Schritten, die signieren, nie am ganzen Job.
- Das PowerShell-Modul `TrustedSigning` wird in fester Version installiert.

## DeckLink Helper Hosting (ohne SDK) - Einmalig vorbereiten

Das fertige Helper-Binary liegt als Asset in einem Release des Bridge-Repos (z. B. Tag `helper-assets-20260924`). Keine SDK-Dateien hochladen. Verbindliche Anleitung: `apps/bridge/native/decklink-helper/DEPLOY.md`.

Security-Hinweis: Die CI lädt die Helper-Binaries von einer URL. Die Integrität wird per SHA256 geprüft. Nutze nur kontrollierte Release-Assets und aktualisiere die Hashes bei jedem neuen Helper-Build.

### Schritt A: Helper lokal bauen (macOS arm64)

1. DeckLink SDK lokal installieren (nur auf deinem Build-Mac).
2. Im Repo: `apps/bridge/native/decklink-helper/README.md` folgen.
3. `./build.sh` ausführen, das Binary landet in:
   - `apps/bridge/native/decklink-helper/decklink-helper`
4. Datei umbenennen zu `decklink-helper-arm64`.

Kurzweg vom Repo-Root:

```bash
npm run prepare:decklink-helper-release
```

Der Befehl:

- baut den Helper fuer die aktuelle macOS-Architektur
- erzeugt standardmaessig `decklink-helper-arm64` bzw. `decklink-helper-x64`
- gibt `minOS` und `SHA256` direkt aus

### Schritt B: Release-Assets hochladen (GitHub UI)

1. Öffne GitHub → Bridge-Repo → **Releases** → **Draft a new release**.
2. Tag setzen, der nicht mit `v` beginnt, z. B. `helper-assets-<Datum>`. Ein `v*`-Tag würde den Release-Workflow starten.
3. Das Release nicht als „Latest" markieren, sonst lesen App-Updater und Web-App es als Stable.
4. Asset hochladen:
   - `decklink-helper-arm64`
5. **Publish release**.

## SDL2 macOS Runtime Bundle (einmalig pro Runtime-Version)

Kurzweg vom Repo-Root:

```bash
npm run prepare:sdl2-macos-release
```

Der Befehl:

- erstellt ein macOS-SDL2-Bundle fuer die aktuelle Architektur
- erzeugt standardmaessig `sdl2-macos-arm64.tar.gz` bzw. `sdl2-macos-x64.tar.gz`
- prueft, dass die gebuendelte SDL2-Runtime `minOS <= 13.0` hat
- gibt `SHA256` direkt aus

Bevorzugter Weg fuer reproduzierbare Release-Assets:

1. GitHub Actions → **Build SDL2 macOS Asset**
2. `sdl_version` setzen, z. B. `2.30.12`
3. `deployment_target` auf `13.0` lassen
4. `runner_label` standardmaessig auf `macos-15` lassen
5. `publish_release=true` lassen
6. Workflow starten

Der Workflow:

- baut SDL2 aus dem offiziellen Source-Tarball auf einem macOS-Runner
- erzeugt `sdl2-macos-arm64.tar.gz` oder `sdl2-macos-x64.tar.gz`
- lädt das Bundle als Actions-Artefakt hoch
- veröffentlicht es optional zusätzlich als GitHub-Release-Asset mit stabiler Download-URL
- schreibt `SHA256` und Ziel-URL in die Workflow-Zusammenfassung

Workflow-Datei:

- `.github/workflows/build-sdl2-macos-asset.yml`

GitHub-Secrets fuer den Release-Workflow:

- `SDL2_MACOS_URL_ARM64`
- `SDL2_MACOS_SHA256_ARM64`

`SDL2_MACOS_URL_X64` und `SDL2_MACOS_SHA256_X64` sind derzeit ungenutzt (kein macOS-x64-Build im Release-Workflow).

Hinweis:

- Diese Secrets sind jetzt optional.
- Wenn sie gesetzt sind, verwenden die Release-Workflows das gepinnte SDL2-Bundle.
- Wenn sie nicht gesetzt sind, bauen `release.yml` und `test-release.yml` SDL2 automatisch direkt aus dem offiziellen Source-Tarball.
- Der dedizierte Workflow `Build SDL2 macOS Asset` bleibt trotzdem sinnvoll, wenn du reproduzierbare und wiederverwendbare SDL2-Artefakte haben willst.

### Presentation Runtime (LibreOffice, macOS arm64)

Fuer schnelle macOS-arm64-Release-Builds wird ein pre-signed LibreOffice-Bundle als GitHub Release Asset verwendet.

Workflow:

1. GitHub → App-Repo → **Actions**
2. Workflow **Build Presentation Runtime macOS Asset** starten
3. `runner_label=macos-15`, `publish_release=true`
4. Aus der Workflow-Zusammenfassung URL und SHA256 notieren

Workflow-Datei:

- `.github/workflows/build-presentation-runtime-macos-asset.yml`

Details:

- `apps/bridge/vendor/presentation-runtime/DEPLOY.md`

GitHub-Secrets fuer den Release-Workflow:

- `PRESENTATION_RUNTIME_URL_ARM64`
- `PRESENTATION_RUNTIME_SHA256_ARM64`

Hinweis:

- Diese Secrets sind in `release.yml` und `test-release.yml` Pflicht: ohne sie bricht der macOS-Job im Schritt „Validate macOS release secrets" ab.
- CI laedt nur das pre-signed Tarball; `electron-builder` signiert `LibreOffice.app` nicht erneut (`signIgnore` in `electron-builder.json`).

### Schritt C: SHA256 berechnen (lokal)

```bash
shasum -a 256 apps/bridge/native/decklink-helper/decklink-helper-arm64
```

### Schritt D: Secrets im App-Repo setzen (GitHub UI)

1. Öffne GitHub → App-Repo (dieses Repo).
2. Klicke **Settings** → **Secrets and variables** → **Actions**.
3. **New repository secret** anlegen:
   - `DECKLINK_HELPER_URL_ARM64` = `https://github.com/<owner>/<repo>/releases/download/<tag>/decklink-helper-arm64`
   - `DECKLINK_HELPER_SHA256_ARM64` = Hash aus Schritt C
   - `SDL2_MACOS_URL_ARM64` = URL aus dem Workflow **Build SDL2 macOS Asset**
   - `SDL2_MACOS_SHA256_ARM64` = SHA256 aus der Workflow-Zusammenfassung
   - `PRESENTATION_RUNTIME_URL_ARM64` = URL aus dem Workflow **Build Presentation Runtime macOS Asset**
   - `PRESENTATION_RUNTIME_SHA256_ARM64` = SHA256 aus der Workflow-Zusammenfassung

### Schritt E: Test-Run (optional, manuell)

1. GitHub → App-Repo → **Actions**.
2. Workflow **Test Release Build** auswählen.
3. **Run workflow** klicken.
4. Nach Abschluss unter **Artifacts** macOS ARM64 und Windows x64 prüfen.

## MODNet Model Hosting (Windows, ohne externes Rate-Limit)

Das Modell liegt als Asset an einem Release des Bridge-Repos. Kein
Hugging-Face-Direct-Download in CI.

Security-Hinweis: Die CI lädt das Modell von `MODNET_MODEL_URL`. Die Integrität
wird gegen `sha256` in `models/manifest.json` geprüft. Nur kontrollierte
Release-Assets verwenden und den Manifest-Hash bei jedem Modell-Update committen.

### Schritt A: Modell lokal bereitstellen

1. `modnet.onnx` nach `apps/bridge/native/meeting-helper/models/modnet.onnx` legen.
2. Hash in `manifest.json` aktualisieren:

```bash
bash scripts/hash-meeting-model.sh modnet.onnx
```

Kurzweg vom Repo-Root:

```bash
npm run prepare:modnet-model-release
```

Der Befehl gibt `SHA256` und den Asset-Pfad aus.

### Schritt B: Release-Asset hochladen (GitHub UI)

1. GitHub → Bridge-Repo → **Releases** → **Draft a new release**.
2. Tag setzen, der nicht mit `v` beginnt, und das Release nicht als „Latest" markieren.
3. Asset hochladen: `modnet.onnx`.
4. **Publish release**.

### Schritt C: Secret im App-Repo setzen

1. GitHub → App-Repo → **Settings** → **Secrets and variables** → **Actions**.
2. **New repository secret**:
   - `MODNET_MODEL_URL` =
     `https://github.com/<owner>/<repo>/releases/download/<tag>/modnet.onnx`

Kein separates SHA-Secret nötig, der Hash kommt aus `manifest.json`.

Details: `apps/bridge/native/meeting-helper/models/DEPLOY.md`

## FrameBus Addon - CI-Build

Das native FrameBus Node-Addon wird automatisch beim `dist:*` Build erstellt:

- **Build:** `npm run build:framebus` (via `scripts/build-framebus.sh`) – baut für die eingesetzte Electron-Version
- **Paketierung:** `framebus.node` landet via `extraResources` in `bridge/native/framebus/build/Release/`
- **Windows-Signatur:** `framebus.node` ist eine PE-DLL und steht in `WINDOWS_NATIVE_RESOURCES` (`scripts/sign-windows-native-resources.cjs`); `scripts/verify-windows-release-signatures.ps1` prüft die Signatur. Unsigniert blockieren Smart App Control / WDAC das Addon und die Bridge meldet `FrameBus writer not ready` (Feldbefund).
- **Kein separater Schritt nötig** – das Addon wird vor jedem Release-Build gebaut

## Display Helper (ohne SDK) - CI-Build

Der Display Helper wird **nicht** separat gehostet wie der DeckLink Helper. Er wird direkt in der CI gebaut:

- **macOS Runners:** SDL2 wird fuer Release-Builds als gepinntes Bundle geladen (`npm run download:sdl2-macos`), danach `build:display-helper`.
- **Fallback:** Falls kein SDL2-Bundle per Secret konfiguriert ist, baut `npm run ensure:sdl2-macos` SDL2 direkt aus Source mit `minOS 13.0`.
- **Ventura-Kompatibilität:** `DISPLAY_HELPER_MACOSX_DEPLOYMENT_TARGET=13.0`, `DECKLINK_HELPER_MACOSX_DEPLOYMENT_TARGET=13.0` und `MACOS_FLOOR_VERSION=13.0` sind fuer Release-Builds gesetzt.
- **Portable Runtime:** `build:display-helper` bundelt `libSDL2-2.0.0.dylib` neben dem Binary, der Helper linkt auf `@loader_path/libSDL2-2.0.0.dylib`.
- **Fail-Fast Check:** `scripts/verify-release-artifacts.sh` muss fehlschlagen, wenn `display-helper` noch absolute SDL2-Pfade (`/opt/homebrew`, `/usr/local`, `SDL2.framework`) enthält oder `minos > 13.0` ist.
- **SDL2-Runtime-Floor:** `SDL2_STRICT_MINOS=1` blockiert Release-Builds, wenn die verwendete SDL2-Runtime selbst nicht Ventura-kompatibel ist. In diesem Fall muss ein kompatibles SDL2-Bundle per GitHub-Release-Asset bereitgestellt werden.
- **Signing:** Bei gesetztem `APPLE_SIGNING_IDENTITY` werden Runtime-Dylib und Binary automatisch mit `codesign` signiert (für Notarization).
- **Kein separater Release nötig** – das Binary landet in der gepackten App.

## MSVC-Runtime neben den Windows-Helfern (CI-Build)

`display-helper.exe` und `meeting-helper.exe` (plus SDL2/ONNX-Runtime/OpenVINO-DLLs) sind `/MD`-Builds. Ohne installiertes VC++-Redistributable startet der Helfer auf dem Kunden-PC mit `0xC0000135` (`STATUS_DLL_NOT_FOUND`) nicht (Feldbefund 19.10.). Der Windows-Runner hat das Redistributable installiert und sieht das Problem in den Smoke-Tests nicht. Entscheidung (26.10.): den kompletten `Microsoft.VC143.CRT`-Satz als `extraResources` neben **beide** Helfer packen – nicht `/MT`, nicht `vc_redist` im NSIS (das MSI-Ziel bliebe kaputt).

- **Single Source of Truth:** `scripts/lib/windows-vc-runtime.cjs` (DLL-Liste, Helfer-Ordner `native/display-helper` und `native/meeting-helper`, Staging-Ordner `build/windows-vc-runtime/`). PowerShell/Bash lesen die Liste über `node scripts/list-windows-vc-runtime-paths.cjs [--staged|--dlls]`.
- **Staging:** `npm run prepare:vc-runtime:windows` (`scripts/prepare-windows-vc-runtime.ps1`) läuft in `dist:win` direkt nach `build:meeting-helper`; Quelle ist `$env:VCToolsRedistDir\x64\Microsoft.VC143.CRT` (von `ilammy/msvc-dev-cmd` gesetzt, Fallback `vswhere`). Fehlt eine DLL, bricht der Build ab.
- **Fail-Fast Check:** `scripts/verify-release-artifacts.sh --arch x64` verlangt die gestagten DLLs vor `electron-builder`.
- **Packaging:** `electron-builder.config.cjs` kopiert den Satz nach `resources/native/display-helper/` und `resources/native/meeting-helper/` (Dopplung gewollt: Windows sucht zuerst im Exe-Ordner).
- **Dependency-Gate:** Workflow-Step „Verify Windows native helper dependencies (dumpbin)" nach „Build Electron App" ruft `scripts/verify-windows-native-dependencies.cjs` auf: `dumpbin /DEPENDENTS` auf jede gepackte Helfer-Exe/-DLL; jeder Import muss eine Windows-System-DLL (Allowlist in `scripts/lib/windows-native-dependency-policy.cjs`) oder eine Datei im selben Ordner sein. So fällt eine fehlende CRT-DLL auch auf einem Runner **mit** Redistributable auf.
- **Signaturen:** Die CRT-DLLs tragen Microsofts Authenticode-Signatur und werden **nicht** mit dem Broadify-Zertifikat nachsigniert (nicht in `scripts/sign-windows-native-resources.cjs`). `scripts/verify-windows-release-signatures.ps1` prüft Existenz, gültige Signatur und Signer mit `O=Microsoft Corporation` im Subject (der CN der VC-Runtime kann `Microsoft Windows` lauten); beide Smoke-Tests (MSI, NSIS) verlangen die installierten Dateien.
- **Contract-Tests:** `npm run test:release-contracts` (`scripts/windows-vc-runtime.test.cjs`, `scripts/windows-native-dependencies.test.cjs`).
- **Opt-in `pgm-helper.exe`:** Nur mit dem Build-Schalter `BROADIFY_PGM_WINDOWS=1` kommt ein dritter Helfer-Ordner `native/pgm-helper` dazu, zusammen mit der Exe im Paket, in der Signierliste und in `scripts/verify-release-artifacts.sh`. Der Schalter ist standardmäßig aus. Stable-Builds setzen ihn nie; RC-Builds auf Windows setzen ihn im Workflow (`release.yml`, Schritt „Resolve release channel and relay config", ADR-0015). Ohne ihn gilt alles oben unverändert. Einzelheiten, Opt-in-Build und Vertragstest (`scripts/pgm-helper-windows-release-contract.test.cjs`): `docs/bridge/features/pgm-live-preview-windows.md`, Abschnitt „Paketierung (D10)".

## Release verifizieren

1. GitHub → **Actions**: Workflow **Release Build** läuft mit zwei parallelen Builds (macOS ARM64, Windows x64).
2. GitHub → **Releases**: Es gibt ein Release `Release v<version>` mit diesen Artefakten:
   - `Broadify-Bridge-<version>-arm64.dmg` (macOS Apple Silicon)
   - `Broadify-Bridge-<version>-arm64.zip` (macOS Updater-Paket)
   - `Broadify-Bridge-<version>-x64.exe` (Windows NSIS Installer, primär für Auto-Update)
   - `Broadify-Bridge-<version>-x64.msi` (Windows MSI, für manuelle Kundeninstallation)
   - dazu Update-Metadaten (`*.yml`) und `*.blockmap`

Im RC-Kanal heißen die Artefakte `Broadify-Bridge-RC-<version>-<arch>.<ext>` (`electron-builder.config.cjs`).

Für Windows zusätzlich prüfen:

- Der Workflow-Schritt `Verify Windows native helper dependencies (dumpbin)` ist erfolgreich.
- Der Workflow-Schritt `Assert Windows installer artifacts` ist erfolgreich.
- Der Workflow-Schritt `Smoke test Windows unpacked display helper` ist erfolgreich.
- Der Workflow-Schritt `Verify Windows signatures` ist erfolgreich für `.exe` und `.msi`.
- Die Workflow-Schritte `Smoke test Windows MSI install` und `Smoke test Windows NSIS install` sind erfolgreich.
- `latest.yml` verweist auf die NSIS-`.exe`; die `.msi` ist nur manueller Download.

Für macOS zusätzlich prüfen:

- Der Build-Schritt `verify-macos-release-signing.sh` ist erfolgreich und loggt `[MacSignVerify] Main executable LC_UUID -> <uuid>`. Die UUID muss sich zwischen Prod und RC unterscheiden (Local-Network-Privacy, siehe `docs/signing/apple-signing.md`, Abschnitt "Main executable UUID"). Manuell: `dwarfdump --uuid "<App>.app/Contents/MacOS/<Name>"` gegen `node scripts/patch-macos-main-executable-uuid.cjs --print-expected ...`.

Für RC-Releases zusätzlich prüfen:

- Release ist in GitHub als `Pre-release` markiert
- die installierte App zeigt im Updater-Dialog den Kanal `rc`
- produktive Geräte auf `latest` sehen kein neues Update

## Auto-Update und Download-Assets

- **Kein Auto-Update aus MSI-Installationen**: Die MSI enthält den NSIS-Elevate-Helper (`resources\elevate.exe`) nicht; die App erkennt daran eine MSI-/Portable-Installation, deaktiviert den Updater (Status `disabled`, `errorCode: "msi_install"`) und zeigt im Update-Dialog den Hinweis, die aktuelle `.exe` zu installieren. Ein NSIS-Update über eine MSI-Installation würde sonst die App ohne Installation beenden bzw. ein zweites Produkt registrieren.
- **Download-Links der Web-App**: Die Web-App liest die Releases über die GitHub Releases API (`broadify-webapp`: `app/api/github/release/route.ts`, Env `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME`). Stable kommt aus `releases/latest` (liefert keine Pre-Releases), RC aus der Release-Liste (erstes Pre-Release mit Tag-Endung `-rc.N`).
- **Filter-Regeln für Download-Assets**: Die API liefert alle Assets. Verwendet werden `.dmg`, `.exe` und `.msi`; `.blockmap` (Delta-Updates) und `.yml`/`.yaml` (Update-Metadaten) werden ignoriert. Für Windows ist die `.exe` (NSIS-Installer mit Auto-Update) der Standard-Download; die `.msi` ist das Paket für IT-Verteilung ohne Auto-Update. MSI-Installationen aktualisieren sich nicht selbst: neue Versionen werden dort manuell über die `.msi` eingespielt oder einmalig auf die `.exe` gewechselt (MSI deinstallieren, `.exe` installieren).
- **Offene Frage (privates Repo)**: Der Updater sendet nur dann einen GitHub-Token mit, wenn `BROADIFY_UPDATER_GITHUB_TOKEN` gesetzt ist (`src/electron/services/app-updater.ts`). Der Release-Workflow schreibt keinen Token in die gepackte `.env`. Ob das Release-Repo öffentlich bleibt oder ein Token verteilt werden muss, ist nicht dokumentiert entschieden.

## Häufige Probleme und Lösungen

### Problem: Nach dem Tag-Push startet kein Workflow-Run

Der Workflow startet bei jedem Tag `v*`. Startet kein Run, beginnt der Tag nicht mit `v` oder der getaggte Commit enthält `.github/workflows/release.yml` nicht.

### Problem: Tag sitzt auf dem falschen Commit oder das Release ist fehlerhaft

Neue Versionsnummer vergeben (bei RCs die nächste RC-Nummer) und neu taggen. Einen bereits gepushten Tag nicht per Force-Push überschreiben: der Workflow liefe erneut und würde ein veröffentlichtes Release überschreiben, aus dem Installationen ihre Updates ziehen.

## Checkliste vor Release

- [ ] Alle Features sind auf `dev` gemerged
- [ ] Tests laufen erfolgreich (`npm run test`)
- [ ] Version in `package.json` und `package-lock.json` ist gesetzt und passt zum Tag
- [ ] Tag beginnt mit `v`; RC-Tags enthalten `-rc.N`, Stable-Tags tragen kein Suffix
- [ ] RC: Tag sitzt auf dem Merge-Commit des Release-PRs auf `dev`
- [ ] Stable: Versionsbasis angehoben, Skript läuft auf `main`
- [ ] GitHub Secrets für beide Jobs und den Kanal sind gesetzt (siehe „Voraussetzungen")
- [ ] ATEM-Realgeräte-Test mit mindestens einem ATEM ist dokumentiert (`docs/integration/atem-macro-feedback-qa-runbook.md`)

## Nach dem Release

1. **Web-App Integration:** Download-Links sind über GitHub Releases API verfügbar
2. **Monitoring:** Prüfe GitHub Actions Logs auf Fehler
3. **Testing:** Teste Downloads für alle Plattformen

## Weitere Informationen

- [SHORT_RELEASE_PROCESS.md](./SHORT_RELEASE_PROCESS.md) - Spickzettel der Befehle
- [signing/apple-signing.md](./signing/apple-signing.md), [signing/windows-signing.md](./signing/windows-signing.md) - Signierung
