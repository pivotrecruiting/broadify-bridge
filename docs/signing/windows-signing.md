Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## 1. Außerhalb vom Code: Azure Artifact Signing einrichten

1. In Azure Subscription den Provider registrieren: Microsoft.CodeSigning.
2. Einen Artifact Signing Account anlegen (Region + Endpoint merken, z. B. https://weu.codesigning.azure.net).
3. Identity Validation (Public) im Portal starten und abschließen (für kommerzielle Public-Verteilung Pflicht).
4. Danach ein Certificate Profile vom Typ Public Trust anlegen.
5. In Microsoft Entra eine App Registration erstellen.
6. Für die App Registration ein Client Secret erzeugen.
7. Der App Registration die Rolle Artifact Signing Certificate Profile Signer auf dem Certificate-Profile-Scope geben.

## 2. Im Repo: electron-builder konfigurieren

In `electron-builder.json` unter `win` muss NSIS plus MSI aktiv sein. NSIS bleibt der primäre `electron-updater`-Pfad, MSI ist der kundenfreundliche manuelle Installer:

```json
{
  "win": {
    "target": ["nsis", "msi"],
    "icon": "./icon.png",
    "azureSignOptions": {
      "publisherName": "${env.AZURE_CODE_SIGNING_PUBLISHER_NAME}",
      "endpoint": "${env.AZURE_CODE_SIGNING_ENDPOINT}",
      "codeSigningAccountName": "${env.AZURE_CODE_SIGNING_ACCOUNT_NAME}",
      "certificateProfileName": "${env.AZURE_CODE_SIGNING_CERTIFICATE_PROFILE_NAME}",
      "TimestampRfc3161": "http://timestamp.acs.microsoft.com",
      "TimestampDigest": "SHA256"
    }
  },
  "nsis": {
    "oneClick": false,
    "perMachine": true,
    "packElevateHelper": true,
    "allowToChangeInstallationDirectory": true,
    "runAfterFinish": false,
    "include": "build/windows-installer.nsh"
  },
  "msi": {
    "oneClick": false,
    "runAfterFinish": false,
    "additionalLightArgs": ["-sval"]
  }
}
```

`additionalLightArgs: ["-sval"]` ist bewusst gesetzt: Auf GitHub Hosted Runnern mit `windows-2022` kann WiX `light.exe` bei ICE01-ICE105 an der Windows-Installer/Scripting-Umgebung des Runners scheitern (`LGHT0217`, "Windows Installer Service could not be accessed"). Die MSI-ICE-Validation wird deshalb im CI-Linking unterdrückt und durch konkrete Pipeline-Prüfungen ersetzt.

Virtuelle Kamera: Nur der NSIS-Installer registriert `broadify-vcam.dll` (`regsvr32` in `build/windows-installer.nsh`). Die MSI führt die NSIS-Makros nicht aus und registriert nichts; Folgen und Self-Heal stehen in `docs/bridge/features/virtual-camera-windows.md`.

## 3. CI/Build-Umgebung (Secrets)

Als GitHub-Secrets setzen und im Windows-Build-Job (`.github/workflows/release.yml`) als Env bereitstellen:

- AZURE_TENANT_ID
- AZURE_CLIENT_ID
- AZURE_CLIENT_SECRET
- AZURE_CODE_SIGNING_ENDPOINT
- AZURE_CODE_SIGNING_ACCOUNT_NAME
- AZURE_CODE_SIGNING_CERTIFICATE_PROFILE_NAME
- AZURE_CODE_SIGNING_PUBLISHER_NAME

## 4. Build ausführen (am besten Windows Runner)

1. Windows CI-Runner nutzen.
2. Build starten: npm ci dann npm run dist:win.
3. Ergebnis: signierte Artefakte in `dist/` (`.exe` für NSIS/Auto-Update, `.msi` für manuelle Kundeninstallation).
   - **Fail-fast ohne Signing-Konfiguration:** `electron-builder.config.cjs` bricht einen
     Windows-Build (`--win`, `-w`, `--windows`) sofort mit
     `Windows signing is not configured (missing: …)` ab, wenn eine der vier
     `AZURE_CODE_SIGNING_*`-Variablen fehlt oder leer ist
     (`scripts/lib/resolve-windows-signing-policy.cjs`). Es entsteht kein stiller,
     unsignierter Installer mehr, und `app-update.yml` kann nicht ohne `publisherName`
     ausgeliefert werden. Der Release-Workflow verlangt zusätzlich `AZURE_TENANT_ID`,
     `AZURE_CLIENT_ID` und `AZURE_CLIENT_SECRET` (Schritt „Validate Windows release secrets").
   - **Lokaler unsignierter Build (nur Entwicklung):** explizit per
     `BROADIFY_ALLOW_UNSIGNED_WINDOWS_BUILD=1 npm run dist:win` freischalten. Der Build
     meldet dann `[Signing] Windows signing policy: unsigned_opt_out (missing: …)` auf
     stderr. Solche Artefakte dürfen nie an Kunden oder in den Updater-Pfad gelangen;
     `electron-updater` prüft ohne `publisherName` keine Signatur.
   - Ohne Windows-Target (macOS-/Linux-Build, Diagnose-Skripte) wird die Policy nur als
     `not_applicable` protokolliert, der Build läuft normal weiter. Im CI greift zusätzlich
     der Secret-Guard in `.github/workflows/release.yml`; die Opt-out-Variable wird dort
     nicht gesetzt.
4. Der Build prüft vor `electron-builder` die Windows-Runtime-Artefakte (`scripts/verify-release-artifacts.sh --arch x64` in `dist:win`).
5. `scripts/sign-windows-native-resources.cjs` signiert nach dem Packen gezielt die
   nativen Helfer, DLLs und das FrameBus-Addon. Maßgeblich ist die Liste
   `WINDOWS_NATIVE_RESOURCES` im Skript; in RC-Builds kommt `pgm-helper.exe` dazu.
   `verify-windows-release-signatures.ps1` prüft danach **jede** gepackte `.exe` —
   ein neuer Helper muss also immer in diese Liste aufgenommen werden.
   Auch Node-Addons (`.node`) sind PE-DLLs: Windows Smart App Control und WDAC
   blockieren sie unsigniert, die Bridge meldet dann nur
   `FrameBus writer not ready`. `scripts/windows-signing-hooks.test.cjs` prüft,
   dass jeder Eintrag der Liste auch per `extraResources` gepackt wird und
   `framebus.node` enthalten ist.
   `scripts/register-windows-azure-signing-serialization.cjs` serialisiert dabei
   alle Azure-Signing-Aufrufe. Das verhindert die bekannten Dateisperren und
   NuGet-Installationskollisionen von electron-builder 25 bei parallelem Signing.

## 5. Signatur verifizieren (Pflicht)

Nach dem Build im CI:

```powershell
Get-ChildItem dist -Recurse -Include *.exe,*.msi | ForEach-Object {
  signtool verify /pa /v $_.FullName
}
```

Zusätzlich prüft der Windows-Workflow:

- genau eine NSIS-`.exe`, genau eine `.msi`, `latest.yml` und NSIS-`.blockmap`
- `latest.yml` verweist auf die NSIS-`.exe` und nicht auf die `.msi`
- Wenn `electron-builder` bei `--publish=never` kein `latest.yml` schreibt, erzeugt `scripts/ensure-windows-updater-metadata.mjs` die Metadaten deterministisch aus der NSIS-`.exe`.
- MSI lässt sich silent in ein temporäres Verzeichnis installieren und enthält die nativen Runtime-Dateien
- die nativen Runtime-DLLs `SDL2.dll`, `onnxruntime.dll` (plus
  `onnxruntime_providers_shared.dll`, `DirectML.dll`) und das FrameBus-Addon
  `framebus.node` besitzen eine gültige Authenticode-Signatur. Die Pflichtliste des
  Prüfskripts umfasst nur diese fünf Dateien; die OpenVINO-/TBB-DLLs und
  `broadify-vcam.dll` stehen dort nicht (sie werden signiert, aber nicht einzeln geprüft)
- die MSVC-Runtime-DLLs neben beiden Helfern (`Microsoft.VC143.CRT`-Satz, Liste in
  `scripts/lib/windows-vc-runtime.cjs`) existieren, tragen eine gültige Authenticode-Signatur
  und der Signer trägt `O=Microsoft Corporation` im Subject (der CN kann `Microsoft Windows` lauten). Diese DLLs werden **nicht** mit dem
  Broadify-Zertifikat nachsigniert (sie stehen bewusst nicht in
  `scripts/sign-windows-native-resources.cjs`); `Get-AuthenticodeSignature` in
  `scripts/verify-windows-release-signatures.ps1` schlägt fehl, falls doch jemand sie
  umsigniert oder eine fehlt.

## 6. Release-Best-Practices (kurz)

1. Immer alle Windows-Artefakte signieren (Installer + Helper-Binaries, falls separat verteilt).
2. Immer Timestamp setzen (sonst später ungültig, weil Signing-Zertifikate sehr kurz leben).
3. Publisher-Name konsistent halten.
4. Stable/RC-Channels nutzen, aber Reputation nicht mit zu vielen unnötigen neuen Artefakten zerfasern.
5. Microsoft SmartScreen-Reputation baut sich trotz gültiger Signatur erst über konsistente, signierte Downloads auf; die MSI-Datei verbessert die Installations-UX, ersetzt aber keine Reputation.

Quellen:

- Microsoft Quickstart Artifact Signing: https://learn.microsoft.com/en-us/azure/artifact-signing/quickstart
- Microsoft Signing Integrations (SignTool, Dlib, Timestamp): https://learn.microsoft.com/en-us/azure/artifact-signing/how-to-signing-integrations
- Microsoft RBAC-Rollen Artifact Signing: https://learn.microsoft.com/en-us/azure/artifact-signing/tutorial-assign-roles
- electron-builder Azure Trusted Signing: https://www.electron.build/code-signing-win.html
- electron-builder Windows config (azureSignOptions): https://www.electron.build/electron-builder.interface.windowsconfiguration
- electron-builder Parallel-Signing-Bug: https://github.com/electron-userland/electron-builder/issues/8615
- Upstream-Serialisierungsfix: https://github.com/electron-userland/electron-builder/pull/8632
