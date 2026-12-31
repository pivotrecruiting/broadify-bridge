# Graphics Realtime – Output Helper Contract

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Beschreibt, wie Output-Helper (DeckLink/Display) mit dem FrameBus arbeiten und wie Start/Stop gesteuert wird.

## SSOT Referenzen
- Output Adapter Interface: `apps/bridge/src/services/graphics/output-adapter.ts`
- DeckLink Adapter: `apps/bridge/src/services/graphics/output-adapters/decklink-video-output-adapter.ts`
- Display Adapter: `apps/bridge/src/services/graphics/output-adapters/display-output-adapter.ts`
- Output Config Schema: `apps/bridge/src/services/graphics/graphics-schemas.ts`

## Prozess-Start
Output-Helper werden als Child-Process gestartet und erhalten diese Env-Parameter:
- `BRIDGE_FRAMEBUS_NAME`
- `BRIDGE_FRAMEBUS_SIZE`
- `BRIDGE_FRAME_WIDTH`
- `BRIDGE_FRAME_HEIGHT`
- `BRIDGE_FRAME_FPS`
- `BRIDGE_FRAME_PIXEL_FORMAT`

## Laufzeit-Verhalten
- Helper liest `readLatest()` pro Tick.
- Tick-Frequenz = `fps` aus Output-Config.
- Wenn kein neues Frame: letztes Frame wiederholen.
- Playback ist Single-Path ueber FrameBus; die Bridge sendet keine RGBA-Frames
  ueber stdin. Die Bridge schreibt beim Stop des DeckLink-Helpers einen
  Shutdown-Header auf stdin; der Helper wertet ihn im FrameBus-Modus nicht aus,
  der Stop laeuft ueber Signal. Der Display-Helper startet mit
  `stdin: "ignore"`.

## Handshake
- Helper sendet `{"type":"ready"}` erst nach erfolgreicher FrameBus-Validierung.
- `ready` darf additiv `helperVersion` enthalten. Die Bridge speichert die
  Version, verlangt sie aber nicht.
- DeckLink sendet nach erfolgreichem `StartScheduledPlayback` additiv
  `{"type":"playback_started"}`. Ein fehlgeschlagener Start oder ein
  unerwarteter Scheduled-Playback-Stop fuehrt zu
  `{"type":"fatal","code":"...","message":"..."}` und Exit-Code 3.
- Die Bridge begrenzt den Ready-Handshake: DeckLink 12s, Display 8s. Bei
  Timeout beendet sie den Helper und meldet den Fehler mit stderr-Kontext.
- Helper duerfen `{"type":"playback_started"}` und
  `{"type":"fatal","code":"...","message":"..."}` senden. Aktuelle Helper,
  die nur `ready`/`metrics` senden, bleiben gueltig; unbekannte Events werden
  toleriert.

## Stop
- Display: Bridge sendet `SIGTERM`, nach 2s ohne Exit erneut `SIGTERM`, nach
  weiteren 2s `SIGKILL` (`stopStrategy` in `display-output-adapter.ts`).
- DeckLink: Bridge schreibt den Shutdown-Header und schliesst stdin, nach 4s
  ohne Exit `SIGTERM`, nach weiteren 2s `SIGKILL` (`stopStrategy` in
  `decklink-video-output-adapter.ts`).
- Helper schließt FrameBus und beendet Prozess.
- Ein Exit nach `ready`, der nicht durch `stop()` angefordert wurde, wird als
  Lifecycle-Event an den GraphicsManager gemeldet und triggert
  Output-Supervisor-Recovery.

## Output-spezifisch
### DeckLink
- Frames werden in der Helper-Schicht in das benötigte Pixel-Format gebracht.
- Bei Key/Fill werden zwei Outputs synchronisiert.
- Pixel-Format-Prioritäten bleiben unverändert (SSOT: `output-format-policy.ts`).
- Eingangsformat aus Renderer/FrameBus ist immer RGBA8.
- `--display-mode <id>` bevorzugt den exakten DeckLink SDK Display-Mode vor der
  Breite/Hoehe/FPS-Heuristik. Wenn die ID nicht nutzbar ist, sendet der Helper
  `warning.display_mode_id_not_found` und faellt auf die Heuristik zurueck.
- Der FrameBus-Reader oeffnet die Shared-Memory-Region nach 2s ohne
  `seq`-Fortschritt erneut. Bei fehlgeschlagenem Reopen bleibt das letzte
  geplante Frame aktiv; weitere Versuche laufen alle 5s. Voraussetzung ist der
  1s-Writer-Heartbeat des Renderers (`framebus-heartbeat.ts`), der bei
  statischem Bild das letzte Frame erneut publiziert; das Heartbeat-Intervall
  muss unter der 2s-Stale-Schwelle des Helpers bleiben.
- FrameBus-Metriken enthalten `tornFrames`; der Helper verwirft Slot-Kopien,
  deren `seq`-Recheck zeigt, dass der Slot waehrend des Kopierens ueberschrieben
  worden sein koennte.
- Key/Fill-Output ist ARGB8-only. BGRA ist nicht erlaubt; bei fehlender ARGB-Unterstützung muss die Konfiguration fehlschlagen.

### Display
- GPU Rendering, optional Skalierung auf Monitor-Größe.
- Display-Helper: C++/SDL2-Prozess unter `apps/bridge/native/display-helper/`, liest den FrameBus direkt. Es gibt keinen Electron-Display-Helper mehr. Pfad-Auflösung: `resolveDisplayHelperPath()` in `apps/bridge/src/modules/display/display-helper.ts`.

## Helper-Lifecycle: stdin-Fehler werden toleriert
- Die Bridge schreibt Shutdown-Header bzw. Kommandos über die stdin-Pipe des Helpers (`HelperProcessSession`, ATEM-USB-Adapter).
- Ein Helper, der seine Pipe bereits geschlossen hat, erzeugt auf dem stdin-Stream ein asynchrones `error`-Event (`EPIPE`, `ERR_STREAM_DESTROYED`, `ERR_STREAM_WRITE_AFTER_END`). Ohne Listener wäre das eine `uncaughtException` und damit ein Bridge-Neustart.
- Deshalb hängt `apps/bridge/src/services/shared/child-process-stdin.ts` direkt nach `spawn` einen idempotenten `error`-Handler an (`attachChildStdinErrorHandler`): die genannten Codes werden auf `debug` geloggt (Helper ist schon weg), alles andere auf `warn`. Schreibzugriffe laufen über `writeChildStdin`, das bei nicht beschreibbarem stdin `false` liefert statt zu werfen; der Stop-Pfad eskaliert dann wie gewohnt über SIGTERM/SIGKILL.

## Status
- DeckLink Helper kann FrameBus lesen.
- Display Helper kann FrameBus lesen.
- Env-Parameter sind auf Bridge-Seite gesetzt (Name/Size/Format/FPS).
