# Virtuelle Kamera auf macOS (BroadifyVCam)

Endnutzer- und Support-Dokumentation für die macOS-Virtual-Camera. Entwickler-Details stehen in `apps/bridge/native/vcam-helper/README.md` und `docs/bridge/dev/vcam-local-commands.md`.

## Wie die Installation funktioniert

- `BroadifyVCam.app` wird **mit der Bridge ausgeliefert** (in den App-Ressourcen) und beim ersten Start der virtuellen Kamera automatisch nach `/Applications/BroadifyVCam.app` installiert.
- Der Installationspfad der Bridge entfernt dabei das Gatekeeper-Quarantäne-Attribut und repariert es auch bei Bestandsinstallationen selbst (Self-Heal beim Start der virtuellen Kamera).
- Seit Build 20 ersetzt die Bridge beim Engine-Start eine ältere aktive Extension automatisch, wenn die installierte App einen neueren Build enthält. Während des macOS-Replacements können kurz zwei `com.broadify.vcam.extension`-Zeilen in `systemextensionsctl list` stehen.
- **Niemals** `BroadifyVCam.app` direkt aus einem DMG, dem Downloads-Ordner oder per „Paketinhalt zeigen" aus der Bridge-App starten. macOS führt quarantänierte Apps App-Transloziert aus einem zufälligen, schreibgeschützten Pfad aus — die Aktivierung der Kamera-Erweiterung schlägt dann immer fehl.
- Nach der Aktivierung muss die Erweiterung einmalig freigegeben werden: **Systemeinstellungen → Allgemein → Anmeldeobjekte & Erweiterungen → Kamera-Erweiterungen → broadify Virtual Camera**. Bei einem Extension-Upgrade kann macOS diese Freigabe erneut verlangen.
- Die Kamera meldet Meeting-Apps fest `1920x1080` BGRA bei 30 fps, passend zur Programmgeometrie. Es gibt keine Formatliste mit alternativen Auflösungen.
- Läuft das Meeting-Programm im Hochformat (z. B. 1080×1920, ADR-0007), bleibt die Kamera bei `1920x1080`: der Meeting-Helper setzt das Hochkant-Bild mittig mit schwarzen Balken links und rechts ein. Die Erweiterung selbst ist unverändert.
- Läuft das Meeting-Programm in 4K (3840×2160, nur ohne Keying, ADR-0010 Nachtrag „4K nur ohne Keying, macOS"), bleibt die Kamera ebenfalls bei `1920x1080`: die Programmschleife rechnet das Bild einmal exakt 2:1 herunter, bevor es in den Vorschau-Speicher geht, und der Rohbild-Strom meldet im Handshake `1920x1080`. Teams und Zoom sehen also dasselbe wie bei einem 1080p-Programm; die Aufnahme hat die volle Größe. Die Erweiterung ist unverändert.

## Rohbild-Strom: Takt, Port und Bildspeicher

Die Kamera-Erweiterung holt das Programmbild über einen lokalen TCP-Strom vom Meeting-Helper (`GET /stream.rgba` auf dem Frame-Port). Drei Regeln halten das Bild in Teams und Zoom stabil. Die Erweiterung selbst ist dafür unverändert, es ist kein Update der Systemerweiterung nötig.

### Takt bei stehendem Bild: 250 ms

- Die installierte Erweiterung wartet beim Lesen höchstens 1 s. Kommt in dieser Zeit nichts, beendet sie die Verbindung, verwirft ihr Bild und zeigt die graue Karte „kein Signal".
- Ändert sich das Programm nicht (Kamera aus, stehende Folie, hängende Kamera), schickt der Helper das letzte Bild deshalb erneut. Bisher alle 1000 ms. Das war genau die Wartezeit der Erweiterung: ein Rennen ohne Reserve. Bei stehendem Bild konnte die graue Karte aufblitzen.
- Jetzt alle 250 ms (`kRawFrameHeartbeatInterval` in `apps/bridge/native/meeting-helper/src/preview/raw_frame_server.cpp`). Das sind vier Sendungen je Wartezeit.
- Kosten: Die Erweiterung spricht Protokoll v1 und bekommt jedes Mal das ganze Bild. Bei `1920x1080` sind das 8 294 432 Byte je Sendung, also rund 33,2 MB/s über Loopback je verbundenem Client, solange das Bild steht (vorher rund 8,3 MB/s). Läuft das Programm, ändert sich nichts: dann geht ohnehin jedes Bild raus, rund 249 MB/s bei 30 fps.
- Das Keep-alive ohne Bilddaten (40 Byte, Protokoll v2, Anfrage-Header `X-Broadify-Accepts: keepalive-v2`) bleibt, wie es war: nur für Clients, die es anfragen, und nur solange noch kein Bild da ist. Die macOS-Erweiterung fragt es nicht an.
- Grenzen:
  - Ist der Helper beendet (Neustart, Absturz), zeigt die Erweiterung weiter sofort die graue Karte, bis der Strom wieder da ist.
  - Kann der Helper selbst länger als etwa 750 ms nichts senden (sein Sende-Thread wartet auf eine Sperre), läuft die Wartezeit der Erweiterung trotzdem ab.
  - Ein v1-Client bekommt nichts, solange es noch gar kein Bild gibt.
  - Das Halten des letzten Bilds in der Erweiterung kommt erst mit einem Update der Erweiterung.

### Frame-Port: belegt heißt erst einmal warten

- Nach einem Neustart kann der Vorgänger den Port noch einen Moment halten. Bisher gab der Helper nach einem Versuch auf. Die Engine lief dann, die Kamera blieb den ganzen Lauf grau.
- Jetzt versucht er es 3 s lang alle 100 ms. Der erste Fehlversuch steht einmal als `meeting_vcam_raw` mit `event:"bind_retry"` in den Helper-Events. Erst danach meldet er `vcam_raw_bind_failed`.
- Die `ready`-Zeile des Helpers kommt erst, wenn der Port gebunden oder aufgegeben ist. Die Bridge bricht einen Engine-Start mit `vcam_raw_bind_failed` nur ab, wenn der Fehler vor `ready` kommt (Start ohne LaunchServices: Windows, Entwicklung). Der Steuerkanal antwortet in dieser Zeit schon.
- Unverändert: Startet die Bridge den Helper über LaunchServices (ausgelieferte macOS-App), bricht ein endgültig belegter Port den Start nicht ab. Die Engine läuft dann ohne Rohbild-Strom, die Bridge meldet den Fehler `vcam_raw_bind_failed`.
- Ist die virtuelle Kamera in broadify aus, beantwortet der Helper Verbindungsversuche mit `503` (`X-Broadify-Stream: disarmed`) und schließt die Verbindung. Vorher blieb sie im Helper offen: eine je Versuch, alle paar Sekunden, solange Teams oder Zoom die Kamera offen hatten.

### Bildspeicher: das aktuelle Bild oder keines

Virtuelle Kamera, Live-Kachel (WebRTC) und MJPEG-Vorschau lesen denselben Bildspeicher (`PreviewFrameStore`). Er hält das zuletzt gerechnete Programmbild oder nichts. Ein Client, der sich später verbindet, bekommt nie ein Bild, das das Programm schon hinter sich gelassen hat.

- **Virtuelle Kamera aus** (`output.vcam.raw.stop`): Der Speicher bleibt unberührt. Die Live-Kachel verliert kein Bild. Vorher wurde er für alle geleert.
- **Kamera aus** (`camera.stop`): Das Bild mit der Kamera wird sofort aus dem Speicher genommen. Datenschutz geht hier vor Durchgängigkeit. Die Programmschleife rechnet im nächsten Takt das Bild ohne Kamera und legt es ab, auch wenn gerade niemand verbunden ist. Wer sich später verbindet, startet mit diesem Bild. Grenze: Ein Takt, der beim Stopp schon lief, kann sein Bild noch ablegen, wenn gerade jemand mitliest. Der nächste Takt ersetzt es.
- **Niemand liest mit** (Regel der Programmschleife, `PreviewPublishGate` und `settlePreviewStore` in `frame_pipeline_gating.h`):
  - Stehendes Programm (weder Kamera noch Bildschirm noch Grafik laufen): Gerechnet wird nur bei einer Änderung. Dieses Bild wird abgelegt.
  - Laufendes Programm: Es wird nichts kopiert. Das gespeicherte Bild wäre nach einem Takt veraltet, also wird der Speicher geleert. Der nächste Client bekommt sein erstes Bild binnen eines Takts.
- Vorher blieb das letzte Bild liegen, sobald niemand mehr mitlas. Schaltete jemand die virtuelle Kamera Minuten später wieder ein, bekam Teams zuerst dieses alte Bild mit der Person.
- Preis dafür: Bei laufendem Programm kommt das erste Bild eines neuen Clients mit dem nächsten Takt statt sofort. Hängt die Programmschleife in diesem Moment, wartet der Client auf sie; ein altes Bild als Ersatz gibt es nicht mehr. Die MJPEG-Vorschau zeigt bis dahin ihr Platzhalterbild.
- Ein leerer Speicher ist nichts, worauf ein Leser wartet (`PreviewFrameStore::waitForNewFrame`). Der Sende-Thread des Rohbild-Stroms und der Live-Kachel schläft bis zum nächsten abgelegten Bild. Vorher kehrte das Warten bei geleertem Speicher sofort zurück: Der Sende-Thread drehte in einer engen Schleife, bis das nächste Bild kam (Audit OUT-8). Mit der Regel oben wäre das bei jeder ersten Verbindung zu einem laufenden Programm passiert.
- Bei 50 und 60 fps wird jedes zweite Bild abgelegt. Ein zurückgehaltenes Bild geht jetzt im nächsten Takt raus, auch wenn das Programm inzwischen steht. Vorher konnte das Bild ohne Kamera nach `camera.stop` bis zu 1 s auf sich warten lassen (nur mit offener Live-Kachel oder FrameBus-Ausgang).

Tests: `raw_frame_server_test` (Client mit 1 s Lese-Wartezeit über 3 s stehendes Bild, `503` mit geschlossener Verbindung, belegter Port, kein altes Bild für einen späteren Client und kein Drehen bis zum nächsten Bild), `frame_pipeline_gating_test` (Regel der Programmschleife, ihr Schritt mit einem echten Speicher, kein Schlafen auf einem zurückgehaltenen Bild), `control_server_test` (beide Stopp-Wege), `preview_frame_store_test` (Leeren, Warten auf einem leeren Speicher). Die Programmschleife selbst läuft in keinem Test: Dass sie `settlePreviewStore` und `staticTickMayIdle` aufruft, ist nur gelesen und kompiliert.

## Fehlercodes (Bridge-Status `meeting_output_configure` → `data.code`)

| Code | Bedeutung | Lösung |
| --- | --- | --- |
| `helper_app_not_in_applications` | App liegt/läuft nicht unter `/Applications` | App per Finder nach `/Applications` bewegen und von dort starten |
| `helper_app_quarantined` | Quarantäne-Attribut vorhanden → App-Translocation | Virtuelle Kamera erneut starten (Self-Heal); manuell: `xattr -dr com.apple.quarantine /Applications/BroadifyVCam.app` |
| `user_activation_required` | Erweiterung wartet auf Freigabe | In den Systemeinstellungen freigeben (siehe oben) |
| `reboot_required` | Alte Deinstallation hängt in macOS | Mac neu starten, dann erneut aktivieren |
| `helper_app_missing` / `helper_app_invalid` / `helper_app_install_failed` | Bundle fehlt/defekt/Installation fehlgeschlagen | App manuell nach `/Applications` kopieren und öffnen |
| `activation_requested` (Info) | App wurde geöffnet, Freigabe steht aus | Freigabe in den Systemeinstellungen erteilen |

Die Webapp zeigt diese Codes seit dem Translocation-Fix als verständliche Meldungen an (Toast an der Virtual-Camera-Karte bzw. Banner im Go-Live-Flow).

## Der klassische Fehlerfall (Screenshot „code=3")

`Extension request failed: App containing System Extension to be activated must be in /Applications folder. Current location: file:///var/folders/…/AppTranslocation/…` (`OSSystemExtensionErrorDomain code=3`)

Ursache: Die App wurde aus einer quarantänierten Quelle gestartet. Lösung: App schließen, sicherstellen, dass sie unter `/Applications` liegt, Quarantäne entfernen (oder virtuelle Kamera über die Bridge starten — Self-Heal), aus `/Applications` neu starten. Die App selbst zeigt seit v18 in diesem Zustand einen Hinweis mit „Show in Finder" statt des rohen Fehlertexts.

## Schnelldiagnose

```bash
xattr -p com.apple.quarantine /Applications/BroadifyVCam.app  # kein Output = sauber
systemextensionsctl list | grep com.broadify.vcam             # (1.0/20) [activated enabled] = ok
```
