# Graphics Realtime – FrameBus (Shared Memory)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Shared-Memory-Transport ohne IPC-Serialisierung für Frames zwischen Renderer und Output-Helper. Der FrameBus ersetzt den früheren TCP-IPC-Transport. Er ist nicht Zero-Copy: der Writer kopiert das Frame in den Slot, der Leser kopiert es wieder heraus.

ADR-0003 (FrameBus v2 als YUV-Ring) ist akzeptiert, aber nicht umgesetzt. Der Bus ist Version 1 und RGBA-only.

## API Spec
Siehe: `docs/bridge/architecture/graphics-realtime-framebus-api.md`

## Design
- Shared Memory Segment pro Session.
- Ring-Buffer (latest-frame-wins); Studio nutzt standardmäßig 3 Slots, kann aber
  über `BRIDGE_FRAMEBUS_SLOT_COUNT` explizit überschrieben werden.
- Atomics für Writer-Seq.

## Lifecycle-Regel
FrameBus-Regionen werden im normalen Renderer-Lifecycle per Name
wiederverwendet. Das gilt besonders für Studio-Recovery: ein neu gestarteter
Renderer darf die Region nicht unlinken, weil laufende Output-Helper noch das
bestehende Mapping lesen. `forceRecreate` ist nur für bewusst neu angelegte
Meeting-Regionen oder als Self-Heal bei inkompatiblem Header bzw. inkompatibler
Größe erlaubt.

## FrameBus-Name: Präzedenz und Env-Besitz
FrameBus-Name und SlotCount werden pro Graphics-Manager mit dieser Präzedenz
aufgelöst: explizite Overrides, vorherige Manager-Config, Prozess-Env,
generierter Name bzw. Default. Die Prozess-Env ist nur Seed für den ersten
Resolve eines Managers ohne bestehenden Bus; ein Manager mit laufender Session
behält seinen eigenen Bus auch dann, wenn `BRIDGE_FRAMEBUS_NAME` gerade auf
einen Meeting-Bus zeigt.

Nur der Studio-Singleton besitzt die prozessweiten `BRIDGE_FRAMEBUS_*`-Variablen
und schreibt sie für Studio-Output-Helper. Meeting-Planes nutzen feste
FrameBus-Overrides (`bfy-meet-gfx-back` und `bfy-meet-gfx-front`) und schreiben
diese Namen nie in die Prozess-Env, auch nicht vorübergehend.

Die Bus-Identität einer Meeting-Plane reist mit dem Spawn ihres Renderers:
`buildFrameBusSpawnEnv` (`framebus-config.ts`) macht aus den Overrides die
Einträge `BRIDGE_FRAMEBUS_NAME`, `BRIDGE_FRAMEBUS_SLOT_COUNT` und
`BRIDGE_FRAMEBUS_PIXEL_FORMAT`, der `GraphicsManager` gibt sie seinem
`ElectronRendererClient` mit (`spawnEnv`), und der legt sie bei jedem Spawn
(Kaltstart und Recovery-Respawn) über die geerbte Env des Kindprozesses. Ein
Manager ohne Overrides (Studio) übergibt nichts; sein Renderer erbt die
Prozess-Env unverändert.

Vorher schrieb `meeting_graphics_configure_outputs` (und der Pre-Warm bei
`meeting_engine_start`) die Meeting-Werte für die Dauer der Renderer-Kaltstarts
in `process.env` und stellte danach einen Snapshot wieder her. In diesem
Fenster von mehreren Sekunden konnte ein erster Studio-Output-Apply
(`mode_activate` neben `meeting_engine_start`, verschiedene Relay-Lanes) einen
Meeting-Busnamen als eigenen übernehmen oder einen Output-Helper damit starten.
Der Pfad schreibt die Env jetzt nicht mehr. Zusammen mit der Präzedenz oben
verhindert das auch den 0.27.2-Vorfall, bei dem ein Studio-Reconfigure während
eines Meetings den Meeting-Front-Bus aus der Env übernommen und die
Meeting-Region neu angelegt hat.

## Header
Layout und Felder: `docs/bridge/architecture/graphics-realtime-framebus-c-header.md` (entspricht `apps/bridge/native/framebus/include/framebus.h`). Es gibt keinen Zeitstempel pro Slot, nur `last_write_ns` im Header.

## Writer-Algorithmus
1. Slot = seq % slotCount
2. Frame-Daten in den Slot kopieren
3. Header-Zeitstempel `last_write_ns` schreiben
4. seq atomar erhöhen

## Reader-Algorithmus
1. seq lesen
2. Slot bestimmen
3. Frame-Daten kopieren
4. DeckLink-Helper: seq erneut prüfen. Zeigt der Recheck, dass der Slot während der Kopie überschrieben worden sein könnte, wird die Kopie verworfen und als `tornFrames` gezählt
5. Wenn seq unverändert bleibt, letztes Frame erneut senden
6. DeckLink-Helper: nach 2 s ohne `seq`-Fortschritt öffnet der Reader die Region neu (Details: `graphics-realtime-output-helper-contract.md`)

## Security
- Der Studio-Busname ist pro Prozess zufällig (`broadify-framebus-<hex>`); die Meeting-Ebenen nutzen feste Namen (siehe oben).
- POSIX: `shm_open` mit Rechten `0600`. Das schützt vor anderen Benutzern, nicht vor anderen Prozessen desselben Benutzers.

## Entscheidung Pixel-Format
- FrameBus transportiert ausschließlich RGBA8.
- BGRA ist nicht erlaubt.
- Key/Fill-Outputs werden im Helper nach ARGB8 konvertiert.

## Plattformen
- macOS: POSIX `shm_open` + `mmap` mit `0600` Rechten.
- Windows: Named File Mapping (`CreateFileMapping`/`OpenFileMapping`).
- Linux: nicht unterstützt.
