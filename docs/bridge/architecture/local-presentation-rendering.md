# Local Presentation Rendering

Status: 2026-12-31 (verified against code, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586)

Broadify Meeting renders presentation content only on the Bridge host. Browser uploads are staged temporarily in the private Supabase `meeting-transfer` bucket so the Bridge can download them through Relay without mixed-content requests.

## Runtime

The macOS Apple Silicon Bridge release packages LibreOffice under `Contents/Resources/presentation-runtime/macos-arm64`. The version is not fixed here; it comes from the manifest (`apps/bridge/vendor/presentation-runtime/manifest.json`, field `libreoffice_version`). Packaged Windows builds carry their own LibreOffice under `presentation-runtime/win-x64` when the runtime was provisioned at build time (see `docs/bridge/windows-libreoffice-bundle.md`).

Release builds download a pinned, pre-signed bundle via `PRESENTATION_RUNTIME_URL_ARM64` / `PRESENTATION_RUNTIME_SHA256_ARM64` (see `apps/bridge/vendor/presentation-runtime/DEPLOY.md`). Local development falls back to `npm run prepare:presentation-runtime:macos`, which extracts the upstream DMG on first use.

`electron-builder` skips re-signing the bundled `LibreOffice.app` (`signIgnore`); the release asset must therefore be signed with the Broadify Developer ID before upload.

PPTX files are converted to PDF with a LibreOffice process. PDF pages are rendered into 1920 px PNG files with PDF.js and `@napi-rs/canvas`; the Bridge does not require a global Python or PyMuPDF installation.

The `soffice` binary is resolved in this order (`resolveLibreOffice` in `apps/bridge/src/services/meeting/meeting-media-service.ts`):

1. `BROADIFY_SOFFICE_PATH` (explicit binary).
2. `BROADIFY_PRESENTATION_RUNTIME_DIR` (runtime directory, used by `npm run dev`).
3. The bundled runtime: macOS arm64, or Windows when the build packaged it.
4. A system-installed LibreOffice at the well-known path of the platform.

A global LibreOffice installation is therefore not needed on macOS arm64 and on Windows builds with the bundle. Intel Macs and Windows builds without the bundle need an installed LibreOffice.

## Storage and limits

The direct local upload endpoint streams each file to the Bridge data directory with a 500 MB defensive limit. Cloud transfer commands accept at most 100 MB, matching the WebApp and Storage bucket limits. PDF and PPTX signatures are validated before the file becomes a renderable asset.

Cloud transfer objects use short-lived signed URLs and are deleted by the WebApp cleanup scheduler after 24 hours. Each local asset stores its original input, optional converted PDF, rendered page PNGs, and metadata beneath `<Bridge user data>/meeting-media`.

The native Meeting Helper receives only the selected local PNG path. It does not parse PPTX or PDF files.

## Platform scope

`GET /meeting/media/rendering-status` reports `ready` when a LibreOffice binary was found and `unavailable` otherwise, on every platform. The value `unsupported_platform` remains in the type but is no longer returned.
