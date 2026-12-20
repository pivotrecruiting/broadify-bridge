# Desktop Subsystem – Bridge Integration

## Zweck
Beschreibt wie die Desktop‑App die Bridge startet, überwacht und anspricht.

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant UI as Renderer UI
  participant Preload as preload.cts
  participant Main as Main Process
  participant BPM as BridgeProcessManager
  participant Bridge as Bridge HTTP

  UI->>Preload: bridgeStart(config)
  Preload->>Main: IPC invoke
  Main->>BPM: start(config)
  BPM-->>Main: success/actualPort
  Main->>Bridge: /status polling
  Bridge-->>Main: status
  Main-->>Preload: bridgeStatus event
  Preload-->>UI: callback(status)
```

## Komponenten
- `src/electron/services/bridge-process-manager.ts`
- `src/electron/services/bridge-health-check.ts`
- `src/electron/services/bridge-outputs.ts`
- `src/electron/services/bridge-profile.ts`
- `src/electron/services/bridge-pairing.ts`

## Hinweise
- Bridge-Start wird nur erlaubt, wenn Terms akzeptiert und Bridge-Name gesetzt sind.
- Der Main‑Process erzeugt einen Pairing‑Code pro Start und gibt ihn per Env‑Var an die Bridge weiter.
- Pairing-Informationen werden in `bridgeStatus` vom Main Process angereichert.
- Relay wird beim Bridge‑Start (GUI) aktiviert und beim Stop deaktiviert.
- Bei Health/Outputs Requests wird `0.0.0.0` intern auf `127.0.0.1` gemappt.
- Die Web-App oeffnet der Main Process erst, wenn das Polling `reachable` **und** `relayConnected` meldet (Fallback nach 15 s), nie direkt aus dem `bridgeStart`-Ergebnis; Details in `main-process.md` („Web-App-Oeffnung").

## Der Bridge-Dienst laeuft, solange die App laeuft (`bridge-service-controller.ts`, ADR-0014)
Die Bridge besitzt ihre Verbindungen und stellt sie beim eigenen Start wieder her. Dafuer muss der Dienst laufen, ohne
dass jemand klickt:

- **Start durch den Anwender** („Start"): wie bisher ueber `bridgeStart`. Bei Erfolg merkt sich die App Host, Port und
  Netzwerk-Auswahl in `<userData>/bridge-start-config.json` (mit dem Port, den der Dienst wirklich bekam).
- **Start beim App-Start:** Sind alle IPC-Handler registriert, startet die App den Dienst selbst mit der gemerkten
  Konfiguration. Vor dem ersten Start durch den Anwender, ohne akzeptierte Bedingungen oder ohne Bridge-Namen passiert
  nichts. Die Netzwerk-Auswahl wird bei jedem Start neu zur IP aufgeloest.
- **Neustart nach Absturz:** Endet der Prozess, ohne dass `stop()` es verlangt hat, startet die App ihn neu: nach 1 s,
  dann verdoppelt bis 30 s, ohne Ende (`bridge-restart-policy.ts`). Lief der Dienst mindestens 60 s, beginnt die
  Wartezeit wieder bei 1 s. Schlaegt der Start beim App-Start fehl, gilt dasselbe.
- **Stop durch den Anwender** („Stop Server") beendet den Wunsch: kein Neustart bis zum naechsten Start. Der naechste
  App-Start startet den Dienst wieder.
- **App-Shutdown und Update-Installation** beenden den Wunsch vor dem Aufraeumen (`beginShutdown`).
- `BridgeProcessManager.setExitListener` meldet jedes Prozessende mit `expected` (`true` fuer `stop()`, auch das Stop
  innerhalb von `start()`). Ein Ende waehrend eines laufenden Starts ist dessen eigener Fehlschlag.
- Die Web-App wird nur geoeffnet, wenn der Anwender gestartet hat oder die App von ihm gestartet wurde; nicht bei einem
  Neustart nach Absturz und nicht bei einem Start mit der Anmeldung.

### Start mit der Anmeldung
Schalter „Start Broadify Bridge when I log in" im Fenster, standardmaessig aus. Der Main Process setzt
`app.setLoginItemSettings({ openAtLogin, args: ["--hidden"] })` und zeigt, was das System meldet. Nur in der
installierten App verfuegbar (ein Entwicklungslauf wuerde das nackte Electron-Binary eintragen); dort ist der Schalter
ausgeblendet. Wurde die App mit der Anmeldung gestartet (`--hidden` oder `wasOpenedAtLogin`), bleibt sie im
Hintergrund (macOS: `app.hide()`, sonst minimiert) und oeffnet keinen Browser.

## Same-Bridge Port Guard (`bridge-process-manager.ts`)
Ist der Wunsch-Port beim Start belegt, fragt der Main Process zuerst `checkBridgeHealth({ host, port })` ab und klassifiziert den Belegenden mit `classifyBusyPortOccupant` (`bridge-process-contract.ts`):

| Belegender | Erkennung | Verhalten |
|---|---|---|
| `same_bridge` | `/status` antwortet JSON **und** `/relay/status.bridgeId` entspricht der eigenen `bridgeId` (`--bridge-id`) | Pollen bis der Port frei ist (`SAME_BRIDGE_PORT_POLL_MS` = 500 ms, max. `SAME_BRIDGE_PORT_RELEASE_TIMEOUT_MS` = 10 s), dann Start auf **demselben** Port. Nie Port+1. Nach Ablauf: Fehler „A Broadify Bridge with this identity is still running on port N; it did not shut down within 10 s". |
| `foreign` | fremde `bridgeId`, keine `bridgeId`, keine JSON-Antwort oder nicht erreichbar | Bisheriger `findAvailablePort(port, port+10)`-Fallback. |

Hintergrund: Die Vorgaenger-Bridge derselben Identitaet (z. B. nach App-Crash, Orphan-Watchdog in `apps/bridge/src/index.ts`) schliesst ihren HTTP-Server als **letzten** Shutdown-Schritt und haelt den Port bis zu ~30 s. Ein Start auf Port+1 in dieser Zeit registrierte eine zweite Bridge mit derselben Identitaet am Relay („zwei Bridges" in der Webapp).

## Fehlerbilder
- Port belegt durch Vorgaenger derselben Bridge → warten (max. 10 s) auf denselben Port, sonst Fehler (nie Port+1)
- Port belegt durch Fremden → autoFallback auf Port+1..+10 oder Fehler
- Bridge nicht erreichbar → Status `reachable=false`
- Terms/Name fehlen → Start wird vor Spawn abgelehnt
- Bridge‑Name fehlt → Start wird abgelehnt

## Relevante Dateien
- `src/electron/main.ts`
- `src/electron/services/bridge-process-manager.ts`
- `src/electron/services/bridge-health-check.ts`
