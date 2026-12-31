# Integration – Fehlerkatalog (Auszug)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Bridge
- **Outputs not configured**: Output‑Config fehlt → erst `graphics_configure_outputs` senden
- **Output format not supported**: Format passt nicht zu Display‑Modes
- **DeckLink helper not executable**: Helper‑Binary fehlt oder keine Exec‑Rechte
- **output_device_not_found / Display output `<id>` is not connected**: Persistierte `video_hdmi`-Config, deren Ziel-Port nicht im Device-Cache ist (Display abgezogen oder noch nicht erkannt) → kein DeckLink-Fallback mehr; Config bleibt gespeichert, Output-Supervisor wartet mit Backoff auf den Device-Change → Display anschließen oder Output neu konfigurieren; Details `docs/bridge/features/mode-activation.md`
- **Native display helper could not start (STATUS_DLL_NOT_FOUND)** / `diagnostics.display.state = missing_runtime` (Windows, Exit-Code 3221225781 = 0xC0000135, auch 0xC0000139 / 0xC0000142): `display-helper.exe` stirbt vor `main()`, weil die Microsoft-Visual-C++-Runtime fehlt → `vc_redist.x64` installieren oder Bridge neu installieren, dann Bridge neu starten; HDMI-Ausgänge fehlen bis dahin in `/outputs`; Log-Event `windows_display_helper_failed`; Details `docs/bridge/support/windows-display-helper-loader-diagnostics.md`
- **Native display helper exited with code N** / `diagnostics.display.state = helper_failed`: Display-Helper lief, aber Erkennung schlug fehl (Exit ≠ 0, Timeout 2 s, ungültige Antwort) → `stderr_excerpt` im Log-Event `windows_display_helper_failed` prüfen
- **Native Windows display helper spawn failed (code=ENOENT)** / `diagnostics.display.state = helper_missing`: `display-helper.exe` fehlt in `resources/native/display-helper` → Installation unvollständig, Bridge neu installieren
- **Port not available**: Port belegt oder nicht verfügbar

## Engine / ATEM (macOS)
- **CONNECTION_TIMEOUT / Connection timeout (ATEM)**: Keine Antwort auf UDP `:9910` → oft macOS „Lokales Netzwerk"-Berechtigung fehlt oder TCC-Eintrag hängt; Windows im gleichen Netz funktioniert typischerweise normal
- **Support-Workaround (TCC hängt)**: Broadify Bridge beenden → Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk → Haken bei „Broadify Bridge" (ggf. auch „Broadify Bridge RC") **entfernen** → **Mac neu starten** → App starten → Berechtigung neu erteilen → ATEM erneut verbinden
- **Erstversuch (Freigabe fehlt)**: Haken setzen, App neu starten (Cmd+Q)
- **RC vs. Release**: `com.broadify.bridge.rc` und `com.broadify.bridge` sind getrennte Apps — jeweils eigene Local-Network-Freigabe nötig
- **Abgrenzung**: ATEM Software Control am Mac ok, Broadify timeout → Permission für Broadify; beides timeout → Netzwerk (Subnetz, VLAN, VPN, Firewall)
- **Runbook**: `docs/bridge/support/macos-local-network-runbook.md`

### ATEM USB
- **atem_software_not_installed**, **device_busy**: Codes des ATEM-USB-Helpers; beschrieben in `apps/bridge/native/atem-usb-helper/README.md`

