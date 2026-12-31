# broadify Virtual Camera Helper (macOS)

CoreMediaIO Camera Extension, die den MeetingHelper-Program-Output als
virtuelle Kamera ("broadify Camera") in Teams, Zoom, Google Meet und Browsern bereitstellt.
Das Windows-Gegenstueck steht in `windows/README.md`.

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Architektur

```
meeting-helper (C++)             vcam-helper (dieses Verzeichnis)
  Program frame store ─BGRA8 stream▶  127.0.0.1:18787/stream.rgba
                                      │  RawFrameStreamReader (lazy lifecycle)
                                      ▼
                                  BroadifyVCamExtension (CMIOExtension)
                                    ▼
                                  Teams / Zoom / Meet / Browser
```

CMIO-Extensions sind sandboxed und lesen den MeetingHelper-Output ueber einen
lokalen Raw-Frame-Stream auf `127.0.0.1`. Der direkte POSIX-shm-FrameBus ist fuer
die aktivierte SystemExtension nicht der zuverlaessige Transport.

- `BroadifyVCamExtension/RawFrameStreamReader.swift` — persistenter Reader fuer
  `/stream.rgba`; startet nur waehrend aktiver CMIO-Streams, puffert den
  neuesten Frame im Hintergrund und kopiert ihn pro Live-Tick in den PixelBuffer.
- `BroadifyVCamExtension/` — Camera Extension (Swift, `CMIOExtensionProvider`).
  Meldet genau ein Format (`1920x1080` BGRA, 30 fps), wechselt zwischen
  1-FPS-Idle und 30-FPS-Live-Timer und skaliert abweichende Raw-Frames in diese
  feste Programmgeometrie. Ohne aktive Engine wird ein gecachter "No Signal"-
  Frame gesendet, damit die Kamera auswählbar bleibt.
- `BroadifyVCam/` — Container-App (SwiftUI-Stub), aktiviert/deaktiviert die
  System Extension über `OSSystemExtensionManager`. Beim Start prüft sie den
  App-Standort (App-Translocation-Banner); mit `--activate` fordert sie die
  Aktivierung automatisch für die Bridge an.
