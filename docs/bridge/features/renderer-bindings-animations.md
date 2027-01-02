# Bridge Feature – Renderer Bindings & Animations

Stand: 2026-12-31 (gegen Code geprüft, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

## Zweck
Diese Doku beschreibt, wie Template‑Bindings (Text, CSS‑Variablen, Animationen) aus Schema/Values abgeleitet und im Renderer angewendet werden.

## Einstiegspunkte
- Bindings: `apps/bridge/src/services/graphics/template-bindings.ts`
- Renderer: `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
- DOM‑Logik im Renderer (`__applyValues`, Klassen, `data-bid`): `apps/bridge/src/services/graphics/renderer/electron-renderer-dom-runtime.ts`, Layout: `layout-runtime.ts`
- Standard‑Animationen: `apps/bridge/src/services/graphics/renderer/animation-css.ts`

## Bindings – Überblick
Bindings werden aus Schema und Defaults abgeleitet und reduzieren Renderer‑Kosten:
- `cssVariables`: `--<key>` → CSS‑Variable
- `textContent`: Text‑Bindings für `[data-bid="<key>"]`
- `textTypes`: z. B. `list` für List‑Rendering
- `animationClass`: `bfy-anim-*`

## Ablauf (Mermaid)
```mermaid
sequenceDiagram
  participant GM as GraphicsManager
  participant TB as TemplateBindings
  participant R as Renderer

  GM->>TB: deriveTemplateBindings(schema, values)
  TB-->>GM: bindings
  GM->>R: renderLayer/updateValues(values, bindings)
  R->>R: apply bindings (CSS vars, text, animation)
```

## Animationen
- Unterstützte Werte: `ease`, `ease-in`, `ease-out`, `ease-in-out`, `linear`, `slide-up`, `slide-down`, `slide-left`, `slide-right`
- Mapping: `animation` → `bfy-anim-<value>`. Der Präfix trennt die Klassen der Runtime von eigenen `anim-*`‑Klassen der Templates.
- Klassen werden mit `state-enter/state-exit` kombiniert.

## Renderer‑Anwendung
- `window.__applyValues` setzt Template‑HTML und ersetzt danach `{{ }}` in den Textknoten (falls vorhanden)
- Text‑Bindings werden über `data-bid` gesetzt
- CSS‑Variablen werden direkt auf `:root` gesetzt
- Animation‑Class wird dem Root‑Element zugewiesen
- Root‑Element ist entweder `[data-root="graphic"]` oder das `#graphic-root`
- Animation‑CSS wirkt über die Klasse `root` am Root‑Element; der Renderer setzt sie selbst, falls sie fehlt

## Fehlerbilder
- Ungültiger Animation‑Wert → Fallback `bfy-anim-ease-out`
- Fehlendes `data-bid` → Text‑Update wird ignoriert

## Relevante Dateien
- `apps/bridge/src/services/graphics/template-bindings.ts`
- `apps/bridge/src/services/graphics/renderer/electron-renderer-entry.ts`
- `apps/bridge/src/services/graphics/renderer/electron-renderer-dom-runtime.ts`
- `apps/bridge/src/services/graphics/renderer/layout-runtime.ts`
- `apps/bridge/src/services/graphics/renderer/animation-css.ts`
