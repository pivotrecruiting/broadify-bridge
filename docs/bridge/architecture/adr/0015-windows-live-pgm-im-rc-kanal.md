# ADR-0015: Windows-Live-Programm im RC-Kanal an

- Status: akzeptiert
- Datum: 2026-12-21
- Nachfolge für ADR-0009, Punkt 8 („Zwei Schalter, beide standardmäßig aus“): gilt jetzt für stabile Builds und
  Entwicklungsläufe; RC-Builds siehe unten.

## Kontext
Das Live-Programm unter Windows (ADR-0009, Einheiten D0–D10) ist seit 2026-11-20 auf `dev` gebaut, aber in keinem
Release enthalten:

- Der Build-Schalter `BROADIFY_PGM_WINDOWS` wird in keinem Release gesetzt.
- Der Laufzeit-Schalter `BRIDGE_PGM_WINDOWS` ist aus.
- Freigeben sollte eine eigene Entscheidung nach der Sitzung am Gerät sein (ADR-0009, Punkt 8). Für diese Sitzung war
  ein Wegwerf-Build aus der Test-Pipeline vorgesehen, dazu eine `.env` von Hand.

Am 2026-12-21 testete der Product Owner die RC v0.27.3-rc.33 unter Windows. Das Fenster des Live-Programms meldete
nur „auf diesem Betriebssystem noch nicht verfügbar“.

Seine Vorgaben:
- „richtig, sauber und nachhaltig“;
- die Prüfung am Gerät läuft wie jede andere über eine normale RC („normalerweise immer eine RC schneiden“), ohne
  Sonder-Build und ohne Handarbeit am Rechner.

Der RC-Kanal ist intern: Kunden bekommen ihn nicht. Er ist der Ort, an dem neue Teile am Gerät geprüft werden.

## Entscheidung
1. **RC-Builds für Windows bauen das Live-Programm ein.**
   - `release.yml` setzt den Build-Schalter im Schritt, der den Kanal bestimmt, für den Rest des Windows-Jobs eines
     RC-Tags: `BROADIFY_PGM_WINDOWS=1` über `$GITHUB_ENV`.
   - Damit gelten für diese Builds dieselben Regeln wie für jeden Build mit Schalter: Paket, Signatur, VC-Runtime,
     Abhängigkeits- und Artefaktprüfung, Smoke-Tests mit `--probe` (ADR-0009, D10).
   - Stabile Builds setzen den Schalter nie.
2. **Die Bridge eines RC-Builds schaltet es selbst ein.**
   - Ohne `BRIDGE_PGM_WINDOWS` entscheidet unter Windows der Kanal: `BROADIFY_UPDATER_CHANNEL=rc` heißt an.
   - Diesen Wert schreibt `release.yml` in die gepackte `.env`. Er ist release-verwaltet und gewinnt immer gegen
     `userData/.env` (`env-loader.ts`).
   - Er wird nicht über den Seed-Kopiervorgang in `userData/.env` festgeschrieben, weil der Lader ihn bei jedem Start
     aus dem Paket nimmt. Ein späteres RC ohne Live-Programm schaltet es also wieder ab.
3. **Ein Rechner kann es weiter selbst entscheiden.**
   - `BRIDGE_PGM_WINDOWS=1|true|on` schaltet an, `0|false|off|no` schaltet ab, auf diesem Rechner, gleich welcher
     Kanal.
   - Der Notaus `BRIDGE_PGM_PREVIEW=0` gilt wie bisher.
4. **Die Regeln bleiben im Vertragstest.**
   - `scripts/pgm-helper-windows-release-contract.test.cjs` lässt in `release.yml` genau diese eine Form zu: die
     RC-Bedingung im Kanal-Schritt, als zweiter Schritt des Jobs.
   - Jede andere Form oder Stelle bricht jedes Release, ebenso dieselbe Zeile für den stabilen Kanal.
   - Für `test-release.yml` gilt die Regel des Opt-in-Builds unverändert.

## Alternativen
- **Weiter aus, Prüfung über den Wegwerf-Build (Weg C).** Verworfen:
  - Das ist ein zweiter Weg neben der RC, mit eigener `.env` am Rechner und abgeschaltetem Update.
  - Der Installer hat keinen ATEM-USB-Helfer.
  - Der Product Owner will denselben Weg wie für alles andere.
- **Laufzeit-Schalter über die gepackte `.env` (`BRIDGE_PGM_WINDOWS=1` im RC-Paket).** Verworfen:
  - Der Lader kopiert die gepackte `.env` beim ersten Start nach `userData`. Der Wert bliebe dort stehen, auch wenn ein
    späteres RC das Live-Programm nicht mehr enthält.
  - Der Kanal ist ohnehin release-verwaltet.
- **Für stabile Builds gleich mit freigeben.** Verworfen: Das Live-Programm unter Windows lief noch auf keinem Gerät.
  Die Voraussetzungen aus der Windows-Doku („Ausstieg: Entscheidungen nach der Sitzung“, Punkt 1) gelten für den
  stabilen Kanal weiter.

## Folgen
- Die nächste RC (v0.27.3-rc.34) enthält unter Windows `pgm-helper.exe` und den Meeting-`ProgramStream`.
- Die Bridge meldet dort `capabilities.live_program.supported`, `meeting_preview` und `audio` als `true` und
  `recording` als `false`.
- Die Web-App zeigt damit die normale Kachel (Web-PR #375 blendet die Aufnahme-Knöpfe aus).
- Der erste Windows-Release-Build mit Schalter ist zugleich die erste Probe von `dist:win` mit Live-Programm im
  Release-Workflow. Vorab lief dieselbe Kette einmal im Test-Workflow (`test-release/pgm-windows`).
- Die Sitzung am Gerät (Ablaufbuch in `docs/bridge/features/pgm-live-preview-windows.md`) läuft mit der RC.
- Stabile Windows-Builds bleiben bytegleich zu vorher.
- Freigabe für den stabilen Kanal: eigenes ADR nach der Sitzung.
