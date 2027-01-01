# Meeting Status Contract

Stand: 2026-12-31 (gegen Code geprueft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

`meeting_status` ist der Live-Vertrag fuer den Meeting-Zustand. Die Bridge ist
dabei die Single Source of Truth: alle WebApp-Clients spiegeln denselben
Snapshot, statt eigene Meeting-/Recording-/Program-State-Mutationen zu raten.

Der Vertrag ist fuer Multi-Client-Sync gebaut. Ein Client darf nach jedem
`meeting_status` seine lokale View ersetzen; nach Relay-Reconnect kommt derselbe
autoritative Zustand als `meeting_status_snapshot`.

## Event-Envelope

Live-Updates laufen als `bridge_event`:

```jsonc
{
  "type": "bridge_event",
  "bridgeId": "<bridge-id>",
  "event": "meeting_status",
  "data": {
    "reason": "program_update", // string, required, seit Bestand
    "at": 1712345678123, // number, required, Unix ms, seit Bestand
    "status": {} // MeetingStatusT, required, siehe unten
  },
  "timestamp": 1712345678124
}
```

Resync nach `bridge_auth_ok` nutzt dieselbe Relay-Huelle, aber ein Snapshot-Event:

```jsonc
{
  "type": "bridge_event",
  "bridgeId": "<bridge-id>",
  "event": "meeting_status_snapshot",
  "data": {
    "reason": "bridge_auth_ok", // string, required, seit Bestand
    "snapshot": {}, // Result von meeting_get_state, required
    "at": 1712345678123 // number, required, Unix ms
  },
  "timestamp": 1712345678124
}
```

## Status-Form

Neue Felder in dieser Stage-2-Version sind fuer aeltere Clients optional:
`content_source`, top-level `camera_permission_status`, `engine.screen_capture`,
Geometrie/IDs in `engine.program`, `engine.program.media_layer.source`, sowie
`background_asset_id`, `background_template_id` und `background_image_set` in
`keyer.settings`. Neu hinzugefuegte Keys sind `snake_case`. Die bestehenden
Compatibility-Ausnahmen bleiben camelCase: `virtualCamera` und `engineError`.
Das Manager-Objekt traegt zusaetzlich seine historischen camelCase-Keys weiter.

Seit Dez 2026 traegt jeder Snapshot `engine_stale` (boolean, additiv). `true`
heisst: der Stand der Engine ist gerade unbekannt, nicht "keine Engine". Siehe
[Stand unbekannt](#stand-unbekannt-engine_stale).

### Laufender Helper

```jsonc
{
  "platform": "darwin", // string, optional, seit Bestand
  "engine_stale": false, // boolean, optional fuer aeltere Clients, seit Dez 2026; true: Helper fuer diesen Snapshot nicht lesbar, siehe "Stand unbekannt"
  "manager": { // object, required, seit Bestand
    "state": "running", // string, required, seit Bestand
    "platform": "darwin", // string, required, seit Bestand
    "port": 52001, // number|null, required, seit Bestand
    "pid": 12345, // number|null, required, seit Bestand
    "framebusName": "broadify-meeting-framebus", // string, required, camelCase, seit Bestand
    "previewPath": "/preview.mjpg", // string, required, camelCase, seit Bestand
    "virtualCamera": {}, // object, required, camelCase, seit Bestand
    "helper": { // object, required, seit Bestand
      "path": "...", // string, required, seit Bestand
      "appPath": "...", // string|null, required, camelCase, seit Bestand
      "bundleId": "com.broadify.meeting-helper", // string|null, required, camelCase, seit Bestand
      "teamId": "ABCDE12345", // string|null, required, camelCase, seit Bestand
      "codeSignatureStatus": "valid", // string, required, camelCase, seit Bestand
      "cameraEntitlementStatus": "present", // string, required, camelCase, seit Bestand
      "microphoneEntitlementStatus": "present", // string, required, camelCase, seit Bestand
      "tccIdentity": "com.broadify.meeting-helper" // string|null, required, camelCase, seit Bestand
    },
    "lastError": null, // string|null, required, camelCase, seit Bestand
    "program_format": { "width": 1920, "height": 1080, "fps": 30 } // object|null, optional fuer aeltere Clients, seit Hochformat (ADR-0007)
  },
  "engine": { // object|null, required, seit Bestand
    "bridge_running": true, // boolean, required, seit Bestand
    "camera_running": true, // boolean, required, seit Bestand
    "camera_stalled": false, // boolean, required, seit Bestand
    "camera_format": { "width": 1920, "height": 1080, "fps": 30, "requested_fps": 60, "match": "half_rate" }, // object|null, optional fuer aeltere Clients, seit 50/60 fps (ADR-0010)
    "preview_running": true, // boolean, required, seit Bestand
    "active_camera_index": 0, // number|null, required, seit Bestand
    "pip_camera_index": null, // number|null, required, seit Bestand
    "pip_camera_stalled": false, // boolean, optional fuer aeltere Clients, seit ADR-0012 (macOS-PiP-Watchdog)
    "pip_camera_stable_key": null, // string|null, optional fuer aeltere Clients, seit Dez 2026 (Kameras nach Geraet); Geraet der PiP-Kamera
    "active_camera_stable_key": "0x1420000046d0825", // string|null, optional fuer aeltere Clients, seit ADR-0012
    "cameras_open": [ { "camera_index": 0, "stable_key": "…", "frames": 1842, "last_frame_age_ms": 31, "pending": false } ], // array, optional fuer aeltere Clients, seit ADR-0012 ([] unter Windows); frames und last_frame_age_ms volatil
    "camera_opens": [ { "job": 3, "method": "camera.start", "state": "running", "age_ms": 412, "run_ms": 398, "stable_key": "…", "camera_index": 1 } ], // array, optional fuer aeltere Clients, seit Dez 2026 (Kamera-Oeffnen blockiert nichts); [] ohne Auftrag und unter Windows; age_ms und run_ms volatil
    "continuity": { "camera_sessions": { "0x1420000046d0825": { "session_token": "9f2c41ab-3", "opens": 2, "closes": 1 } }, "program_camera": { "current_ms": 31, "max_ms": 1820, "max_10s_ms": 40, "stale_total_ms": 1570 }, "vcam_raw_connects": 1, "ticks_without_camera_layer": 0 }, // object, optional fuer aeltere Clients, seit Dez 2026, volatil; siehe Kontinuitaets-Zaehler
    "auto_director_enabled": false, // boolean, required, seit Bestand
    "keyer_enabled": true, // boolean, required, seit Bestand
    "pipeline_mode": "live", // string, required, seit Bestand
    "keyer_provider": "vision_sequence", // string|null, required, seit Bestand
    "gpu_adapter": "Apple M2", // string|null, required, seit Bestand
    "dml_queue": null, // string|null, required, seit Bestand
    "dml_path": null, // string|null, required, seit Bestand
    "compositor_adapter": "Apple M2", // string|null, required, seit Bestand
    "preview_clients": 1, // number, required, seit Bestand
    "vcam_clients": 1, // number, required, seit Bestand
    "framebus_running": true, // boolean, required, seit Bestand; false nach fehlgeschlagenem Anlegen des Segments (framebus_open_failed)
    "program_dirty": false, // boolean, required, volatil, seit Bestand
    "graphics_dirty": false, // boolean, required, volatil, seit Bestand
    "program_revision": 42, // number, optional fuer aeltere Clients, seit Bestand
    "program": { // object, optional fuer aeltere Clients, Summary seit Stage 2
      "media_layer": {
        "enabled": true, // boolean, required in Summary, seit Stage 2
        "mode": "pip", // string, required in Summary, seit Stage 2
        "page": 1, // number, required in Summary, seit Stage 2
        "page_count": 12, // number, required in Summary, seit Stage 2
        "asset_id": "asset-1", // string|null, required in Summary, seit Stage 2
        "source": "screen", // "page"|"screen"|string, optional fuer aeltere Clients, seit Screen Sharing
        "template_id": "template-1", // string|null, required in Summary, seit Stage 2
        "render_status": "ready", // string|null, required in Summary, seit Stage 2
        "x": 0.1, // number, required in Summary, seit Stage 2
        "y": 0.1, // number, required in Summary, seit Stage 2
        "width": 0.8, // number, required in Summary, seit Stage 2
        "height": 0.8, // number, required in Summary, seit Stage 2
        "rotation": 0, // number, required in Summary, seit Stage 2
        "rotation_x": 0, // number, required in Summary, seit Stage 2
        "rotation_y": 0 // number, required in Summary, seit Stage 2
      },
      "camera_render": {
        "enabled": true, // boolean, required in Summary, seit Stage 2
        "mirror": false // boolean, required in Summary, seit Stage 2
      },
      "speaker_layout": {
        "enabled": true, // boolean, required in Summary, seit Stage 2
        "layout": "right", // "left"|"center"|"right", required in Summary, seit Stage 2
        "scale": 1 // number, required in Summary, seit Stage 2
      },
      "cornerbug": {
        "enabled": true, // boolean, required in Summary, seit Stage 2
        "has_image": true, // boolean, required in Summary, seit Stage 2
        "x": 0.84, // number, required in Summary, seit Stage 2
        "y": 0.08, // number, required in Summary, seit Stage 2
        "size": 0.12, // number, required in Summary, seit Stage 2
        "logo_asset_id": "logo-1" // string|null, required in Summary, seit Stage 2
      },
      "graphics": {
        "enabled": true, // boolean, required in Summary, seit Stage 2
        "graphic_id": "lower-third-1", // string|null, required in Summary, seit Stage 2
        "template": "LowerThird", // string|null, required in Summary, seit Stage 2
        "source": "builder", // string|null, required in Summary, seit Stage 2
        "handoff_target": "meeting_compositor" // string|null, required in Summary, seit Stage 2
      }
    },
    "rendered_frames": 1000, // number, required, volatil, seit Bestand
    "reused_frames": 10, // number, required, volatil, seit Bestand
    "published_preview_frames": 250, // number, required, volatil, seit Bestand
    "written_framebus_frames": 1000, // number, required, volatil, seit Bestand
    "camera_permission_status": "authorized", // string, optional fuer aeltere Clients, seit Stage 2
    "screen_capture": { // object, optional fuer aeltere Clients, seit Screen Sharing
      "running": true, // boolean, required wenn vorhanden
      "picker_pending": false, // boolean, required wenn vorhanden
      "source_id": "display:1", // string|null, required wenn vorhanden
      "kind": "display", // string|null, required wenn vorhanden
      "title": "Built-in Display", // string|null, required wenn vorhanden
      "app_name": null, // string|null, required wenn vorhanden
      "width": 1920, // number|null, required wenn vorhanden
      "height": 1080, // number|null, required wenn vorhanden
      "captured_frames": 123, // number, required wenn vorhanden, volatil
      "last_error": null, // string|null, required wenn vorhanden
      "last_error_at": null, // number|null, required wenn vorhanden
      "capabilities": {
        "supported": true, // boolean, required wenn vorhanden
        "system_picker": true, // boolean, required wenn vorhanden
        "enumeration": true, // boolean, required wenn vorhanden
        "permission_status": "authorized", // string, required wenn vorhanden
        "unsupported_reason": null // string|null, required wenn vorhanden
      }
    },
    "camera_last_error": null, // string|null, required, seit Bestand
    "camera_last_error_at": null, // number|null, required, seit Bestand
    "microphone_permission_status": "not_determined", // string, optional fuer aeltere Clients, seit ADR-0012
    "helper_events": { "seq": 12, "events": [] }, // object, optional, seit ADR-0012; nur intern (Bridge-Poll), volatil
    "last_error": null // string|null, required, seit Bestand
  },
  "framebus": { // object, optional, seit Bestand
    "enabled": true, // boolean, required wenn vorhanden, seit Bestand
    "running": true, // boolean, required wenn vorhanden, seit Bestand
    "name": "broadify-meeting-framebus", // string, required wenn vorhanden, seit Bestand
    "last_error": null // null, required wenn vorhanden, seit Bestand
  },
  "keyer": { // object|null, optional, seit Bestand
    "settings": {
      "enabled": true, // boolean, optional, seit Bestand
      "model": "vision_person_segmentation", // "modnet"|"vision_person_segmentation", required aus keyer.get, seit Bestand
      "background_type": "mode", // immer "mode", required aus keyer.get, seit Bestand
      "background_mode": "transparent", // "transparent"|"gradient"|"solid_light"|"checkerboard", required aus keyer.get, seit Bestand
      "background_asset_id": "asset-bg-1", // string|null, optional fuer aeltere Clients, seit Stage 2
      "background_template_id": "template-bg-1", // string|null, optional fuer aeltere Clients, seit Stage 2
      "background_image_set": true, // boolean, optional fuer aeltere Clients, seit Stage 2
      "quality_mode": "balanced", // "fast"|"balanced"|"accurate", required aus keyer.get, seit Bestand
      "performance_mode": "high_quality", // "high_quality"|"quality"|"balanced"|"performance", required aus keyer.get, seit Bestand
      "mask_erode_px": 0, // number, required aus keyer.get, seit Bestand
      "mask_dilate_px": 0, // number, required aus keyer.get, seit Bestand
      "mask_feather_px": 0, // number, required aus keyer.get, seit Bestand
      "dynamic_dilation": false, // boolean, required aus keyer.get, seit Bestand
      "temporal_blend_enabled": true, // boolean, required aus keyer.get, seit Bestand
      "edge_stabilization_enabled": true, // boolean, required aus keyer.get, seit Bestand
      "edge_stabilization_strength": 0.5, // number, required aus keyer.get, seit Bestand
      "fresh_mask_age_ms": 250, // number, required aus keyer.get, seit Bestand
      "max_mask_age_ms": 1000 // number, required aus keyer.get, seit Bestand
    },
    "status": {
      "active_keyer": "vision_person_segmentation", // "modnet"|"vision_person_segmentation"|"passthrough", required, seit Bestand
      "fallback_active": false, // boolean, required, seit Bestand; seit B-11 auch true bei macOS CoreML->Vision-Downgrade (s. u.)
      "keyer_degraded": false, // boolean, required, seit Bestand; folgt fallback_active (ausser fallback_reason "keyer_disabled")
      "keyer_ready": true, // boolean, required, seit Bestand; false nur bei fallback_reason "loading"/"not_loaded"
      "fallback_reason": null, // string|null, required, seit Bestand; bei CoreML->Vision-Downgrade der CoreML-Grund (s. u.)
      "degradation_stage": "fresh", // string, required, seit Bestand
      "empty_valid": false, // boolean, required, seit Bestand
      "no_subject": false, // boolean, required, seit Bestand
      "compositor": "metal", // string, required, seit Bestand
      "gpu_adapter": "Apple M2", // string|null, required, seit Bestand
      "compositor_adapter": "Apple M2", // string|null, required, seit Bestand
      "stale_mask_active": false, // boolean, required, seit Bestand
      "model": "vision_person_segmentation", // "modnet"|"vision_person_segmentation", required, seit Bestand
      "backend": "vision_person_segmentation", // string, required, seit Bestand
      "quality_mode": "balanced", // "fast"|"balanced"|"accurate", required, seit Bestand
      "performance_mode": "high_quality", // "high_quality"|"quality"|"balanced"|"performance", required, seit Bestand
      "active_performance_mode": null, // string|null, required, auf macOS null, seit Bestand
      "provider": "vision_sequence", // string|null, required, seit Bestand
      "inference_ms": 8.2, // number|null, required, volatil, seit Bestand
      "model_hash_ok": true, // boolean|null, required; null = dieses Backend prueft keinen Hash (CoreML/Vision auf macOS), seit B-11 (vorher immer false auf macOS)
      "model_path": "...", // string|null, required, seit Bestand
      "pipeline_mode": "live", // string, required, seit Bestand
      "keyer_pipeline_mode": null, // string|null, required, auf macOS null, seit Bestand
      "preview_clients": 1, // number, required, seit Bestand
      "vcam_clients": 1, // number, required, seit Bestand
      "vcam_transport_status": "shm", // string, required, seit Bestand
      "program_dirty": false, // boolean, required, volatil, seit Bestand
      "graphics_dirty": false, // boolean, required, volatil, seit Bestand
      "rendered_frames": 1000, // number, required, volatil, seit Bestand
      "reused_frames": 10, // number, required, volatil, seit Bestand
      "published_preview_frames": 250, // number, required, volatil, seit Bestand
      "written_framebus_frames": 1000, // number, required, volatil, seit Bestand
      "metrics": {} // object, required, volatil; faellt aus stabiler Projektion
    }
  },
  "recording": { // object|null, required, seit Bestand
    "active": true, // boolean, required, seit Bestand
    "file_path": "/Users/.../meeting.mp4.part", // string, required, lokal, seit Bestand
    "codec": "h264", // string|null, additiv seit Nov 2026 (ADR-0010); MeetingRecordingCodecT der laufenden bzw. letzten Aufnahme, null vor dem ersten Start
    "container": "mp4", // string|null, additiv seit Nov 2026 (ADR-0010); "mp4" | "mov", folgt aus codec
    "elapsed_seconds": 21, // number, required, volatil, seit Bestand
    "video_frames": 630, // number, required, volatil, seit Bestand
    "audio_samples_written": 2100, // number|null, additiv seit Okt 2026 (B-9), volatil; nur der Windows-Helper zaehlt. macOS und Stub melden immer null, auch waehrend Ton aufgenommen wird: null heisst "nicht gezaehlt", nicht "kein Ton"
    "audio_samples_dropped": 3, // number|null, additiv seit Okt 2026 (B-9), volatil; Samples vor Session-Start verworfen (siehe meeting-recording.md); wie audio_samples_written nur unter Windows eine Zahl, macOS/Stub immer null
    "disk_space_low": null, // object|null, additiv seit Nov 2026; { required_bytes, free_bytes } nach einem mit recording_disk_space_low abgelehnten Start
    "last_error": "" // string, required, seit Bestand; Fehler der laufenden bzw. letzten Aufnahme oder des letzten gescheiterten Starts, "" nach einer sauber abgeschlossenen Aufnahme. "finalize_timeout" wenn stop() den Finalize-Schritt nach kRecorderFinalizeTimeoutMs abbricht (.part bleibt). Ein mit already_recording abgelehnter Start aendert das Feld nicht
  },
  "virtualCamera": { // object, optional, camelCase, seit Bestand
    "active": true, // boolean, required wenn Windows-helper Status, seit Bestand
    "supported": true, // boolean, required wenn Windows-helper Status, seit Bestand
    "transport": "shm", // string, required wenn Windows-helper Status, seit Bestand
    "last_error": null // string|null, required wenn Windows-helper Status, seit Bestand
  },
  "call": { // object, required, seit Bestand
    "active": true, // boolean, required, seit Bestand
    "call_id": "call-1" // string|null, required, seit Bestand
  },
  "content_source": { // object, required in Stage 2, optional fuer aeltere Clients
    "video": { // object|null, required in content_source
      "mode": "pip", // "pip"|"fullscreen", required, seit Stage 2
      "x": 0.6, // number, required, seit Stage 2
      "y": 0.6, // number, required, seit Stage 2
      "width": 0.35, // number, required, seit Stage 2
      "height": 0.35, // number, required, seit Stage 2
      "rotation": 0, // number, required, seit Stage 2
      "rotation_x": 0, // number, required, seit Stage 2
      "rotation_y": 0, // number, required, seit Stage 2
      "asset_id": "asset-video-1", // string, required, seit Stage 2
      "muted": false, // boolean, required, default false, seit Stage 2
      "loop": true, // boolean, required, default true, seit Stage 2
      "updated_at": 1712345678000 // number, required, volatil, Unix ms, seit Stage 2
    },
    "browser": {
      "mode": "pip", // "pip"|"fullscreen", required, seit Stage 2
      "x": 0.6, // number, required, seit Stage 2
      "y": 0.6, // number, required, seit Stage 2
      "width": 0.35, // number, required, seit Stage 2
      "height": 0.35, // number, required, seit Stage 2
      "rotation": 0, // number, required, seit Stage 2
      "rotation_x": 0, // number, required, seit Stage 2
      "rotation_y": 0, // number, required, seit Stage 2
      "url": "https://example.invalid/source", // string, required, wird publiziert, nie geloggt, seit Stage 2
      "updated_at": 1712345678000 // number, required, volatil, Unix ms, seit Stage 2
    }
  },
  "camera_permission_status": "authorized", // string|null, required in Stage 2, optional fuer aeltere Clients
  "program_format": { // object|null, optional fuer aeltere Clients, seit Hochformat (ADR-0007)
    "width": 1080, // number, required wenn vorhanden
    "height": 1920, // number, required wenn vorhanden
    "fps": 30 // number, required wenn vorhanden
  },
  "continuity": { "helper_process": { "starts": 1, "exits": { "stopped": 0, "crashed": 0, "control_channel_lost": 0, "start_failed": 0 } } } // object, optional fuer aeltere Clients, seit Dez 2026, volatil; siehe Kontinuitaets-Zaehler
}
```

#### `program_format` und Hochformat (ADR-0007)

- `program_format` ist die Geometrie der **laufenden** Engine: die Optionen des
  `meeting_engine_start`, der den aktuellen Helper-Prozess erzeugt hat, mit den
  Defaults `1920x1080@30` aufgefuellt. `null`, solange die Engine nicht laeuft.
  Derselbe Wert steht in `manager.program_format`, damit auch das Ergebnis von
  `meeting_engine_start` (Manager-Status) ihn traegt.
- `height > width` ist ein Hochformat-Programm. Ob die Bridge das kann, sagt
  `get_status.capabilities.meeting.program_portrait` (macOS `true`, Windows
  vorerst `false`; fehlt auf aelteren Bridges).
- `meeting_engine_start` mit Hochformat ohne diese Capability:
  `errorCode: "meeting_program_portrait_unsupported"`.
- `meeting_engine_start` ausserhalb von
  `get_status.capabilities.meeting.program_formats` (zu grosse Leinwand oder
  eine Bildrate, die nicht in `fps` steht):
  `errorCode: "meeting_program_format_unsupported"`, ohne `data`. Die Pruefung
  kommt nach der Hochformat-Pruefung und gilt auch bei laufender Engine - ein
  Neustart wuerde das Format nicht moeglich machen. Siehe
  [Programmformate und Aufnahme-Faehigkeiten](#programmformate-und-aufnahme-faehigkeiten-adr-0010).
- `meeting_engine_start` bei laufender Engine: gleiche Breite, Hoehe **und
  Bildrate** bleibt idempotent (Erfolg, Manager-Status); weicht eines der drei
  ab, kommt `errorCode: "meeting_engine_restart_required"` mit dem
  Manager-Status in `data`. Die Bridge startet nie selbst neu; die Web-App
  sendet `meeting_engine_stop` und danach `meeting_engine_start`. Laeuft eine
  Aufnahme, nennt `error` das - der Stop wuerde sie beenden. Die Bildrate
  gehoert seit ADR-0010 zum Vergleich; davor war ein Start mit anderer
  Bildrate erfolgreich und liess die alte Bildrate stehen.
- `meeting_engine_start` waehrend ein Start mit anderem Format (Breite, Hoehe
  oder Bildrate) noch laeuft (zweiter Client, Crash-Restart): die Antwort
  wartet auf diesen Start. Laeuft die Engine danach, kommt
  `meeting_engine_restart_required` mit deren Manager-Status; scheitert er,
  kommt sein Fehler ohne `errorCode`.
- Eine Ablehnung (`meeting_program_portrait_unsupported`,
  `meeting_program_format_unsupported`, `meeting_engine_restart_required`)
  aendert nichts: Engine, Aufnahme, Grafik-FrameBus, Renderer und
  Grafik-Ebenen bleiben, wie sie sind.
- `meeting_graphics_configure_outputs` folgt der laufenden Engine (ADR-0010,
  Nachtrag 2026-11-26): Laeuft sie, nehmen beide Grafik-Ebenen immer Breite,
  Hoehe und Bildrate von `program_format`, egal was die Anfrage sagt (ein
  Client mit altem Format kann die Ebenen nicht mehr umstellen, auch nicht in
  gleicher Ausrichtung, z. B. 1080p an einem 4K-Programm). Ohne laufende
  Engine gilt die Anfrage. `data.width` / `data.height` / `data.fps` nennen
  das tatsaechlich konfigurierte Format. Der Vorwaerm-Lauf beim Engine-Start
  nutzt dasselbe Format.
- `get_status.capabilities.meeting.graphics_format_guard` (`true` auf allen
  Plattformen, fehlt auf aelteren Bridges): `graphics_send` mit
  `rejectFormatMismatch: true` lehnt eine Meeting-Ebene, deren
  `manifest.render` in Breite oder Hoehe vom laufenden `program_format`
  abweicht, mit `errorCode` `graphics_program_format_mismatch` und `data`
  `{ expected, got, plane }` ab (`GraphicsProgramFormatMismatchDataT`). Nur
  Bildrate verschieden: keine Ablehnung. Details: `graphics-commands.md`.
- `content_source.*`-Bruchteile beziehen sich im Hochformat auf die
  Hochformat-Buehne (Groesse der Grafik-Ebenen), im Querformat wie bisher auf
  `1920x1080`.
- `get_status.capabilities.meeting.layer_canvas` (`true` auf allen Plattformen,
  fehlt auf aelteren Bridges): `graphics_send` wertet `canvas { width, height }`
  aus, die Groesse der Ebenen-Box vor der Layout-Transformation. Ohne `canvas`
  bleibt die Box `1920x1080`. Details: `graphics-commands.md`, ADR-0007.

#### `engine.camera_format` (ADR-0010)

Was die Programmkamera liefert, unveraendert aus dem Helper (`state.get`)
durchgereicht:

```jsonc
{
  "width": 1920, // number, aktive Breite des Geraets
  "height": 1080, // number, aktive Hoehe des Geraets
  "fps": 30.00003, // number, aktive Bildrate des Geraets (Geraete melden 30 als 30.00003)
  "requested_fps": 60, // number, angeforderte Rate = Bildrate des Programms
  "match": "half_rate" // "exact" | "tolerant" | "half_rate" | "nearest" | "none"
}
```

- `null`, solange keine Kamera laeuft, und auf Plattformen, deren
  Kamera-Backend das Format nicht meldet (heute Windows). Fehlt auf aelteren
  Bridges.
- Die Werte sind zurueckgelesen, nachdem die Kamera laeuft, nicht die
  Anforderung. `match` sagt, wie das Format gewaehlt wurde: `exact` /
  `tolerant` = angeforderte Rate, `half_rate` = halbe Rate in der
  angeforderten Groesse (nur ueber 30 fps: 60 -> 30, 50 -> 25), `nearest` =
  naechstliegende Rate (ueber 30 fps zuerst in der angeforderten Groesse:
  1080p30 statt 720p60 im 50-fps-Programm), `none` = das Geraet hat die Auswahl nicht uebernommen
  und laeuft mit dem Format der Session-Voreinstellung.
- Liefert die Kamera weniger als das Programm
  (`Math.round(camera_format.fps) < program_format.fps`), laeuft das Programm
  trotzdem mit der eingestellten Rate; jedes Kamerabild wird wiederholt, bei
  `half_rate` genau zweimal. Aufnahme, Grafik und Bildschirminhalte haben die
  volle Rate. Das ist kein Fehler und keine Ablehnung; die Web-App zeigt
  einen Hinweis.
- Bei einem 4K-Programm (3840x2160) fordert die Kamera 3840x2160 an. Hat sie
  keinen 4K-Modus, waehlt die Auswahl die naechstkleinere Groesse
  (`camera_format` z. B. `1920x1080`); das Programm bleibt 4K, nichts wird
  abgelehnt.

Seit dem Nachtrag 2026-11-26 zu ADR-0010 (Hochformat aus 4K, Kameradrehung)
sagt `camera_format` ausserdem, wie das Programm das Bild zeichnet
(`MeetingCameraFormatT` in `packages/protocol`); aeltere Bridges liefern nur
die fuenf Felder oben:

```jsonc
{
  "width": 1920, "height": 1080, "fps": 50.0, "requested_fps": 50, "match": "tolerant", // wie oben (Geraetewerte, ungedreht)
  "requested_width": 1920, // number, angeforderte Groesse nach Plan, z. B. 3840 fuer 9:16 aus einer 4K-Kamera
  "requested_height": 1080, // number
  "rotation": 0, // 0|90|180|270, angewandte Drehung (meeting_camera_rotation_set)
  "fit": "cover", // "cover" | "contain" (gedrehte Kamera im Querformat, Saeulen) | "height_fit" (Keying)
  "scale_factor": 1.778, // number, Programm-Pixel je Kamera-Pixel des gezeichneten (gedrehten) Bilds, ohne Sprecher-Layout, 3 Stellen
  "upscaled": true, // boolean, scale_factor > 1.05
  "upscale_reason": "camera_size" // "camera_size" | "host" | "camera_fps" | "program_fps" | "keyer" | "device" | null (nur bei upscaled)
}
```

- Aufnahmegroesse (`planCameraCapture` im Helper): Querformat-Programm =
  Programmgroesse; Hochformat mit Drehung 90/270 = 1920x1080 (gedreht genau
  1080x1920, Faktor 1); Hochformat mit Drehung 0/180 = 3840x2160, wenn
  `capabilities.meeting.camera_uhd_portrait` die Programm-Bildrate nennt, die
  Kamera 4K in dieser Rate hat (`uhd_fps`) und Keying aus ist (Faktor 0,889),
  sonst 1920x1080 mit Grund. Eine Kamera mit 4K nur bis 30 fps wird von einem
  50/60-fps-Programm nie in 4K angefragt (`camera_fps`).
- `upscale_reason`: `camera_size` kein ausreichend grosser Modus (kein 4K,
  720p im 1080p-Programm); `host` dieser Rechner holt kein 4K fuer 9:16
  (keine `camera_uhd_portrait`); `camera_fps` 4K nicht in der Programmrate;
  `program_fps` 4K-Kamerabild fuer diese Rate nicht freigegeben; `keyer`
  Keying lief beim Oeffnen (nach dem Ausschalten `meeting_camera_start` mit
  `recapture: true`); `device` 4K angefragt, Geraet laeuft kleiner.
- Keying an, waehrend die Kamera in 4K laeuft: der Helper oeffnet sie zuerst
  in 1080p neu (`keyer.configure` antwortet `camera_reopened: true`, Ereignis
  `camera_capture_lowered`), das Bild steht dabei kurz. Keying aus oeffnet
  nichts neu.
- `meeting_camera_start` nimmt `recapture?: boolean`: fuer die laufende
  Kamera plant der Helper neu und oeffnet nur, wenn sich die Anforderung
  aendert (`reopened`). Ohne `recapture` oeffnet ein Start derselben Kamera
  wie bisher nichts neu.

#### `meeting_camera_list`: `uhd_fps` (ADR-0010, Nachtrag 4K)

Die Kameraliste kommt unveraendert aus dem Helper (`camera.list`). Unter
macOS traegt jede Kamera zusaetzlich:

```jsonc
{
  "camera_index": 0,
  // ... bisherige Felder ...
  "uhd_fps": [25, 30] // number[], optional, seit Nov 2026; Programm-Bildraten (25/30/50/60), die die Kamera in mindestens 3840x2160 liefert, aufsteigend; [] = kein 4K-Modus
}
```

- Ermittelt aus `AVCaptureDevice.formats` mit derselben Toleranz wie die
  Formatwahl (30.00003 zaehlt als 30, 29.97 nicht). Nur lesende Zugriffe:
  keine Capture-Sitzung, kein `lockForConfiguration`, kein Wechsel von
  `activeFormat`; eine laufende Programmkamera bleibt unberuehrt.
- Fehlt unter Windows und auf aelteren Bridges. Die Web-App nutzt es fuer den
  Hinweis vor einem Wechsel auf 4K ("Diese Kamera liefert kein 4K"); die Bridge
  lehnt ein 4K-Programm mit einer Kamera ohne 4K nicht ab.
- `rotation` (0|90|180|270, seit dem Nachtrag 2026-11-26): die Drehung, die die
  Bridge fuer diese Kamera gespeichert hat (`stable_key`), sonst 0; auf allen
  Plattformen, fehlt auf aelteren Bridges (= 0).

#### `meeting_camera_rotation_set` (ADR-0010, Nachtrag 2026-11-26)

Payload strikt `{ "stable_key": string (1..1024), "rotation": 0|90|180|270 }`
(im Uhrzeigersinn). Ergebnis `MeetingCameraRotationSetResultT`:

```jsonc
{ "stable_key": "…", "rotation": 90, "applied": true, "reopened": true }
```

- Gespeichert in `<userDataDir>/meeting/camera-rotations.json`
  (`MeetingCameraRotationStore`, hoechstens 32 Kameras, 0 entfernt den
  Eintrag), nicht in der Web-App: ein Tablet mit altem Stand kann sie nicht
  zurueckstellen. Die Bridge spielt alle gespeicherten Drehungen in jeden
  neuen Helper ein, bevor sie ihn als `running` meldet (Start und
  Absturz-Neustart).
- `applied: false` ohne laufende Engine (gilt ab dem naechsten Start);
  `reopened: true`, wenn die Programmkamera neu geoeffnet wurde, weil sich die
  Aufnahmegroesse mit der Drehung aendert (9:16: 4K aufrecht gegen 1080p
  gedreht).
- Der Helper dreht jedes neue Kamerabild direkt nach dem Kopieren, vor
  Keyer, Compositor und allen Ausgaengen. Ein Hochkant-Bild im
  Querformat-Programm wird ganz gezeigt (`fit: "contain"`, Saeulen links und
  rechts).
- Ohne `capabilities.meeting.camera_rotation` (Windows in v1) lehnt die
  Bridge mit `meeting_camera_rotation_unsupported` ab. Relay-Policy:
  Seiteneffekt auf der Kamera-Spur (`meeting.camera`), Budget wie
  `meeting_camera_start`, invalidiert `meeting.state` und `meeting.camera`;
  Status-Push `camera_rotation_set`.

#### Kamerawechsel, `camera.select` und Wiederherstellung (ADR-0012)

Verhalten in `docs/bridge/features/meeting-camera-lifecycle.md`. Fuer den
Kontrakt:

- `meeting_camera_select` bei laufender Kamera oeffnet eine nicht offene
  Kamera auf Verlangen (Ergebnis zusaetzlich `opened: boolean`); der
  Programmzeiger zeigt nie auf eine Kamera ohne Session. Scheitert das Oeffnen,
  antwortet die Bridge `camera_select_failed` mit dem Grund, und die bisherige
  Kamera bleibt auf Sendung.
- `meeting_camera_start` auf eine andere Kamera wechselt unter macOS warm: die
  laufende Kamera bleibt bis zum ersten Bild der neuen auf Sendung. Der Befehl
  wartet darauf hoechstens 4 s. Kommt das Bild spaeter, bleibt die neue Kamera
  offen, und das Ergebnis traegt zusaetzlich `switch_pending: true` (ebenso bei
  `meeting_camera_select`): das Programm wechselt mit ihrem ersten Bild
  bis zum Ende ihrer Anlauf-Schonfrist, mindestens bis 4 s nach dem Befehl,
  von selbst (Status-Push `camera_program_switched`), sonst bleibt es und ein
  `meeting_error` `camera_first_frame_timeout` folgt; danach oeffnet ein
  erneutes Waehlen die Kamera neu. Bis dahin zeigen `camera_index` im
  Ergebnis und `engine.active_camera_index` die alte Kamera. Jede andere
  Programmwahl beendet den ausstehenden Wechsel, auch `meeting_camera_select`
  der Kamera auf Sendung (Status-Push `camera_program_switch_cancelled`, kein
  `meeting_error`); ein spaeteres Bild der neuen Kamera bewegt das Programm
  dann nicht mehr. `meeting_camera_start` der Kamera auf Sendung beendet ihn
  nicht (Verbindungsablaeufe senden es wiederholt), ausser mit `recapture`,
  wenn es neu plant. Der Auto-Director schneidet nicht auf eine Kamera ohne
  Bild und nicht auf die Kamera, auf die der Wechsel wartet. Laesst sich die
  neue Kamera nicht oeffnen, antwortet `camera_start_failed` mit dem Grund,
  `engine.camera_running` bleibt `true` und `engine.active_camera_index` auf
  der alten Kamera. `engine.active_camera_stable_key` und `engine.cameras_open`
  (je offene Kamera `frames`, `last_frame_age_ms`, `pending`) zeigen, welche
  Kamera wirklich liefert.
- `meeting_camera_open_set` ist unter macOS additiv: laufende Kameras im Satz
  bleiben unberuehrt; nur fehlende werden geoeffnet, nur nicht mehr
  angeforderte geschlossen. Die Bridge meldet das als
  `capabilities.meeting.camera_set: "additive"`. Unter Windows fehlt das Feld:
  dort schliesst jede Aenderung alle Kameras.
- Kameras nach Geraet (`capabilities.meeting.camera_keys`, macOS, seit Dez
  2026; Verhalten in `meeting-camera-lifecycle.md`, Abschnitt "Kameras nach
  Geraet"):
  - `meeting_camera_program_select` und `meeting_camera_pip_set` nehmen
    `stable_key` neben `camera_index`, `meeting_camera_open_set` nimmt
    `camera_stable_keys` neben `camera_indices` (positionsgleich). Mit
    Schluessel zaehlt das Geraet, auch wenn sich die Kameraliste umsortiert
    hat; ein Schluessel, der nicht gelistet ist, wird abgelehnt
    (`camera_program_select_failed`, `camera_pip_set_failed`; im Satz faellt
    der Eintrag weg) und nie durch die Kamera am Index ersetzt. Ohne
    Schluessel gilt der Index wie bisher. Den Index immer mitsenden, solange
    es Bridges ohne das Flag gibt: sie lesen nur ihn.
  - `meeting_camera_open_set` bewegt das Programm nicht, solange die Kamera
    auf Sendung im Satz offen bleibt (auch nicht, wenn sie nicht die erste der
    Anfrage ist). Oeffnet keine angefragte Kamera, antwortet
    `camera_start_failed`, und nichts wird geschlossen:
    `engine.camera_running` bleibt `true`, die Programmkamera bleibt. Enthaelt
    der Satz die Kamera auf Sendung nicht mehr, bleibt sie bis zum ersten Bild
    ihrer Nachfolgerin, hoechstens 4 s.
  - Ergebnisse, zusaetzlich: `meeting_camera_start`, `meeting_camera_select`
    und `meeting_camera_program_select` mit `stable_key` (die angesprochene
    Kamera); `meeting_camera_open_set` mit `program_stable_key` und
    `camera_stable_keys` (je angefragtem Eintrag das Geraet, `""` ohne
    gelistete Kamera); `meeting_camera_pip_set` mit `pip_stable_key` und
    `pip_open: boolean` (ob die Kamera offen ist; der Einsatz erscheint nur,
    solange sie es ist). `camera_index: -1` ohne Schluessel schaltet
    Bild-in-Bild aus.
  - Status: `engine.pip_camera_stable_key`; `engine.active_camera_index`,
    `engine.pip_camera_index` und `engine.cameras_open[].camera_index` sind
    die Indizes der Kameraliste, die der Helper zuletzt gelesen hat. Die
    Web-App liest die Programm- und die PiP-Kamera aus den Schluesseln.
  - Ohne das Flag (Windows, aeltere Bridges) gelten Index und Verhalten wie
    bisher; die Schluessel-Felder der Ergebnisse fehlen dann.
- Kamera-Oeffnen blockiert nichts (`capabilities.meeting.camera_opens`, macOS,
  seit Dez 2026; Verhalten in `meeting-camera-lifecycle.md`, Abschnitt
  "Kamera-Oeffnen blockiert nichts"):
  - `meeting_camera_start`, `meeting_camera_select` und
    `meeting_camera_open_set` laufen im Helper als Auftrag. Die Befehle
    antworten der Web-App weiter erst am Ende, mit demselben Ergebnis und
    denselben Fehlern (`camera_start_failed`, `camera_select_failed`,
    `camera_permission_denied`, `timeout`) in denselben Zeitlimits. Fuer eine
    Web-App, die auf die Antwort wartet, aendert sich nichts.
  - `engine.camera_opens` listet die Auftraege, die ausstehen, und die der
    letzten 10 s: `state` ist `queued` (wartet hinter einem anderen Oeffnen),
    `running` (die Kamera oeffnet), `done` (mit `result`, dem Ergebnis des
    Befehls), `failed` (mit `error: { code, message }`) oder `replaced` (ein
    neuerer Auftrag fuer dieselbe Kamera hat ihn ersetzt, `replaced_by` nennt
    dessen `job`). Dazu, wie der Befehl seine Kameras nannte: `stable_key` /
    `camera_index`, beim Satz `camera_stable_keys` / `camera_indices`.
    Beginnt ein Auftrag, wird der Status sofort publiziert (Reason
    `camera_open_pending`), ebenso bei jedem Wechsel von `state`.
  - Der letzte Schnitt gilt: ein Schnitt auf eine andere offene Kamera,
    waehrend eine Kamera oeffnet, bleibt bestehen. Die Kamera, die geoeffnet
    wurde, ist danach offen (`engine.cameras_open`), aber nicht auf Sendung;
    ihr Befehl antwortet trotzdem mit Erfolg. Ein Kamerasatz, der neben einem
    Schnitt fertig wird, laesst das Programm, wo der Schnitt es hingelegt hat.
  - Was im Helper nicht mehr hinter einem Oeffnen wartet: Status
    (`state.get`), `camera.program_select` und `camera.pip_set` einer anderen
    offenen Kamera, `camera.stop`, Zuschauer-Angebote der Live-Kachel. Ein
    Schnitt oder Bild-in-Bild auf genau die Kamera, die gerade oeffnet, wartet
    in der Bridge auf dieses Oeffnen, wie bisher.
  - Grenze: ueber den Relay laufen alle `meeting_camera_*`-Befehle in der
    Bridge weiter in einer Spur (`meeting.camera`,
    `relay-command-policy.ts`). Ein Schnitt aus der Web-App wartet dort
    weiter hinter einem laufenden Kamerastart, bis die Spur geteilt ist (Plan,
    Stufe 8). Status, Zuschauer-Angebote und Stream-Deck-Tasten warten nicht.
  - Ohne das Flag (Windows, aeltere Bridges) fehlt `engine.camera_opens` oder
    ist leer; ein Kamerastart wird dort vor allem anderen beantwortet.
- `meeting_camera_auto_director` mit `enabled: true` antwortet
  `auto_director_microphone_denied`, wenn das Mikrofon verweigert oder
  eingeschraenkt ist; `engine.microphone_permission_status` nennt den Stand
  (`prompt_requested`, solange der Dialog offen ist – das Oeffnen der Kamera
  wartet nie darauf).
- `engine.pip_camera_stalled` (macOS): die PiP-Kamera liefert keine Bilder;
  der Helper oeffnet sie mit Backoff neu.
- `engine.camera_stalled` und `engine.pip_camera_stalled` setzt seit Dez 2026
  nur die Programmschleife. Kein Kamera-Befehl loescht sie; sie bleiben, bis
  die Kamera wieder ein Bild liefert oder keine Kamera laeuft. Unter Windows
  wird ein Stillstand standardmaessig nur gemeldet, nicht neu geoeffnet
  (`BROADIFY_MEETING_STALL_RECOVERY`, siehe `meeting-camera-lifecycle.md`).
  Eine frisch geoeffnete Kamera (macOS) setzt die Flaggen in den ersten 15 s
  nach ihrem Start und bis 8 s nach ihrem ersten Bild nicht
  (Anlauf-Schonfrist): sie darf so lange fuer ihr erstes Bild brauchen. Eine
  schon gesetzte Flagge bleibt durch diese Frist, und ein `meeting_camera_start`
  startet die Kamera darin nicht neu.
- `engine.helper_events` ist der Transportweg der Helper-Events unter macOS
  (stdout nicht verbunden); die Bridge verarbeitet sie beim Poll und reicht
  sie nicht an Clients weiter. Clients lesen die daraus folgenden
  Status-Pushes und `meeting_error`-Events.

#### Kontinuitaets-Zaehler (`engine.continuity`, `continuity`)

Diese Zahlen zeigen, ob Kameras offen blieben und das Programm ein frisches
Kamerabild hatte. Alle Zaehler steigen nur. Lesen setzt nichts zurueck, beliebig
viele Leser sehen dieselben Werte. Beide Objekte sind volatil: allein loesen sie
keinen Status-Push aus (siehe Publish-Kadenz). Aeltere Helper und Bridges liefern
sie nicht.

`engine.continuity` kommt vom Helper (`state.get`) und zaehlt ab dessen Start.
Mit `engine_stale: true` ist es der Stand des letzten gelungenen Lesens (siehe
[Stand unbekannt](#stand-unbekannt-engine_stale)):

- `camera_sessions`: je Kamera (stable key) `session_token`, `opens` und
  `closes`. Eine Sitzung zaehlt, solange das Backend sie haelt; `opens - closes`
  ist die Zahl der gehaltenen Sitzungen. `session_token` wechselt mit jeder neuen
  Sitzung, auch ueber einen Helper-Neustart hinweg. Der Eintrag bleibt nach dem
  Schliessen. macOS zaehlt jede registrierte Sitzung, auch eine, die noch startet;
  Windows jede, die es in seinen Satz uebernimmt. Die Test-Kamera zaehlt wie macOS.
- `program_camera`: Alter des Kamerabilds, das das Programm zeigt. `current_ms`
  gilt beim Lesen und ist `null` ohne Kamerabild. `max_ms` (seit Helper-Start),
  `max_10s_ms` (letzte 10 s) und `stale_total_ms` (Summe der Zeit, in der das
  gezeigte Bild aelter als 250 ms war) gelten zum letzten Programm-Takt. Die Werte
  folgen dem Bild auf Sendung: ein Neuoeffnen oder ein Schnitt setzt nichts
  zurueck. Ohne Kamerabild waechst `stale_total_ms` nicht; dann zaehlt
  `ticks_without_camera_layer`.
- `vcam_raw_connects`: Clients der virtuellen Kamera, die den Rohbild-Strom
  bekommen haben (nach dem Strom-Kopf). Eine 503-Antwort zaehlt nicht, Leser des
  Windows-Shared-Memory auch nicht.
- `ticks_without_camera_layer`: Programm-Takte ohne Kamerabild, solange eine
  Kamera gewuenscht und die Kamera-Ebene an ist. Gewuenscht ist eine Kamera ab
  dem ersten Takt, in dem eine lief, bis `camera.stop` beginnt. Die Takte, waehrend
  `camera.stop` die Kameras schliesst, zaehlen nicht. Ein Takt ist ein Durchlauf
  der Bildschleife: einer je Bild, solange eine Quelle laeuft, sonst hoechstens
  alle 100 ms (ohne Abnehmer jede Sekunde). Die Zahl zeigt also, dass eine Luecke
  war, nicht wie lang sie war.

Top-level `continuity` kommt von der Bridge und zaehlt ab dem Bridge-Start. Es
steht in jedem Snapshot, auch ohne laufenden Helper, und ist auch mit
`engine_stale: true` aktuell:

- `helper_process.starts`: gestartete Helper-Prozesse, Neustarts nach einem
  Absturz eingeschlossen.
- `helper_process.exits`: beendete Helper-Prozesse nach Grund. `stopped`: Stopp
  oder Bridge-Ende, auch wenn das Ende erst nach `stop()` eintrifft. `crashed`:
  von selbst, waehrend er lief. `control_channel_lost`: von der Bridge beendet,
  weil der Steuerkanal weg war. `start_failed`: vor "laeuft" beendet.

Lokale Diagnose: `GET /meeting/continuity` (nur lokal oder mit Token, wie
`/meeting/camera/wake`) antwortet mit dem Bridge-Objekt und `helper`: einem
frischen `state.get`-Wert von `engine.continuity`. `helper` ist `null` ohne
laufenden Helper, bei einem aelteren Helper und bei einem Lesefehler; dann steht
der Grund in `helper_error`. Ein Lesefehler zaehlt nicht gegen den Steuerkanal.
Die Route gehoert nicht zum Relay-Vertrag.

#### Programmformate und Aufnahme-Faehigkeiten (ADR-0010)

`get_status.capabilities.meeting` traegt drei weitere, optionale Felder
(`MeetingCapabilitiesT` in `packages/protocol`). Aeltere Bridges liefern sie
nicht; die Web-App behandelt ein fehlendes Feld als "nicht unterstuetzt".

```jsonc
{
  "program_portrait": true,
  "layer_canvas": true,
  "program_formats": { // object, optional, seit ADR-0010
    "max_width": 1920, // number, groesste Breite einer Querformat-Leinwand
    "max_height": 1080, // number, groesste Hoehe einer Querformat-Leinwand
    "fps": [25, 30, 50, 60], // number[], zulaessige Bildraten (macOS; sonst [25, 30])
    "keyer_max_fps": 30, // number, optional, seit Nov 2026; hoechste Programm-Bildrate, bei der Keying laeuft
    "keyer_max_height": 1080, // number, optional, seit Nov 2026 (4K); laengste kurze Programmkante, bei der Keying laeuft
    "uhd": { "width": 3840, "height": 2160, "fps": [25, 30] } // object, optional, seit Nov 2026; 4K-Programm, nur macOS auf Apple Silicon mit mindestens 16 GB, nur Querformat, nie mit Keying; seit 2026-12-09 ohne Schalter
  },
  "recording_probe": "done", // "pending" | "done" | "failed", optional, Zustand der Encoder-Probe
  "recording": { // object, optional, seit ADR-0010; steht genau bei recording_probe "done"
    "codecs": [ // leer: kein Hardware-Encoder gefunden
      { "codec": "h264", "container": "mp4", "max_height": 2160, "max_fps": 60 }, // 2160 nur mit "uhd" und 4K-faehigem Encoder
      { "codec": "hevc", "container": "mp4", "max_height": 2160, "max_fps": 60 },
      { "codec": "prores_422", "container": "mov", "max_height": 2160, "max_fps": 60 }
    ],
    "upload_copy": false // boolean, reserviert fuer die Upload-Kopie eines ProRes-Masters; heute immer false
  },
  "recording_upload": true, // boolean, optional, seit Nov 2026 (ADR-0011); Bridge kann fertige H.264/HEVC-Aufnahmen zur Plattform hochladen
  "graphics_format_guard": true, // boolean, optional, seit Nov 2026 (ADR-0010, Nachtrag 2026-11-26); graphics_send kennt rejectFormatMismatch
  "camera_rotation": true, // boolean, optional, seit Nov 2026; meeting_camera_rotation_set, nur macOS in v1
  "camera_uhd_portrait": { "fps": [25, 30] }, // object, optional, seit Nov 2026; 9:16 aus einer 4K-Kamera bei diesen Raten; nur macOS, Apple Silicon, >= 16 GB (seit 2026-12-09 ohne Schalter)
  "engine_stop_guard": true, // boolean, optional, seit Dez 2026; meeting_engine_stop kennt refuse_if_recording, alle Plattformen
  "camera_set": "additive", // "additive", optional, seit Dez 2026; Kamerasatz aendert sich additiv (ADR-0012), nur macOS
  "camera_keys": true, // boolean, optional, seit Dez 2026; Kamera-Befehle und Status nennen Kameras nach Geraet (stable key), nur macOS
  "camera_opens": true // boolean, optional, seit Dez 2026; der Status listet Kamera-Oeffnen als Auftraege (engine.camera_opens), nur macOS
}
```

- `engine_stop_guard`: `meeting_engine_stop` nimmt das optionale
  `refuse_if_recording` (siehe
  [`meeting_engine_stop` mit `refuse_if_recording`](#meeting_engine_stop-mit-refuse_if_recording)).
  Die Payload war auf jeder aelteren Bridge strikt leer. Die Web-App sendet
  das Feld deshalb nur mit diesem Flag.
- `camera_set: "additive"`: eine Aenderung des Kamerasatzes
  (`meeting_camera_open_set`, Kamerastart, Kamerawahl) laesst eine Kamera, die
  im Satz bleibt und ihr Aufnahmeformat behaelt, weiterlaufen und oeffnet
  fehlende daneben (ADR-0012). Nur macOS. Unter Windows fehlt das Feld: dort
  schliesst jede Aenderung alle Kameras und oeffnet sie neu, das Kamerabild
  faellt so lange aus. Windows meldet `additive` erst, wenn sein Backend
  nachgezogen und am Geraet geprueft ist (eine Zeile:
  `MEETING_CAMERA_SET_ADDITIVE_PLATFORMS`).
- `camera_keys`: die Kamera-Befehle nehmen stable keys, der Helper haelt
  Kameras nach Geraet und der Status nennt Programm- und PiP-Kamera per
  stable key (Abschnitt "Kamerawechsel, `camera.select` und
  Wiederherstellung"). Nur macOS. Unter Windows fehlt das Feld: dort liegen
  die Kamera-Sitzungen weiter nach Listenplatz, und der Status nennt keine
  Geraete; es kommt mit dem Windows-Paket dazu (eine Zeile:
  `MEETING_CAMERA_KEYS_PLATFORMS`).
- `camera_opens`: der Helper oeffnet Kameras neben seinen Steuerbefehlen und
  der Status listet die Auftraege in `engine.camera_opens` (Abschnitt
  "Kamerawechsel, `camera.select` und Wiederherstellung"). Nur macOS. Unter
  Windows fehlt das Feld: dort laeuft jedes Oeffnen im Steuer-Thread des
  Helpers, und `engine.camera_opens` bleibt leer; es kommt mit dem
  Windows-Paket dazu (eine Zeile: `MEETING_CAMERA_OPENS_PLATFORMS`).
- Die Plattform der Bridge steht nicht in `capabilities.meeting`, sondern
  daneben: `get_status.data.platform` (seit v0.27.2) und `platform` im
  Meeting-Status. Damit trennt die Web-App "Windows" (kein `camera_set`,
  Hinweis zeigen) von "aeltere macOS-Bridge" (kein `camera_set`, kein Hinweis).

- `program_formats` begrenzt `meeting_engine_start`. `max_width`/`max_height`
  gelten fuer eine Querformat-Leinwand; eine Hochformat-Leinwand wird mit
  vertauschten Kanten gemessen (lange Kante gegen `max_width`, kurze gegen
  `max_height`) und braucht zusaetzlich `program_portrait`. Kleinere
  Leinwaende bleiben erlaubt. Heute `1920x1080` auf allen Plattformen, mit 25
  und 30 fps; unter macOS zusaetzlich 50 und 60 fps
  (`MEETING_PROGRAM_FORMAT_LIMITS` in
  `services/meeting/meeting-capabilities.ts`). Windows bleibt bei 25/30, bis
  50/60 fps dort am Geraet gemessen sind. Ueber 30 fps bekommen virtuelle
  Kamera und Programm-Vorschauen jedes zweite Programmbild (60 -> 30,
  50 -> 25), die Aufnahme jedes; siehe
  [meeting-recording.md](./meeting-recording.md), Abschnitt 50 and 60 fps.
- `program_formats.uhd` ist das 4K-Programm ausserhalb des Grundrahmens
  (ADR-0010, Nachtrag "4K nur ohne Keying, macOS"): `meeting_engine_start`
  nimmt genau `uhd.width x uhd.height` im Querformat mit einer Bildrate aus
  `uhd.fps` an (heute `3840x2160` mit 25 oder 30 fps). Alles andere ueber
  dem Grundrahmen - `2160x3840`, 4K mit 50/60 fps, Groessen zwischen 1080p
  und 4K - bleibt `meeting_program_format_unsupported`. `max_width` /
  `max_height` bleiben `1920x1080`: der Rahmen, in dem Hochformat und Keying
  gelten und den jede Web-App versteht (eine Web-App seit #338 boete jede
  Hoehe bis `max_height` an, auch im Hochformat und mit Keying). Nur macOS,
  und dort nur auf Apple Silicon (`process.arch` `arm64`; ein Intel-Build
  meldet `x64`, auch unter Rosetta) mit mindestens 16 GB Arbeitsspeicher
  (`isMeetingUhdHost`, Review 2026-11-24: gemessen ist bisher nur ein M1 Pro).
  Seit 2026-12-09 ohne Schalter freigegeben (Entscheidung des Auftraggebers,
  ohne Geraetetest; bis dahin nur mit `BRIDGE_MEETING_UHD=1`). `uhd` haengt
  nicht an der Encoder-Probe. Ein Wechsel zwischen 1080p
  und 4K ist ein Engine-Neustart (`meeting_engine_restart_required` wie bei
  jedem Formatwechsel). Virtuelle Kamera, WebRTC-Programmstrom und
  MJPEG-Vorschau bekommen 1920x1080 (einmal exakt 2:1 heruntergerechnet), die
  Aufnahme jedes Bild in 3840x2160. Die Grafik-Ebenen sind 3840x2160 (das
  Vorwaermen beim Engine-Start nutzt die Programmgroesse); interne
  Inhalts-Ebenen (Videodatei, Browser-Quelle) behalten die 1920x1080-Buehne
  und bekommen `layout.scale = 2`.
- `program_formats.keyer_max_fps` ist die hoechste Programm-Bildrate, bei der
  Keying laeuft: heute `30` auf jeder Plattform (eine Stelle:
  `BASE_MEETING_PROGRAM_FORMAT_LIMITS` in
  `services/meeting/meeting-capabilities.ts`). Es ist die einzige Quelle der
  Grenze; die Web-App rechnet nicht mit einer festen 30. Fehlt das Feld
  (aeltere Bridge), ist keine Grenze bekannt. 50 und 60 fps gibt es also nur
  ohne Keying. Die Bridge ist der Schiedsrichter:
  - "Keying aktiv" heisst `keyer.settings.enabled: true` im Helper. Es gibt
    keinen zweiten Schalter; Modell und Hintergrund schalten nichts ein. Ein
    frisch gestarteter Helper hat Keying aus.
  - `meeting_keyer_configure` mit `enabled: true`, waehrend das laufende
    Programm schneller ist als `keyer_max_fps`, wird abgelehnt:
    `errorCode: "meeting_keyer_fps_unsupported"` mit
    `data { program_fps, keyer_max_fps }`. Die Ablehnung kommt vor jeder
    Wirkung: der Helper wird nicht gefragt, nichts aus dem Patch wird
    uebernommen (auch der Hintergrund nicht), kein Status wird ausgeloest.
    Ein Patch mit `enabled: false` oder ohne `enabled` geht bei jeder
    Bildrate durch.
  - `meeting_engine_start` prueft die Grenze nicht, weil der Zustand
    "Keying aktiv bei mehr als `keyer_max_fps`" ueber diesen Weg nicht
    entstehen kann: bei laufender Engine mit anderer Bildrate kommt ohnehin
    `meeting_engine_restart_required`; ein Start, der einen Helper erzeugt,
    beginnt mit Keying aus, und die Bridge spielt bei einem solchen Start
    keine Keyer-Einstellung ein (`meeting_engine_stop` verwirft die gemerkte
    Einstellung). Wieder eingeschaltet wird Keying nur ueber
    `meeting_keyer_configure` (die Web-App schiebt ihre Einstellung nach dem
    Start nach) und damit durch die Pruefung oben.
  - Nur der Absturz-Neustart spielt die gemerkte Keyer-Einstellung selbst
    wieder ein, mit derselben Bildrate wie zuvor. Stammt sie von einer
    langsameren Engine (Nutzer-Start mit 50/60 fps waehrend einer laufenden
    Wiederherstellung, danach ein weiterer Absturz), wird sie mit
    `enabled: false` eingespielt und eine Warnung geloggt.
  - Die Bridge senkt die Bildrate nie selbst: das braucht einen
    Engine-Neustart (beendet Aufnahme, Kamera, virtuelle Kamera) und bleibt
    Sache der Web-App. Eine Stream-Deck-Taste, die Keying bei 50/60 fps
    einschaltet, wird deshalb abgelehnt: die Taste blinkt rot,
    `streamdeck_error` traegt `error_code: "meeting_keyer_fps_unsupported"`.
- `program_formats.keyer_max_height` ist die laengste kurze Programmkante, bei
  der Keying laeuft: heute `1080` auf jeder Plattform, auch ohne `uhd`
  (`BASE_MEETING_PROGRAM_FORMAT_LIMITS`). Fehlt es, ist die Bridge aelter als
  der 4K-Stand; die Web-App unterscheidet daran "aeltere Bridge" von "dieser
  Rechner kann kein 4K". Regeln wie bei `keyer_max_fps`:
  - `meeting_keyer_configure` mit `enabled: true` auf einem Programm, dessen
    kurze Kante laenger ist, wird abgelehnt:
    `errorCode: "meeting_keyer_resolution_unsupported"` mit
    `data { program_height, keyer_max_height }` (`program_height` = kurze
    Kante). Diese Pruefung kommt **vor** der Bildraten-Pruefung, ein
    4K-Programm meldet also immer diesen Code. Vor jeder Wirkung wie oben;
    `enabled: false` und Patches ohne `enabled` gehen durch.
  - `meeting_engine_start` prueft nichts (gleiche Begruendung wie oben). Der
    Absturz-Neustart spielt eine gemerkte Einstellung mit Keying in ein
    4K-Programm mit `enabled: false` ein und loggt eine Warnung.
  - Die Bridge senkt die Aufloesung nie selbst; die Web-App stellt vor dem
    Einschalten in einem Formatwechsel auf 1080p. Stream Deck: Taste blinkt
    rot, `streamdeck_error.error_code: "meeting_keyer_resolution_unsupported"`.
- `recording_probe` ist der Zustand der Encoder-Probe hinter `recording`:
  `pending` = noch kein Ergebnis (nicht gestartet, laeuft, oder ein
  voruebergehender Fehler mit verbleibenden Versuchen; spaetere `get_status`
  stossen die Wiederholung an, die Web-App fragt also weiter), `done` =
  Ergebnis liegt vor und `recording` steht (auch mit leerer Liste), `failed`
  = fuer diesen Bridge-Lauf ohne Ergebnis entschieden (Helper fehlt,
  unlesbare Ausgabe, Enumeration fehlgeschlagen oder dreimal voruebergehend
  gescheitert), `recording` fehlt bis zum Neustart der Bridge. Eine Plattform
  ohne Recorder meldet `done` mit leerer Liste, ohne zu proben. Das Feld
  fehlt auf Bridges vor diesem Stand; dort hiess ein fehlendes `recording`
  beides, "prueft noch" und "gescheitert".
- `recording.codecs` nennt die Codecs, die der Recorder schreiben kann **und**
  fuer die dieser Rechner einen Hardware-Encoder hat, je mit Container und der
  groessten Programmgroesse/Bildrate (`max_height` wie bei `program_formats`
  auf das Querformat bezogen). `codec` ist `MeetingRecordingCodecT`: `h264`,
  `hevc`, `prores_422_lt`, `prores_422`, `prores_422_hq`. Was der Recorder je
  Plattform schreibt, steht in `MEETING_RECORDER_SUPPORTED_CODECS`: unter macOS
  alle fuenf, unter Windows nur `h264` (dort nie ProRes). Ein Mac ohne
  ProRes-Hardware meldet also `h264` und `hevc`, Windows meldet `h264` auch
  mit HEVC-Hardware. `container` folgt aus dem Codec (`h264`/`hevc`: `mp4`,
  ProRes: `mov`; `MEETING_RECORDING_CODEC_FORMATS`). `max_height` ist der Wert
  aus `program_formats` (1080), oder die kurze Kante von `program_formats.uhd`
  (2160), wenn `uhd` gemeldet ist **und** die Probe fuer diesen Codec einen
  Hardware-Encoder gefunden hat, der 3840x2160 annimmt (Feld `uhd` der
  Probe-Zeile). Ein Codec ohne 4K-Encoder wird fuer ein 4K-Programm mit
  `program_format_exceeded` abgelehnt; `max_fps` ist das Minimum aus der hoechsten Bildrate
  der Plattform und der Grenze des Codecs in `MEETING_RECORDER_CODEC_MAX_FPS`
  (macOS: 60 fuer jeden Codec, Windows: 30 fuer `h264`) und kann damit fuer
  einen einzelnen Codec unter `program_formats` liegen.
- Die Encoder-Liste kommt aus `meeting-helper --probe-recording`
  (`services/meeting/meeting-recording-probe.ts`): die Bridge startet den
  Helper dafuer als eigenen, kurzlebigen Prozess (keine Engine, kein Geraet),
  beim ersten `get_status`, mit 5 s Timeout. Je Encoder traegt die
  Probe-Zeile seit dem 4K-Stand `uhd: true|false`: unter macOS legt
  VideoToolbox den Encoder dafuer kurz fuer 3840x2160 mit Hardware-Pflicht an
  (`VTCopySupportedPropertyDictionaryForEncoder`; kein Bild, kein Geraet;
  gemessen auf einem M1 Pro: alle fuenf Codecs `true`, Probe 0,2 bis 0,6 s),
  unter Windows immer `false`. Ein Ergebnis gilt fuer den
  Bridge-Lauf. Scheitert die Probe endgueltig (Helper fehlt, unlesbare
  Ausgabe, Enumeration fehlgeschlagen), fehlt `recording` fuer diesen
  Bridge-Lauf. Scheitert sie voruebergehend (Timeout, Startfehler), fehlt
  `recording` zunaechst; spaetere `get_status` stossen im Hintergrund eine
  Wiederholung an (hoechstens drei Laeufe insgesamt), ohne darauf zu warten,
  und das Feld erscheint in der Statusabfrage nach dem geglueckten Lauf. Die
  Web-App darf ein fehlendes `recording` deshalb nicht fuer den ganzen
  Bridge-Lauf als endgueltig behandeln; `recording_probe` sagt, welcher Fall
  vorliegt (`pending` oder `failed`). Jeder gescheiterte Lauf schreibt eine
  Warnung mit dem Grund ins Log. `program_formats` haengt nicht an der Probe
  und wird immer gemeldet.
- Der lokale Status (`GET /video/status`) startet die Probe nie selbst; er
  meldet `recording_probe: "pending"` und traegt `recording` erst, nachdem ein
  `get_status` (oder die Codec-Pruefung eines Aufnahme-Starts) sie ausgefuehrt
  hat.
- `meeting_recording_start` und `meeting_recording_toggle` nehmen ein
  optionales `codec`. Ohne `codec` ist die Aufnahme `h264` in `mp4` wie bisher
  und wird nicht gegen die Faehigkeiten geprueft. Mit `codec` muss der Wert in
  `recording.codecs` stehen **und** das laufende Programm abdecken
  (`min(width, height) <= max_height`, `fps <= max_fps`), sonst kommt
  `errorCode: "meeting_recording_codec_unsupported"` mit
  `data { codec, reason }`, ohne dass der Helper gefragt wird. `reason`:
  `encoder_unavailable` (Probe fertig, Codec nicht in der Liste),
  `program_format_exceeded` (Codec da, deckt Groesse oder Bildrate des
  laufenden Programms nicht ab), `encoders_unknown` (Probe gescheitert oder
  auch nach dem Warten ohne Ergebnis). Ist die Probe noch nicht entschieden,
  wartet die Pruefung auf den laufenden Versuch (hoechstens 5 s). Die Aufnahme
  weicht nie auf einen anderen Codec aus; das gilt fuer jeden Ausloeser, auch
  die REC-Taste des Stream Decks, deren Belegung den eingestellten Codec
  traegt. Die Web-App sendet `codec` nur,
  wenn `recording_probe` gemeldet ist: das Start-Schema ist strikt, aeltere Bridges
  lehnen das unbekannte Feld ab. Die Endung von `file_path` muss zum Container
  des Codecs passen (`.mp4` bzw. `.mov`), sonst ist die Payload ungueltig.
  Ein Codec-Name, den die Bridge nicht kennt, ist keine ungueltige Payload,
  sondern ebenfalls `meeting_recording_codec_unsupported`.
  `meeting_recording_pick_path` bekommt dasselbe `codec` wie der Start und
  prueft es genauso, bevor der Dialog aufgeht.
- Fehlercodes eines abgelehnten Aufnahme-Starts (Start und Toggle):
  `meeting_recording_codec_unsupported` (Codec nicht gemeldet oder deckt das
  laufende Programm nicht ab, mit `data { codec, reason }`; oder der Helper
  hat keinen Hardware-Encoder dafuer; kein Software-Rueckfall, kein Ausweichen
  auf einen anderen Codec) und
  `recording_disk_space_low` mit `data { required_bytes, free_bytes }` (weniger
  frei als fuenf Minuten zur Datenrate des Codecs; ersetzt `disk_full` als
  Code, die Meldung `error` dieser Ablehnung bleibt `disk_full`, damit
  Web-Apps vor diesem Code weiter ihre Speicherplatz-Meldung zeigen). Die
  uebrigen Codes (`microphone_*`, `writer_create_failed`, `already_recording`,
  `invalid_arguments`) sind unveraendert. `already_recording` (Start, waehrend
  eine Aufnahme laeuft oder gerade startet) steht nur in der Antwort des
  abgelehnten Befehls: der Status der laufenden Aufnahme bleibt, wie er ist,
  `recording.last_error` wird davon nicht beschrieben (bis Nov 2026 blieb
  `already_recording` dort stehen, auch nachdem die Aufnahme sauber fertig
  war). Tabellen und Datenraten in
  [meeting-recording.md](./meeting-recording.md).
- `meeting_recording_stop` ist in der Bridge-Policy jetzt mit 35 s
  Relay-Timeout und 30 s lokaler SLA deklariert (vorher 12 s / 8 s), weil das
  Abschliessen der Datei bis zu 15 s dauern darf. Die Bridge selbst bricht
  keinen Befehl ab; wirksam wird das erst, wenn die Tabellen des
  Relay-Dienstes und der Web-App fuer `meeting_recording_stop` und
  `meeting_recording_toggle` nachziehen (siehe
  [meeting-recording.md](./meeting-recording.md), Abschnitt Finalize timeout).

#### `meeting_engine_stop` mit `refuse_if_recording`

`meeting_engine_stop` schliesst eine laufende Aufnahme ab und beendet den
Helper. Ohne Payload lehnt die Bridge das nie ab. Der einzige Schutz war eine
getrennte Aufnahme-Abfrage der Web-App, einen Befehl vor dem Stopp.

Seit Dez 2026 (`capabilities.meeting.engine_stop_guard`) nimmt der Befehl ein
optionales Feld. Die Payload bleibt strikt:

```jsonc
{ "refuse_if_recording": true } // boolean, optional; fehlt oder false: Verhalten wie bisher
```

Mit `true` fragt die Bridge zuerst den Helper (`recording.status`). Er
entscheidet, nicht der zuletzt publizierte Status.

| Lage | Antwort |
| --- | --- |
| Helper meldet keine laufende Aufnahme | Stopp wie bisher, `success: true` |
| Engine laeuft nicht | Stopp wie bisher (es gibt keinen Recorder) |
| Helper meldet `recording.active: true` | `success: false`, `errorCode: "meeting_recording_active"`, Engine laeuft weiter |
| Helper antwortet nicht | `success: false`, `errorCode: "meeting_recording_unknown"`, Engine laeuft weiter |

- Die beiden Codes sind die, die die Web-App schon fuer ihre eigene Pruefung
  benutzt.
- Ein abgelehnter Stopp aendert nichts. Will der Bediener trotzdem stoppen,
  fragt die Web-App nach und sendet den Stopp ohne das Feld.
- Grenze: Abfrage und Stopp sind zwei Anfragen an den Helper. Ein
  Aufnahme-Start, der den Helper genau dazwischen erreicht, wird vom Stopp
  noch abgeschlossen. Ganz schliessen laesst sich die Luecke nur im Helper.

#### `fallback_active` / `fallback_reason` / `model_hash_ok` auf macOS (B-11)

- `model_hash_ok` ist tri-state: `true`/`false` nur, wenn das aktive Backend die
  Modelldatei gegen den Manifest-Hash geprueft hat (Windows ONNX-/OpenVINO-MODNet).
  `null` = kein Hash-Check auf diesem Backend (CoreML-MODNet und Apple Vision auf
  macOS). Vor B-11 lieferte macOS hier immer `false`, was wie ein Hash-Mismatch
  aussah. Webapp-Typ `model_hash_ok?: boolean` muss zu `boolean | null` werden
  (Webapp-Follow-up); die Bridge mappt bereits `model_hash_ok ?? null`.
- CoreML->Vision-Downgrade sichtbar: Auf macOS ist der fused CoreML-MODNet-Keyer
  der Produktions-Keyer unabhaengig vom angeforderten `model` (die Webapp sendet
  kein `model`, der Default bleibt `vision_person_segmentation`). Faellt der fused
  CoreML-Keyer aus und uebernimmt der asynchrone Vision-Fallback, meldet der
  Status deshalb immer `fallback_active: true`, `keyer_degraded: true` und als
  `fallback_reason` den CoreML-Grund; `active_keyer` bleibt ehrlich
  `vision_person_segmentation`, `keyer_ready` bleibt `true` (Vision liefert Masken).
  Emittierte Gruende: die `fallback_reason` des CoreML-Keyers (`model_missing`,
  `model_compile_failed`, `model_load_failed`, `invalid_frame`,
  `frame_convert_failed`, `input_provider_failed`, `inference_failed`,
  `no_mask_output`, `coreml_requires_macos_13`, `coreml_unsupported_platform`,
  `not_loaded`) bzw. `coreml_inference_failed`, wenn CoreML ohne Grund eine leere
  Maske liefert. Sobald der fused Keyer wieder liefert, verschwindet der Fallback.
  Ist der fused Pfad per `BROADIFY_MEETING_GPU_PIPELINE=0` abgeschaltet, gibt es
  keinen fused Fehler und damit keinen Grund; Vision laeuft dann unmarkiert.

### Gestoppter Helper

Wenn der Helper nicht laeuft, bleibt die Form gleich, aber die Engine-nahen
Objekte sind leer. `engine_stale` ist `false`: es gibt nichts zu lesen.

```jsonc
{
  "platform": "darwin", // string, optional, seit Bestand
  "engine_stale": false, // boolean, seit Dez 2026; gestoppt ist nicht "unbekannt"
  "manager": {
    "state": "stopped", // string, required, seit Bestand
    "platform": "darwin", // string, required, seit Bestand
    "port": null, // number|null, required, seit Bestand
    "pid": null, // number|null, required, seit Bestand
    "framebusName": "broadify-meeting-framebus", // string, required, camelCase, seit Bestand
    "previewPath": "/preview.mjpg", // string, required, camelCase, seit Bestand
    "virtualCamera": {}, // object, required, camelCase, seit Bestand
    "helper": { // object, required, seit Bestand
      "path": "...", // string, required, seit Bestand
      "appPath": null, // string|null, required, camelCase, seit Bestand
      "bundleId": null, // string|null, required, camelCase, seit Bestand
      "teamId": null, // string|null, required, camelCase, seit Bestand
      "codeSignatureStatus": "not_checked", // string, required, camelCase, seit Bestand
      "cameraEntitlementStatus": "not_checked", // string, required, camelCase, seit Bestand
      "microphoneEntitlementStatus": "not_checked", // string, required, camelCase, seit Bestand
      "tccIdentity": null // string|null, required, camelCase, seit Bestand
    },
    "lastError": null, // string|null, required, camelCase, seit Bestand
    "program_format": null // object|null, null solange manager.state nicht "running" ist, seit Hochformat (ADR-0007)
  },
  "engine": null, // object|null, required, null ohne laufenden Helper
  "recording": null, // object|null, required
  "call": { "active": false, "call_id": null }, // object, required
  "content_source": { "video": null, "browser": null }, // object, required in Stage 2
  "camera_permission_status": null, // string|null, required in Stage 2
  "program_format": null, // object|null, wie manager.program_format, seit Hochformat (ADR-0007)
  "continuity": { "helper_process": { "starts": 1, "exits": { "stopped": 1, "crashed": 0, "control_channel_lost": 0, "start_failed": 0 } } } // object, optional fuer aeltere Clients, seit Dez 2026, volatil; auch ohne laufenden Helper
}
```

### Stand unbekannt (`engine_stale`)

Die Engine laeuft (`manager.state: "running"`), aber der Helper liess sich fuer
diesen Snapshot nicht lesen: eine Anfrage lief in den Timeout, der Helper war
noch mit einem laengeren Befehl beschaeftigt, oder der Control-Channel war
kurz weg. Bis Dez 2026 meldete die Bridge dann `engine: null` und
`recording: null`. Clients lasen das als "keine Kamera".

Jetzt gilt:

```jsonc
{
  "manager": { "state": "running" /* ... */ }, // aktuell, nicht aus dem letzten Snapshot
  "engine_stale": true, // der Helper wurde fuer diesen Snapshot nicht gelesen
  "engineError": "Meeting helper request timed out after 5000ms", // string, camelCase, nur bei engine_stale: true
  "engine": { "camera_running": true /* ... */ }, // letzter gelesener Stand; sonst null, siehe unten
  "framebus": {}, // letzter gelesener Stand
  "keyer": {}, // letzter gelesener Stand
  "recording": { "active": true /* ... */ }, // letzter gelesener Stand; sonst null
  "virtualCamera": {}, // letzter gelesener Stand
  "camera_permission_status": "authorized" // letzter gelesener Stand
}
```

- `engine_stale: true` deckt genau die Helper-Abschnitte: `engine`, `framebus`,
  `keyer`, `recording`, `virtualCamera`, `camera_permission_status`
  (`MeetingHelperSectionsT`). Alles andere (`manager`, `call`,
  `content_source`, `program_format`, top-level `continuity`) ist
  Bridge-Zustand und aktuell.
- Die Abschnitte sind die des letzten gelungenen Lesens dieses Engine-Laufs.
  Zaehler und Alter darin (`rendered_frames`, `last_frame_age_ms`,
  `elapsed_seconds`, `engine.continuity`) stehen still.
- Die Bridge haelt sie nur, solange sie von keiner Aenderung weiss. Ein
  gelungener Befehl mit Status-Push verwirft sie sofort, ein Kamera- oder
  Bildschirm-Ereignis des Helpers auch. Scheitert das Lesen danach, ist der
  Snapshot leer (`engine: null`, `recording: null`), `engine_stale` ist
  `true`. Der Stand von vor einem solchen Befehl gilt so nicht als letzter
  Stand.
- Nicht verworfen werden sie von einem Befehl, der fehlschlaegt oder in den
  Timeout laeuft, und von einem Befehl ohne eigenen Status-Push (z. B.
  `meeting_camera_auto_director`).
- Sie werden hoechstens 15 s gehalten (`ENGINE_STALE_HOLD_MS`), gezaehlt ab
  dem ersten gescheiterten Lesen. Das Lesen wartet in derselben Schlange wie
  die Befehle. Nach einem langen Befehl (Timeout bis 25 s) scheitert es
  deshalb erst spaet. Der gemeldete Stand ist dann aelter als 15 s.
- Nach den 15 s, und solange ein Engine-Lauf noch nie gelesen wurde, sind die
  Abschnitte leer. `engine_stale` bleibt `true`. Antwortet der Helper gar
  nicht, liegen zwischen zwei gescheiterten Snapshots rund 20 s unter macOS
  (vier Anfragen nacheinander mit je 5 s Timeout) und 25 s unter Windows
  (fuenf Anfragen). Dann traegt nur der erste die Abschnitte.
- Die Grenze schuetzt Clients, die `engine_stale` nicht lesen: sie zeigen nie
  lange einen vergangenen Stand als aktuell. Nach fuenf Verbindungsfehlern oder
  Zeitueberschreitungen in Folge beendet die Bridge den Helper ohnehin und
  startet ihn neu (`meeting_error` `helper_control_channel_lost`). Helfen die
  schnellen Neustarts nicht, meldet sie einmal `meeting_error`
  `helper_restart_exhausted` und versucht es danach in groesserem Abstand ohne
  Ende weiter. Waehrenddessen ist `manager.state` `error` oder `starting`;
  `stopped` steht dort nur nach einem Stopp. Endet der Prozess eines frueheren
  Starts verspaetet, aendert das den Stand nicht.
  Die Uebergaenge stehen in `meeting-helper-lifecycle.ts`.
- Ein Client behandelt `engine_stale: true` als "unbekannt": nichts
  umschalten, nichts neu starten, auf den naechsten Snapshot warten. Aus
  `engine: null` darf er nur bei `engine_stale: false` auf "keine Engine"
  schliessen.
- `engine_stale` steht in jedem Snapshot, auch als `false`. Ein Client, der
  Snapshots feldweise zusammenfuehrt, behaelt so nie ein altes `true`.
  `engineError` steht nur bei `true`.
- Stoppt oder endet die Engine, waehrend sie gelesen wird, meldet der
  Snapshot den neuen Stand (`manager.state` `stopped` oder `error`,
  `engine: null`, `engine_stale: false`). Nach `engine_exited` publiziert die
  Bridge aus diesem Lauf keinen Snapshot mit `running` mehr.
- Unbekannt ist nicht gestoppt. Bei `engine_stale: true` bleiben die
  REC-Taste des Stream Decks und das Session-Log, wie sie waren, auch wenn
  der Snapshot leer ist. Erst ein gelesener Stand oder das Ende der Engine
  (`engine_stale: false`) aendert sie. Folge: scheitert das Lesen direkt nach
  einem gelungenen Aufnahme-Stopp, leuchtet die REC-Taste bis zum naechsten
  gelesenen Stand weiter.
- Der Aufnahme-Upload wertet einen Snapshot mit `engineError` weiter nicht
  als beendete Aufnahme.

## `engine.program` Summary

`engine.program` ist nur die kleine, sync-faehige Projektion fuer Buttons,
Auswahlzustand und Geometrie. Pro Sektion enthaelt sie exakt:

| Sektion | Keys |
| --- | --- |
| `media_layer` | `enabled`, `mode`, `page`, `page_count`, `asset_id`, `source`, `template_id`, `render_status`, `x`, `y`, `width`, `height`, `rotation`, `rotation_x`, `rotation_y` |
| `camera_render` | `enabled`, `mirror` |
| `speaker_layout` | `enabled`, `layout`, `scale` |
| `cornerbug` | `enabled`, `has_image`, `x`, `y`, `size`, `logo_asset_id` |
| `graphics` | `enabled`, `graphic_id`, `template`, `source`, `handoff_target` |

Bewusst nicht enthalten sind Rohdaten wie `image_data_url`, `image_url`,
`rendered_page_path` oder Base64-Bloecke. Grund: `meeting_status` wird
regelmaessig ueber Relay publiziert und darf weder gross noch sensibel werden.
Wer die Rohsektion braucht, ruft `program.get` bzw. `meeting_program_get` fuer
die jeweilige Sektion auf.

## `content_source`

`content_source` beschreibt zwei unabhaengige interne Meeting-Content-Slots:
`video` fuer `meeting-content-video` und `browser` fuer
`meeting-browser-source`. Beide liegen auf der Meeting-Back-Plane und werden
nicht ueber `graphics_status.activePresets` gemeldet.

Die Geometrie-Defaults fuer beide Slots sind `mode: "pip"`, `x: 0.6`,
`y: 0.6`, `width: 0.35`, `height: 0.35`, `rotation: 0`, `rotation_x: 0`,
`rotation_y: 0`. `updated_at` ist volatil und zaehlt nicht als stabile
Statusaenderung. Beim Snapshot reconciled die Bridge gegen die Meeting-Back-
Plane: wurde der interne Layer entfernt, wird der Slot auf `null` gesetzt. Die
Browser-`url` wird publiziert, damit Clients den Zustand spiegeln koennen, sie
darf aber nie in Logs oder Fehlermeldungen interpoliert werden.

## Publish-Kadenz

Die Bridge pollt den Helper alle `STATUS_POLL_INTERVAL_MS` = 2000 ms mit
`reason: "status_poll"`. Eine stabile Projektion entscheidet, ob daraus ein
Relay-Event wird:

- Forced Publish gewinnt immer.
- Wenn `recording.active === true`, wird jeder Poll publiziert, damit
  `elapsed_seconds` und `video_frames` live bleiben.
- Jede Aenderung der stabilen Projektion wird sofort publiziert.
- Nur Counter-/Metric-Aenderungen werden auf
  `STATUS_METRICS_PUBLISH_INTERVAL_MS` = 6000 ms gedrosselt.
- Unveraenderte Snapshots werden nicht publiziert.
- `engine_stale` und `engineError` gehoeren zur stabilen Projektion: der
  Wechsel auf "unbekannt" und zurueck wird sofort publiziert. Waehrend
  "unbekannt" gilt weiter der 6-s-Takt.

Volatile Keys auf beliebiger Tiefe sind `rendered_frames`, `reused_frames`,
`published_preview_frames`, `written_framebus_frames`, `inference_ms`,
`elapsed_seconds`, `video_frames`, `audio_samples_written`,
`audio_samples_dropped`, `updated_at`, `captured_frames`, `program_dirty`,
`graphics_dirty`, `frames` und `last_frame_age_ms` (`engine.cameras_open`),
`age_ms` und `run_ms` (`engine.camera_opens`), `helper_events` und `continuity`; zusaetzlich wird `keyer.status.metrics` aus der
stabilen Projektion entfernt. Bis Dez 2026 fehlten `frames`, `last_frame_age_ms`
und `helper_events`: unter macOS mit offener Kamera und unter Windows immer ging
jeder Poll als Event hinaus.

Die 6000 ms sind ein Vertrag mit der WebApp. `lib/meeting/meeting-status-liveness.ts`
spiegelt den Wert (`MEETING_STATUS_PUBLISH_INTERVAL_MS`), liest nach 12 s ohne
Status den Stand neu und baut nach 24 s den Socket neu auf. Ein Test in
`status-publish-policy.test.ts` haelt den Wert fest. Er darf nur zusammen mit der
WebApp steigen.

`requestStatusPublish(reason)` sammelt Forced-Reasons in einem festen
`STATUS_PUBLISH_COALESCE_MS` = 120-ms-Fenster. Reasons werden per `+`
verbunden, doppelte Reasons dedupliziert, und Forced-Publishes werden
serialisiert.

Belegte Forced-/Edge-Reasons:

- Lifecycle: `engine_started`, `engine_stopped`, `engine_exited`,
  `engine_restarted`, `engine_restored_on_start` (Sitzung beim Bridge-Start
  wiederhergestellt).
- Camera-Health: `camera_stalled`, `camera_recovered`,
  `camera_reopen_scheduled`, `camera_reopen_success`,
  `camera_reopen_failure`, `camera_capture_error`, `camera_open_failure`,
  `camera_runtime_error`, `camera_disconnected`, `camera_connected`,
  `camera_interrupted`, `camera_resumed`, `camera_program_switched`,
  `camera_program_switch_pending`, `camera_first_frame_timeout`,
  `camera_program_switch_cancelled` (ADR-0012;
  unter macOS ueber
  `engine.helper_events` statt stdout). `camera_runtime_error`,
  `camera_disconnected` und `camera_first_frame_timeout` loesen zusaetzlich je
  einen `meeting_error` mit demselben Code aus, `camera_stalled` (ohne
  `event: "reopen"`) ebenso. Dessen Text verspricht eine Wiederherstellung nur,
  wenn das Event `recovery: true` traegt (oder das Feld fehlt, aeltere Helper);
  mit `recovery: false` (Wiederherstellung aus) lautet er "Camera stopped
  delivering frames; restart the camera if it does not come back.".
- Kamera-Kommandos: `camera_select`, `camera_start`, `camera_stop`,
  `camera_program_select`, `camera_open_set`, `camera_pip_set`;
  `camera_open_pending`, sobald der Helper ein Oeffnen als Auftrag angenommen
  hat (seit Dez 2026, macOS); `camera_restored`, wenn die Bridge die Kamera
  in einem laufenden Helper wieder geoeffnet hat.
- Kamera-Permission: `camera_permission_preflight`,
  `camera_permission_completed`.
- Screen: `screen_start`, `screen_stop`, `screen_pick`,
  `screen_capture_started`, `screen_capture_stopped`,
  `screen_capture_source_changed`, `screen_capture_picker`,
  `screen_capture_error`.
- Recording: `recording_changed` fuer Start/Stop/Toggle.
- Content: `content_video_set`, `browser_source_set`.
- Keyer/Program/VCam: `keyer_configure`, `keyer_reset`, `program_update`,
  `vcam_auto_armed`, `vcam_start`, `vcam_stop`.

`vcam_client_edge` wird edge-triggered bei VCam-Client Connect/Disconnect
publiziert, aber nicht forced; es nutzt die normale Publish-Policy.

## Multi-Client-Semantik

`program.update` ist Last-Writer-Wins pro Sektion. Es gibt keinen Actor und
keine Revision pro Client. `program_revision` ist monoton, aber kein reiner
Programmzaehler: er dient als Trigger-Revision fuer Programm-, Preview-, VCam-,
Kamera- und Keyer-Ereignisse. Settle-/Echo-Fenster gehoeren deshalb in die
WebApp.

`graphics_status` bleibt der Kanal fuer Meeting-Preset-Spiegelung. Sein
`source` ist `studio`, `meeting-back` oder `meeting-front`; `activePresets`
enthaelt die per `reportPresetId` gemeldeten Presets. Video-/Browser-Content
kommt dagegen ueber `meeting_status.content_source`, nicht ueber
`graphics_status`.

## Keyer-Hintergruende

`keyer.settings` enthaelt in Stage 2 die Hintergrund-Identitaet:
`background_asset_id`, `background_template_id` und `background_image_set`.
Der lokale `background_image_path` wird nie publiziert. Die IDs sind
Identity-Metadaten und nicht Teil der Keyer-Signatur; eine reine ID-Aenderung
loest keinen Keyer-Reset aus. `keyer.configure` behandelt
`background_image_path`, `background_asset_id` und `background_template_id`
presence-guarded: fehlt ein Feld, bleibt der aktuelle Wert erhalten.

`background_image_path` ist UTF-8; der Helper oeffnet die Datei ueber die
UTF-8-Pfadhelfer (auch bei Windows-Benutzernamen mit Umlaut) und meldet das
Ergebnis als Helper-Event in `meeting-helper-events.log`, nicht im
`meeting_status`: `background_image_loaded` einmal pro erfolgreichem Laden,
`background_image_load_failed` (`stage` `open`|`decode`, `errno`) genau
einmal pro Pfad, solange das Laden fehlschlaegt (Retry mit Backoff 400 ms *
2^n, max. 2 s). Das Feld `path` enthaelt dabei nur den Dateinamen
(Basename), nie das Verzeichnis - der volle Pfad liegt unter userData und
enthaelt den Windows-Benutzernamen. Details: `meeting-keyer-windows.md`, Abschnitt "Paths And
Encoding".

### Hintergrundbild nur mit Keying

Regel (Klicktest 2026-11-22): Bei Keying aus ist das Hintergrundbild nie im
Programm zu sehen, auch nicht fuer einzelne Bilder.

Das Hintergrundbild ist die unterste Ebene des Compositors. Bisher wurde es
immer gezeichnet; bei Keying aus verdeckte es nur die ungekeyte Kamera, die
das ganze Bild fuellt. Ohne Kamerabild (erste Bilder nach einem Engine-Start,
bevor die Kamera liefert; Kamerawechsel; Kamera-Ebene aus) war der Hintergrund
deshalb das ganze Programmbild, in Vorschau, virtueller Kamera und Aufnahme.
Die WebApp sendet die Auswahl mit jedem `keyer.configure`, auch mit
`enabled: false` (Engine-up-Reassert nach jedem Neustart); seit Keying in der
WebApp standardmaessig aus ist, ist das der Normalfall.

Jetzt entscheidet der Compositor an einer Stelle
(`selectVisibleBackgroundImage` in `compose/background_image_cache.h`,
genutzt vom GPU-Plan und vom CPU-Pfad ueber `visibleBackgroundImage`): bei
`keyerEnabled == false` wird kein Hintergrundbild gezeichnet. Unveraendert:

- `keyer.configure` speichert `background_image_path` weiter unabhaengig von
  `enabled`, und `keyer.get` meldet die Identitaet weiter zurueck. Keying
  einschalten zeigt den Hintergrund ohne neues Configure.
- Das Bild wird weiter beim ersten Composite nach dem Configure geladen, auch
  bei Keying aus (kein Decode im ersten gekeyten Bild).
  `background_image_loaded` heisst also "geladen", nicht "gezeigt".
- Keying aus und kein Kamerabild zeigt die Fuellflaeche (`background_mode`)
  statt des Hintergrundbilds.
- Die hintere Grafik-Flaeche (`bfy-meet-gfx-back`) wird bei Keying aus NICHT
  ausgeblendet. Sie traegt neben Hintergrund-Templates auch Inhalts-Templates
  und Folien (`resolveMeetingGraphicsPlane`), die ohne Keying sichtbar sein
  muessen (Folien ohne Kamera, Multi-Kamera mit Kamera-PiP); der Helper kann die
  Ebenen dieser Flaeche nicht unterscheiden. Ob ein Hintergrund-TEMPLATE bei
  Keying aus zu sehen ist, entscheidet deshalb die WebApp: sie sendet die Ebene
  `meeting-background-template` im Meeting-Modus nur bei Keying an und entfernt
  sie beim Ausschalten (`webapp:docs/meeting/recording-format.md`, also im Webapp-Repo, "Ohne
  Keying kein Hintergrund"). Ein Client, der die Ebene bei Keying aus trotzdem
  sendet, bekommt sie gezeichnet.

Tests: `background_image_cache_test` (Auswahl bei Keying aus/an, Cache-Slot
bleibt unberuehrt) und, nur macOS, `compositor_background_render_test`: rendert
Programmbilder ohne Kamerabild ueber das produktive `renderProgramFrame` und
erwartet bei Keying aus genau die Fuellflaeche, bei Keying an das Bild. ctest
faehrt ihn zweimal, mit Metal (GPU-Plan) und als
`compositor_background_render_cpu_test` mit
`BROADIFY_MEETING_GPU_COMPOSITOR=0` (CPU-Pfad); auf einem Mac ohne Metal
laufen beide ueber den CPU-Pfad. Der D3D11-Pfad (Windows) teilt denselben
GPU-Plan, hat aber keinen eigenen Render-Test. Der Klicktest mit neu gebautem
Helper steht in der WebApp-Doku (Punkt 28).

## Aufnahme-Upload (ADR-0011)

Fertige H.264- und HEVC-Aufnahmen laedt die Bridge nach dem Stopp im
Hintergrund zur Plattform hoch (Ablauf, Warteschlange, Fehlercodes:
[meeting-recording.md](./meeting-recording.md), Abschnitt Upload to the
platform). Der Upload laeuft auch weiter, wenn der Helper gestoppt ist und
kein `meeting_status` mehr kommt; sein Zustand steht deshalb **nicht** in
`MeetingStatusT`, sondern in einem eigenen Event und im Ergebnis des
Konfigurationsbefehls.

### Faehigkeit

`capabilities.meeting.recording_upload` (`get_status`): `true`, wenn die
Bridge hochladen kann (Uploader vorhanden, Plattform-Adresse konfiguriert,
Bridge-ID und damit Signier-Identitaet vorhanden). Fehlt das Feld (aeltere
Bridge) oder ist es `false`, sendet die Web-App
`meeting_recording_upload_configure` nicht und zeigt den Schalter deaktiviert.
`recording.upload_copy` ist ein anderes Feld und bleibt `false`.

### Befehl `meeting_recording_upload_configure`

Payload strikt `{ "enabled": boolean }`; jeder weitere Schluessel wird
abgelehnt (`Invalid payload for meeting_recording_upload_configure`). Der
Befehl kann weder URL noch Pfad tragen; die Plattform-Adresse kennt die Bridge
nur aus ihrer eigenen Konfiguration. Idempotent, Policy `fast` (12 s Relay /
8 s lokal), braucht keinen laufenden Helper.

- `enabled` ist ein Hinweis, keine Berechtigung: die Plattform entscheidet bei
  jedem Upload-Beginn (Entitlement, Einwilligung, Monatsgrenzen). Solange der
  Hinweis `false` ist (Standard, auch nach einer Neuinstallation), reiht die
  Bridge nichts ein und spricht die Plattform nicht an.
- Die Web-App sendet den Befehl bei jedem Bridge-Connect und bei jeder
  Aenderung der Einstellung oder des Entitlements, **auch mit `false`**. Die
  Bridge speichert den Wert (`<userData>/recording-upload/settings.json`).
- `false` stoppt neues Einreihen; bereits eingereihte Uploads laufen auf der
  Bridge weiter. Ob sie fertig werden, entscheidet die Plattform bei ihrem
  naechsten Upload-Beginn (`upload_not_enabled` beendet die Aufgabe als
  `cancelled`).
- Ergebnis: `{ "upload": MeetingRecordingUploadStatusT }`. Auf einer Bridge
  ohne Upload-Faehigkeit: `{ enabled: false, available: false, tasks: [],
  last_skipped: null }`.

### Event `recording_upload_status`

```jsonc
{
  "type": "bridge_event",
  "bridgeId": "<bridge-id>",
  "event": "recording_upload_status",
  "data": {
    "at": 1712345678123, // number, Unix ms
    "upload": {
      "enabled": true, // boolean, zuletzt gesetzter Hinweis
      "available": true, // boolean, wie capabilities.meeting.recording_upload
      "tasks": [ // neueste zuerst, hoechstens 20; beendete Aufgaben bleiben 7 Tage sichtbar
        {
          "id": "<uuid>", // Bridge-ID der Aufgabe (client_recording_id der Plattform)
          "recording_id": "<uuid>", // string|null, ID der Aufnahme auf der Plattform, ab dem ersten angenommenen Beginn
          "file_name": "Broadify-Meeting-2026-11-22-10-15-00.mp4", // nur der Basename, nie der Pfad
          "state": "uploading", // "queued" | "hashing" | "uploading" | "completing" | "done" | "failed" | "cancelled"
          "size_bytes": 1288490188,
          "bytes_uploaded": 402653184,
          "attempts": 0, // Fehlversuche in Folge ohne Byte-Fortschritt (auch solche ohne Netz; nur beantwortete zaehlen gegen das Limit)
          "next_attempt_at": null, // number|null, Unix ms des naechsten Versuchs, solange die Aufgabe wartet
          "error_code": null, // string|null; bei wartenden Aufgaben der letzte Fehler, bei failed/cancelled der Grund
          "updated_at": 1712345678000
        }
      ],
      "last_skipped": null // { file_name, at, reason } | null; reason: "prores_master_local" | "recording_failed" | "file_missing" | "file_incomplete"
    }
  },
  "timestamp": 1712345678124
}
```

- Gesendet bei jedem Zustandswechsel einer Aufgabe, bei jeder Aenderung des
  Hinweises und bei einer uebersprungenen Aufnahme; waehrend Bytes fliessen
  hoechstens alle 2 s.
- `bytes_uploaded` ist waehrend eines Teilstuecks ein Live-Wert (an den Socket
  uebergebene Bytes) und kann nach einem Abbruch auf den vom Server
  bestaetigten Stand zurueckfallen. Quelle der Wahrheit fuer den Eingang der
  Web-App ist die Datenbankzeile der Plattform; das Event ist eine
  Live-Ueberlagerung, verknuepft ueber `recording_id`.
- `last_skipped` gilt fuer den laufenden Bridge-Prozess (nicht gespeichert)
  und wird nur gesetzt, wenn der Upload eingeschaltet ist.
- Kein Feld traegt einen lokalen Pfad, eine URL oder ein Token.
- Gesendet wird nur bei verbundenem Relay. Es gibt keinen Resync-Snapshot:
  nach einem Reconnect liefert der Konfigurationsbefehl den aktuellen Stand.
- `error_code` beendeter Aufgaben, die die Bridge selbst vergibt:
  `upload_retries_exhausted`, `upload_restarts_exhausted`, `upload_expired`,
  `file_missing`, `file_changed`, `recording_too_large`,
  `codec_not_uploadable`,
  `storage_http_<status>`, `invalid_request`; sonst der Code der Plattform.
  Bei wartenden Aufgaben: `network_error`, `platform_http_<status>`,
  `storage_http_<status>`, `platform_response_invalid`, `file_unavailable`.

Kompatibilitaet: alte Bridge + neue Web-App: Faehigkeit fehlt, Befehl wird nie
gesendet. Neue Bridge + alte Web-App: der Hinweis kommt nie an, nichts wird
hochgeladen; das unbekannte Event wird ignoriert.

## Kompatibilitaet

Aeltere WebApps ignorieren unbekannte Keys. Neuere WebApps muessen alle
Stage-2-Felder optional behandeln, insbesondere `content_source`,
`camera_permission_status`, `engine.screen_capture`,
`engine.program.media_layer.source`, `engine.program.*`-Erweiterungen und die
Keyer-Hintergrund-IDs.

`engine_stale` (Dez 2026):

- Aeltere Web-App, neue Bridge: die Web-App prueft den Status nicht gegen ein
  Schema, sie uebernimmt das Objekt und liest einzelne Felder. `engine_stale`
  liest sie nicht. Bei einem Lesefehler sieht sie den letzten Stand statt
  `engine: null`, hoechstens 15 s ab dem ersten Lesefehler; danach
  `engine: null` wie bisher. Sie spiegelt `engine.program` in ihre Schalter.
  Darum meldet die Bridge nach einem gelungenen Befehl mit Status-Push nicht
  den Stand davor: scheitert das Lesen dann, sieht die Web-App `engine: null`
  wie bisher.
- Neue Web-App, aeltere Bridge: das Feld fehlt. `engine: null` bei
  `manager.state: "running"` mit `engineError` ist dort derselbe Fall
  ("unbekannt").
- Es gibt keine Sequenznummer. Die Reihenfolge der Snapshots bleibt die
  Bridge-Zeit `at` des Events.

Die Payloads, die die Web-App heute fuer die `meeting_*`-Commands sendet,
stehen in
`apps/bridge/src/services/meeting/fixtures/web-meeting-command-payloads.json`.
Ein Jest-Test prueft jede davon gegen das Schema, das der Command-Handler
wirklich anwendet. Schlaegt er fehl, wuerde die Bridge eine ausgelieferte
Web-App ablehnen: dann das Schema aendern, nicht die Datei.

Quellen fuer die belegten Keys: `meeting-status-types.ts`, `meeting-content-source-state.ts`,
`meeting-helper-manager.ts`, `meeting-command-handler.ts`,
`status-publish-policy.ts`, `relay-client.ts` und der native
`apps/bridge/native/meeting-helper/src/control/control_server.cpp`.
