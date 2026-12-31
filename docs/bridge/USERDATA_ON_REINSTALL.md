# Bridge-Daten bei Update / Neuinstallation

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Wo liegt alles? In Electrons `userData`-Verzeichnis (`appData` plus Produktname), getrennt nach Kanal:

- **Produktion:** macOS `~/Library/Application Support/Broadify Bridge/`, Windows `%APPDATA%\Broadify Bridge\`
- **RC:** macOS `~/Library/Application Support/Broadify Bridge RC/`, Windows `%APPDATA%\Broadify Bridge RC\`

Die App (macOS: `.app`-Bundle in `/Applications`; Windows: per NSIS/MSI installiert) und dieser Datenordner sind **voneinander unabhängig**.

---

## Kernaussage: Was wird gelöscht?

| Vorgang | Was passiert mit den Daten |
|---|---|
| **Auto-Update** (electron-updater / „Quit & Install") | **Nichts gelöscht.** Nur die App wird ersetzt (macOS: das `.app`-Bundle). |
| **Manuelle Neuinstallation** (macOS: DMG/ZIP, App nach `/Applications` ziehen & ersetzen) | **Nichts gelöscht.** macOS fasst `Application Support` beim App-Austausch nicht an. |
| **„Cleane" Neuinstallation** (App löschen **und** den Datenordner manuell entfernen) | **Alles** unten Gelistete weg. |
| **Kanalwechsel** RC ↔ Produktion | Nichts gelöscht, aber die App liest einen **anderen** Ordner → Daten wirken „verloren" (liegen aber noch im jeweils anderen Ordner). |

> Es gibt **kein** Skript und keinen Uninstaller in diesem Projekt, das/der `userData` automatisch löscht. Datenverlust passiert nur durch **manuelles** Entfernen des Ordners oder durch einen Kanalwechsel.

---

## Datenkategorien im `userData`-Ordner

### A) Wichtige Nutzdaten — schmerzhaft bei Verlust (nur bei manuellem Ordner-Löschen weg)

| Datei / Ordner | Inhalt |
|---|---|
| `network-config.json` | Netzwerk-/Mixer-Konfiguration (ATEM etc.). Nur im Dev-Modus wird sie beim ersten Start aus `config/network-config.json` im Arbeitsverzeichnis kopiert; gepackte Builds starten mit dem eingebauten Default. |
| `engine/engine-connection.json` | Zuletzt gewählte Mixer-Verbindung, die die Bridge beim Start automatisch wiederherstellt. Form: `{ type, transport: "network", ip, port }` bzw. für USB `{ type, transport: "usb" }` ohne `ip`/`port` (ältere Dateien mit `ip: ""`/`port: 0` werden weiter gelesen). Verlust → Verbindung einmal manuell neu wählen. |
| `companion/companion-connection.json` | Bitfocus Companion im Netz: `{ host, http_port, satellite_port, desired, worked }`. `desired: false` ist das Trennen des Bedieners; `worked` heißt, dass eine Sitzung mit diesem Ziel schon einmal stand. Verlust → Companion einmal neu einrichten. |
| `bridge-id.json` | Stabile Bridge-ID (UUID). Neu → die Bridge gilt für Backend/Relay als andere Instanz. |
| `bridge-profile.json` | Vom Nutzer gesetzter Bridge-Name + Zeitpunkt der AGB-Zustimmung (`termsAcceptedAt`). Verlust → Name weg, AGB müssen erneut akzeptiert werden. |
| `security/relay-bridge-identity.json` | Relay-Identität / Pairing (Datei-Rechte `0600`). Verlust → Bridge muss sich neu mit dem Relay verbinden/pairen. |
| `graphics-output.json` | Grafik-Ausgabe-Konfiguration (Zielbildschirm, Auflösung …). |
| `graphics-assets/` + `assets.json` | Hochgeladene Grafik-Assets (Lower Thirds, Bilder …) und deren Manifest. |
| `graphics/` | Arbeits-/Ablageverzeichnis der Grafik-Engine. |
| `studio-adapters/canon-xc-devices.json` | Gespeicherte Canon-XC-Kameras (Host, Port, Zugangsdaten). Ist die Datei defekt (kein JSON / Schema verletzt), zeigt die Bridge keine Kameras an, loggt `[CanonXC] Device store invalid` und lässt die Datei unangetastet; beim nächsten Speichern wird sie als `canon-xc-devices.json.corrupt-<timestamp>` daneben gesichert und neu geschrieben. Die `.corrupt-*`-Sicherung kann manuell zurückbenannt werden. |
| `recording-upload/settings.json` + `queue.json` | Aufnahme-Upload zur Plattform (ADR-0011): der von der Web-App gesetzte Opt-in-Hinweis (`enabled`, Standard `false`) und die Warteschlange der Uploads (lokaler Pfad der Aufnahme, Größe, Format, Fortschritt, Upload-URL; nie das Upload-Token). Verlust → laufende Uploads werden nicht fortgesetzt; die Aufnahmen selbst liegen woanders und bleiben unberührt, der Hinweis kommt beim nächsten Verbinden der Web-App wieder. |
| `meeting/meeting-session.json` | Meeting-Sitzung, die die Bridge beim Start wiederherstellt. |
| `meeting/camera-rotations.json` | Drehung je Kamera. |
| `pgm/pgm-source.json` | Gewählte Live-PGM-Quelle. |
| `streamdeck/mapping.json` | Stream-Deck-Belegung. |
| `power/sockets.json` | Schaltbare Steckdosen. |
| `meeting-media/<asset_id>/` | Präsentationen und Videos der Meeting-Medienbibliothek. |
| `meeting-backgrounds/` + `index.json` | Keyer-Hintergrundbilder. |
| `session-log/` | Session-Event-Log, nur bei gesetzter `POSTPRO_API_URL`. |
| `intelligence/usage/usage-current.jsonl`, `intelligence/upload-queue.json` | Conversation Intelligence: Usage-Events und Upload-Warteschlange. |
| `vcam-self-heal.json` (Windows) | Einmal-Sperre der VCam-Registrierung. |
| `bridge-start-config.json` | Startkonfiguration der Desktop-App (wie der Bediener die Bridge zuletzt gestartet hat). |
| `graphics-renderer-profile/` | Isoliertes Electron-Profil des Offscreen-Graphics-Renderers. Enthält nur Renderer-Runtime-/Chromium-State. |
| `.env` | Lokale Env-Overrides für Support/Betrieb. Honorierte Schlüsselfamilien: Updater (`BROADIFY_DISABLE_AUTO_UPDATE`, `BROADIFY_UPDATER_CHECK_INTERVAL_MS`, `BROADIFY_UPDATER_GITHUB_TOKEN`), Logging (`BRIDGE_LOG_*`), Graphics (`BRIDGE_GRAPHICS_*`), Aufnahme-Upload (`BRIDGE_RECORDING_UPLOAD_MAX_KBPS`), TLS (`NODE_USE_SYSTEM_CA`), VCam (`BRIDGE_VCAM_AUTO_UPGRADE_ON_START`). Fehlt die Datei, wird sie beim ersten Start aus dem Paket geseedet; fehlende Schlüssel werden aus dem Paket nachgefüllt. Release-gemanagte Schlüssel (`BROADIFY_UPDATER_CHANNEL`, `RELAY_URL`, `BRIDGE_RELAY_JWKS_URL`, `PRODUCTION_STUDIO_CONTROL_WEBAPP_URL`) werden **immer** vom Paket überschrieben – die WebApp-URL ist seit der kanalabhängigen Paketierung (RC → Dev-Web-App, Live → `app.broadify.de`) kein Support-Override in `userData/.env` mehr, solange das Paket den Schlüssel setzt. Gepackte Builds lesen **keine** `.env` aus dem Arbeitsverzeichnis (nur Dev). Beim Start werden die **Namen** der gesetzten Schlüssel (nie Werte) in `app.log` protokolliert: `[Env] userData/.env keys: …`. |
| `.updaterId` | Installations-ID des Updaters. |

### B) Web-/UI-Status — technisch Nutzdaten, regeneriert sich aber

| Datei / Ordner | Inhalt |
|---|---|
| `Local Storage/`, `Session Storage/` | UI-Status & Auto-Connect-Einstellungen des Renderers. Wird bei erneuter Verbindung neu aufgebaut. |
| `Cookies`, `SharedStorage`, `Shared Dictionary/` | Web-Storage des Renderers. |

### C) Wegwerf-Daten — Chromium/Electron-intern, baut sich automatisch neu auf

`Cache/`, `Code Cache/`, `GPUCache/`, `DawnGraphiteCache/`, `DawnWebGPUCache/`,
`Network Persistent State`, `TransportSecurity`, `Trust Tokens`, `DIPS*`,
`Preferences`, `blob_storage/`, `Crashpad/`, `sentry/` (Crash-Reports),
`Singleton*` (Runtime-Locks), `logs/` + `app.log` / `bridge.log` / `bridge-process.log`.

Zusätzlich gilt innerhalb von `graphics-renderer-profile/`: `GPUCache/`, `Code Cache/`,
`DawnGraphiteCache/`, `DawnWebGPUCache/`, `ShaderCache/` und `GrShaderCache/` sind
volatile Renderer-Caches. Die Bridge darf diese nach einem Renderer-Absturz automatisch
löschen, nachdem der Renderer-Prozess vollständig beendet wurde.

→ Diese können bedenkenlos gelöscht werden; sie werden beim nächsten Start neu erzeugt.

---

## Praxis-Empfehlung

- **Normales Update/Reinstall:** Daten bleiben erhalten — nichts zu tun.
- **Vor einer cleanen Neuinstallation sichern:** `network-config.json`, `bridge-id.json`,
  `bridge-profile.json`, `security/relay-bridge-identity.json`, `graphics-output.json`,
  `engine/engine-connection.json`, `companion/companion-connection.json`,
  `streamdeck/mapping.json`, `studio-adapters/canon-xc-devices.json`, `graphics-assets/`,
  `meeting-media/` und `meeting-backgrounds/`.
- **RC zum Testen:** RC und Produktion teilen sich **keine** Daten (eigener Ordner) —
  ideal, um produktive Konfiguration nicht zu beeinflussen.

---

## Troubleshooting: `Invalid bridge auth signature`

**Symptom:** Die Bridge verbindet sich zum Relay, fliegt aber sofort wieder raus:

```
[Relay] Relay bridge auth failed: Invalid bridge auth signature
[Relay] Disconnected from relay server (code: 1006)
```

**Ursache:** Bridge-Identität besteht aus **zwei gekoppelten Teilen**, die zusammengehören:

- `bridge-id.json` — die `bridgeId`. Daraus wird der `keyId` abgeleitet (`bridge-<id[0:8]>-1`).
- `security/relay-bridge-identity.json` — das ed25519-**Keypair** (Private Key).

Der Relay hat beim Pairing den **Public Key** zu diesem `keyId` gespeichert. Existiert die
`bridgeId` ohne ihr ursprüngliches Keypair, generiert die Bridge ein **neues** Keypair unter
demselben `keyId` → die Signatur passt nicht mehr zum serverseitig hinterlegten Public Key.
Häufigste Auslöser: nur das Keypair gelöscht, oder eine Migration, die die ID ohne den Key
kopiert (genau dieser Bug wurde in `app-bootstrap.ts` behoben — ID + Key migrieren jetzt nur
noch atomar).

**Fix A — Auth ohne Re-Pairing wiederherstellen (wenn das alte Keypair noch existiert):**
Das alte Keypair zurück ins aktive Profil kopieren, App neu starten (Befehl für macOS; unter
Windows dieselbe Datei unter `%APPDATA%\<profil>\security\` kopieren):

```bash
AS="$HOME/Library/Application Support"
cp "$AS/<quell-profil>/security/relay-bridge-identity.json" \
   "$AS/Broadify Bridge[ RC]/security/relay-bridge-identity.json"
```

**Fix B — Frische Identität + Re-Pairing (wenn kein altes Keypair vorhanden):**
Bridge beenden, dann `bridge-id.json` **und** `security/relay-bridge-identity.json` löschen
(und ggf. die alte Bridge in der Web-App entfernen), neu starten → neue ID + neues Keypair →
in der Web-App neu pairen.

> Merke: `bridge-id.json` und `security/relay-bridge-identity.json` **immer gemeinsam**
> sichern/wiederherstellen. Eines ohne das andere bricht die Relay-Auth.