## Canon XC
- **permission_denied / EPERM / EACCES**: macOS blockiert die lokale Netzwerkverbindung → Local Network für „Broadify Bridge“ erlauben und App neu starten
- **network_unreachable / ENETUNREACH / EHOSTUNREACH**: Kamera-Netz ist vom Mac nicht erreichbar → aktives Interface, VLAN/Subnetz und Routing prüfen
- **connection_refused / ECONNREFUSED**: Host antwortet, aber Port/Protokoll passt nicht → Canon-Port und HTTP/HTTPS-Einstellung prüfen
- **timeout / ETIMEDOUT**: Keine rechtzeitige Antwort → Adresse, Port, Kamera-Netzwerkmodus, Firewall und Local Network Permission prüfen
- **canon_xc_failed**: Fallback-`errorCode` im Command-Ergebnis, wenn die Kamera-Antwort `ok:false` ist, aber keinen Diagnose-Code liefert (z. B. unerwartete HTTP-Antwort ohne Netzwerkfehler) → `error`/`data.message` und `data.result.response` prüfen; sonst trägt `errorCode` den Canon-Diagnose-Code aus dieser Liste (`timeout`, `connection_refused`, …)
- **[CanonXC] Device store invalid; leaving the file untouched**: `studio-adapters/canon-xc-devices.json` ist kein gültiges JSON oder verletzt das Schema → Kameraliste erscheint leer, Datei bleibt erhalten; beim nächsten Speichern wird sie als `canon-xc-devices.json.corrupt-<timestamp>` gesichert (Warnung mit Pfad) und neu angelegt

## Desktop
- **Port already in use**: Bridge kann Port nicht binden (Health‑Check Fehler)
- **Bridge not reachable**: Bridge läuft nicht oder falscher Host
- **Engine not connected**: Engine‑Aktionen vor Connect
- **Engine wird nach Bridge-Neustart nicht verbunden**: Die Bridge stellt Engine und Grafik-Output beim Start selbst wieder her (ADR-0014). Sie bleibt nur getrennt, wenn der Operator sie zuvor getrennt hatte oder das Gerät nicht erreichbar ist; die Wiederherstellung läuft still, der Stand steht in `engine_status.reconnect`

## Relay
- **command_result success=false**: Fehler im CommandRouter oder Validation; neben `error` trägt die Nachricht optional ein maschinenlesbares `code` (z. B. `request_id_conflict`, `resource_busy`)
- **`timeoutClass`**: Bei Timeouts antwortet das Relay mit HTTP 200, `success: false`, `code` und der `timeoutClass` des Commands (Relay `src/index.ts`); die Bridge schreibt dieselbe Klasse in ihre `command_sla_exceeded`-Logs
- **WebSocket error: self signed certificate in certificate chain (code: SELF_SIGNED_CERT_IN_CHAIN)** (auch `UNABLE_TO_VERIFY_LEAF_SIGNATURE`, `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`, `DEPTH_ZERO_SELF_SIGNED_CERT`): Firmen-Firewall/Proxy signiert die Relay-Verbindung mit eigener Root-CA (TLS-Inspection) → Root-CA muss im OS-Zertifikatspeicher liegen (Bridge lädt ihn mit `NODE_USE_SYSTEM_CA=1`), alternativ `NODE_EXTRA_CA_CERTS` oder Relay-Host von der Inspection ausnehmen; Runbook `docs/bridge/support/relay-tls-trust-runbook.md`
- **WebSocket error … (code: CERT_HAS_EXPIRED / CERT_NOT_YET_VALID / ERR_TLS_CERT_ALTNAME_INVALID)**: Zertifikat ungültig → Systemuhr und Proxy-Konfiguration prüfen
- **Disconnected from relay server (code: 1006)** direkt nach `WebSocket error`: Folge des Handshake-Fehlers, Ursache steht in der Fehlerzeile davor
- **[RuntimeDiagnostics] TLS trust store {…"systemCaEnabled":false…}**: OS-Zertifikatspeicher nicht aktiv (alte Version oder `NODE_USE_SYSTEM_CA` extern auf anderen Wert gesetzt)

## Weitere Bereiche (Verweise)
Diese Bereiche haben hier keine eigenen Einträge; die Codes sind an folgenden Stellen dokumentiert:
- Companion (`companion_invalid_payload`, `companion_unreachable`, ...): `docs/bridge/features/companion.md`
- Meeting und Aufnahme: `docs/bridge/features/meeting-status-contract.md`, `docs/bridge/features/meeting-recording.md`
- Virtuelle Kamera: `docs/bridge/features/virtual-camera-macos.md`, `docs/bridge/features/virtual-camera-windows.md`
- PGM: `docs/bridge/features/pgm-live-preview.md`
- DeckLink-Helper (Fatal-Codes): `apps/bridge/native/decklink-helper/README.md`
- Relay-Protokoll: `docs/bridge/features/relay-protocol.md`