- `project.yml` — [XcodeGen](https://github.com/yonaskolb/XcodeGen)-Definition.

Die WebApp-Preview nutzt den internen MJPEG-Preview-Store des Meeting-Helpers;
sie kann deshalb korrekt aussehen, auch wenn die aktive macOS-SystemExtension
noch eine alte Version nutzt oder den Raw-Frame-Stream nicht erreicht.

## Build

Voraussetzungen: Xcode 15+, XcodeGen (`brew install xcodegen`), Apple Developer Team.

```bash
# Team ID in project.yml pruefen/anpassen (DEVELOPMENT_TEAM)
npm run build:vcam-helper
```

`npm run verify:vcam-helper` prueft die installierte App und Extension. `build:vcam-helper` ist Teil der `dist:mac:*`-Ketten, `verify:vcam-helper` Teil von `dev:electron`.

Das Script erzeugt `apps/bridge/native/vcam-helper/build/Release/BroadifyVCam.app`.
Alternativ kann das Projekt mit `xcodegen generate` erzeugt und in Xcode gebaut werden.

## Signierung

Camera Extensions laufen nur signiert. Beide Targets benötigen:

1. **Team & Bundle-IDs:** `com.broadify.vcam` (App) und
   `com.broadify.vcam.extension` (Extension) im Developer-Portal registrieren.
   Die eingebettete Extension muss im App-Bundle als
   `Contents/Library/SystemExtensions/com.broadify.vcam.extension.systemextension`
   liegen (Dateiname = Bundle-ID).
2. **Capabilities:**
   - App: `System Extension` + App Sandbox
   - Extension: App Sandbox + `com.apple.security.network.client`
   - Extension Info.plist: `CMIOExtension` mit `CMIOExtensionMachServiceName`
     `$(TeamIdentifierPrefix)$(PRODUCT_BUNDLE_IDENTIFIER)`
3. **Provisioning:** Automatic Signing mit dem Team reicht für Entwicklung.
   Für Distribution außerhalb des App Store: Developer-ID-Zertifikat + Notarisierung
   (`xcrun notarytool submit … --wait`, danach `xcrun stapler staple`).
4. **Install-Flow:** Die installierte App nicht nachträglich mit einem anderen
   Team re-signieren. Das Install-Script kopiert den bereits korrekt signierten
   Xcode-Build unverändert nach `/Applications`.

Hinweis Entwicklung ohne Notarisierung: SIP-geschützte Systeme verlangen für
unsignierte/ad-hoc Extensions den Entwicklermodus:

```bash
systemextensionsctl developer on   # erfordert Neustart von SIP-Einstellungen ggf.
```

## Aktivierung

1. Gebaute `BroadifyVCam.app` nach `/Applications` kopieren (System Extensions
   werden nur aus `/Applications` aktiviert). Wichtig: nie direkt aus einem
   DMG, dem Downloads-Ordner oder dem Bridge-Ressourcenordner starten —
   Gatekeeper führt die App dann App-Transloziert aus und macOS lehnt die
   Aktivierung mit `OSSystemExtensionError code 3` ab. Der Bridge-Installpfad
   entfernt das Quarantäne-Attribut automatisch; bei Handinstallation:
   `xattr -dr com.apple.quarantine /Applications/BroadifyVCam.app`.
2. App aus `/Applications` starten und auf "Activate extension" klicken. Läuft
   die App vom falschen Ort, zeigt sie stattdessen einen Hinweis mit
   "Show in Finder".
3. macOS-Dialog bestätigen, dann in **System Settings → General → Login Items & Extensions → Camera Extensions** `broadify Virtual Camera` aktivieren.
   Die Container-App kann diese Seite per Button **Open System Settings** direkt öffnen.
   Eine reine In-App-Freigabe ist von Apple für System Extensions nicht erlaubt.
4. Falls kein Dialog erscheint, auf "Activate extension" klicken.
5. Prüfen: `systemextensionsctl list` zeigt `com.broadify.vcam.extension`
   als `(1.0/20)` und `[activated enabled]`. Die Build-Nummer stammt aus
   `project.yml` (`CFBundleVersion`) und ist hier bei jeder Erhöhung mitzupflegen.
6. In Teams/Zoom/Meet als Kamera "broadify Camera" auswählen.

Deaktivieren: App → "Deactivate extension" oder
`systemextensionsctl uninstall <TeamID> com.broadify.vcam.extension`.

## End-to-End-Test mit der Meeting-Engine

1. Bridge starten; die Meeting-Engine über die WebApp starten
   (`meeting_engine_start`).
2. Virtuelle Kamera starten: Relay-Command
   `meeting_output_configure` mit `target: "virtual_camera"` und `action: "start"`.
   Die Bridge oeffnet `BroadifyVCam.app`; die App fordert die Aktivierung beim
   Start automatisch an. Ein FrameBus-Output ist dafür nicht nötig: Die
   virtuelle Kamera liest den Raw-Frame-Stream.
3. Kamera in einer Meeting-App auswählen — das komponierte Programmbild erscheint.
   Ohne laufende Engine zeigt die Kamera das "No Signal"-Muster.

Wenn nur das graue "No Signal"-Muster erscheint, zuerst den Raw-Stream und die
aktive Extension prüfen:

```bash
lsof -nP -iTCP:18787 -sTCP:LISTEN
/usr/bin/log show --last 5m --style compact --predicate 'subsystem == "com.broadify.vcam.extension"'
strings /Library/SystemExtensions/*/com.broadify.vcam.extension.systemextension/Contents/MacOS/BroadifyVCamExtension | grep raw-frame-stream
```

Die MeetingHelper-Logs müssen `meeting_vcam_raw` mit `event:"listening"` zeigen.
Die Extension-Logs müssen `Connected to raw VCam frame stream` zeigen. Fehlt der
`strings`-Treffer oder zeigt `systemextensionsctl list` einen Build vor `(1.0/20)`,
läuft noch eine alte SystemExtension; beim nächsten Engine-Start fordert die
Bridge die Ersetzung automatisch an, sofern `BRIDGE_VCAM_AUTO_UPGRADE_ON_START`
nicht auf `0` gesetzt ist.

## Offene Punkte

- Dynamische FPS/Format-Verhandlung (aktuell fix `1920x1080` BGRA bei 30 fps).
