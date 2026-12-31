# Runbook: ATEM am Mac nicht erreichbar (Lokales Netzwerk)

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Symptom
- Die ATEM-Verbindung läuft ins Timeout, ohne Netzwerkfehler im Log.
- Die Bridge ist trotzdem mit der Web-App verbunden, denn das Relay liegt im Internet und braucht die Freigabe nicht.
- Unter Windows verbindet derselbe ATEM im gleichen Netz.

## Ursache
macOS lässt Zugriffe auf Geräte im LAN nur mit Freigabe unter "Lokales Netzwerk" zu. Fehlt sie oder hängt der gespeicherte Eintrag, verwirft macOS den Verkehr zum ATEM (UDP 9910) ohne Fehlermeldung. Canon-XC-Kameras sind genauso betroffen.

Release (`com.broadify.bridge`) und RC (`com.broadify.bridge.rc`) sind für macOS zwei Apps mit je eigener Freigabe. Die technische Zuordnung über die UUID des Hauptprogramms steht in `docs/signing/apple-signing.md`, Abschnitt "Main executable UUID".

## Erstversuch: Freigabe wurde nie erteilt
1. Systemeinstellungen → Datenschutz & Sicherheit → Lokales Netzwerk → Haken bei "Broadify Bridge" setzen (RC: "Broadify Bridge RC").
2. App mit Cmd+Q beenden und neu starten.

## Haken ist gesetzt, ATEM bleibt unerreichbar
1. App mit Cmd+Q vollständig beenden.
2. Im selben Menü den Haken bei "Broadify Bridge" entfernen, gegebenenfalls auch bei "Broadify Bridge RC".
3. Mac neu starten. Den Haken nur zu entfernen reicht manchmal nicht.
4. App starten und den Berechtigungsdialog bestätigen, falls er erscheint.
5. ATEM neu verbinden.

## Abgrenzung
- ATEM Software Control verbindet am selben Mac, Broadify nicht: fast sicher die Freigabe.
- Beide verbinden nicht: Netzwerk prüfen (Subnetz, VLAN, VPN, Firewall).

Fehlermeldungen dazu: `docs/integration/error-catalog.md`, Abschnitte "Engine / ATEM (macOS)" und "Canon XC".
