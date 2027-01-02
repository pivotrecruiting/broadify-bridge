# Bridge Feature – Asset‑Management & Template‑Security

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Diese Doku beschreibt, wie Assets gespeichert und geladen werden, sowie die Sicherheits‑Regeln für HTML/CSS‑Templates.

## Einstiegspunkte
- Asset Registry: `apps/bridge/src/services/graphics/asset-registry.ts`
- Template Sanitizer: `apps/bridge/src/services/graphics/template-sanitizer.ts`
- Template Bindings: `apps/bridge/src/services/graphics/template-bindings.ts`
- Renderer (Asset‑Protocol): `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`

## Asset‑Management
### Speicherung
- Assets werden im Bridge‑UserData‑Verzeichnis gespeichert.
- Struktur: `graphics-assets/` + `assets.json` Manifest.
- Größenlimits:
  - Pro Asset: 10 MB
  - Gesamt: 100 MB. Reicht der Platz nicht, entfernt die Registry die am längsten nicht benutzten Assets (`lastUsedAt` im Manifest, ersatzweise `createdAt`) samt Datei. Assets der Ebenen auf Sendung (Studio und Meeting) und der Grafik, die gerade vorbereitet wird, bleiben immer. Reicht es auch dann nicht, schlägt das Senden fehl und nichts wird gelöscht.

### Asset‑IDs
- `assetId` muss `[a-zA-Z0-9_-]+` matchen.
- Assets werden per `asset://<assetId>` referenziert.

### Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant GM as GraphicsManager
  participant AR as AssetRegistry
  participant R as Renderer

  GM->>AR: storeAsset(asset)
  AR->>AR: write file + update manifest
  GM->>R: setAssets(assetMap)
  R->>R: resolve asset:// via protocol
```

## Template‑Security
### HTML/CSS Regeln
Blockiert werden:
- `<script>` Tags
- Inline‑Event‑Handler (`on*=`)
- `<iframe>`, `<object>`, `<embed>`, `<link>`
- `<base>` Tags (würden jede relative Referenz umschreiben)
- `<meta http-equiv="refresh">` (Navigation weg vom Template; case‑insensitiv, auch ohne Anführungszeichen)
- `javascript:` URLs
- Externe URLs (`http://`, `https://`, `ws://`, `wss://`, `data:`, `file:`, `ftp:`, `blob:`)
- Protokoll‑relative URLs (`//host/...`) in URL‑tragenden Positionen: HTML‑Attribute `src`, `href`, `poster`, `srcset`, `action`, `formaction`, `xlink:href` sowie CSS `url(//…)` (auch mit Whitespace/Quotes). Prosa wie `a // b` oder `content: "//"` in CSS bleibt erlaubt.
- `@import` in CSS und HTML
- `</style>` Sequenzen (Style Breakout)

Die Regeln für `javascript:`, externe URLs, protokoll‑relative URLs und `@import` laufen zusätzlich über die aufgelöste Form der Vorlage, also so, wie der Browser sie liest: Zeichenreferenzen (`&#104;`, `&colon;`) und CSS‑Escapes (`\68`) aufgelöst, Zeilenumbrüche und Tabs entfernt.

Bewusste Ausnahmen vom URL‑Scan (nur diese Formen):
- `xmlns="http://www.w3.org/..."` / `xmlns:*` / `xml:*` Attribute mit w3.org‑Host (Namespace‑Identifier für Inline‑SVG, werden nie geladen).
- `data:image/(png|jpeg|gif|webp|avif);base64,…` (eingebettete Raster‑Logos). `data:text/html` und `data:image/svg+xml` bleiben blockiert. Ab 256 KB eingebetteter Bilddaten gibt es eine Warnung.

### Platzhalter
`{{key}}` wird nur in Textknoten ersetzt, nachdem der Browser die Vorlage gelesen hat (`renderer/placeholder-runtime.ts`, gleich im Offscreen‑Renderer und auf der Browser‑Input‑Seite). Werte erscheinen als Text. In Attributen, Tag‑Namen und `<style>` bleibt `{{key}}` stehen; dafür gibt es `data-bid` und CSS‑Variablen.

### Seitenrichtlinie und Anfragen des Renderers
Beide Seiten tragen eine Content Security Policy mit Nonce (`renderer/page-security.ts`): Es läuft nur das Skript der Seite. Der Renderer filtert zusätzlich jede Anfrage:
- Studio: nur `asset:` und `data:`.
- Meeting‑Ebenen: dazu `https:`, `wss:` und `blob:` für die Browser‑Quelle sowie die Videos der Bridge unter `http://127.0.0.1:<Port>/meeting/media/`.

Weitere Fenster, Navigation und Berechtigungsanfragen (Kamera, Mikrofon usw.) sind abgelehnt.

### Parität Bridge ↔ Webapp
Die Webapp prüft Templates beim Speichern mit einem eigenen Validator (`lib/graphics-template-security.ts` im Repo `broadify-webapp`). Er spiegelt den Bridge‑Sanitizer: Die URL‑Muster (`ws://`, `wss://`, `blob:`, protokoll‑relative URLs), `<base>`, Meta‑Refresh, die Ausnahmen für w3.org‑`xmlns` und `data:image/*;base64` sowie die Prüfreihenfolge sind von dort kopiert. Beide Regelwerke müssen gemeinsam geändert werden. Die Fälle in `template-security-cases.json` liegen in beiden Repos und laufen dort in den Tests; maßgeblich zur Laufzeit ist die Bridge.

Die Bridge‑Fehlermeldungen (`Template HTML contains <base> tags`, `Template HTML contains meta refresh`, `Template contains protocol-relative URLs`, `Template contains external URLs`) werden über den Prepare‑Pfad (`graphics-layer-prepare-service.ts`) als Validation Error zurückgegeben.

### Sanitizing
- CSS‑Block‑Kommentare werden vor Validierung entfernt.
- Template wird vor Rendern validiert.

### Bindings
- Text‑Bindings und CSS‑Variablen werden aus Schema/Defaults abgeleitet.
- `animation` wird in CSS‑Klassen gemappt (siehe `animation-css.ts`).

## Fehlerbilder
- Asset nicht vorhanden → Validation Error (`Missing asset reference`)
- Asset zu groß → Error (10 MB), zu viele Assets auf Sendung → Error (100 MB)
- Template enthält unsichere Tags/URLs → Validation Error

## Relevante Dateien
- `apps/bridge/src/services/graphics/asset-registry.ts`
- `apps/bridge/src/services/graphics/template-sanitizer.ts`
- `apps/bridge/src/services/graphics/template-bindings.ts`
- `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
