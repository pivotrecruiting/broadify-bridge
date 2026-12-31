# Meeting Keyer And Rendering Dataflow

Status: 2026-12-31 (verified against code, Bridge v0.27.3-rc.36 / Relay main ed40a09 / Webapp dev 40fbb586). The macOS statements were checked; the Windows sections were not re-verified. Where this file and `meeting-keyer-auto-degradation.md` differ, the latter is authoritative.

## Summary

The Meeting Helper uses one program compositor with two keyer execution modes.
On macOS, the primary MODNet path runs CoreML inference for the current camera
frame, refines the mask through Metal Performance Shaders, and composes that
same frame through Metal. If the fused path is unavailable, the helper resumes
the asynchronous latest-frame worker. Camera RGB and alpha masks remain
separate until the compositor boundary.

GPU acceleration is enabled by default when the platform backend initializes:

- macOS: native CoreML MODNet inference, MPS mask refine, Metal composition.
- Windows: ONNX Runtime DirectML inference, D3D11 composition and guided refine.
- Portable fallback: asynchronous Apple Vision on macOS, ONNX Runtime CPU on
  Windows, CPU guided refine and CPU composition.

Every GPU stage has a CPU or Vision fallback. A failed required texture upload
fails the complete GPU frame and rerenders it through the CPU compositor. It
never reports a successful frame with a missing camera, mask, or FrameBus
graphics layer.

## Control Plane

The existing public Meeting commands remain unchanged:

- `meeting_keyer_configure` maps to `keyer.configure`.
- `meeting_keyer_get` maps to `keyer.get`.
- `meeting_program_update` maps to `program.update`.
- `meeting_output_configure` controls FrameBus output.
- `meeting_graphics_configure_outputs` controls the graphics FrameBus inputs.

`keyer.configure` stores the requested `model` as given; the helper does not
check it against an allowlist. Supported values are `modnet` and
`vision_person_segmentation`. Existing quality, performance,
mask, temporal, edge stabilization, and mask-age settings stay compatible.

Status responses add these fields without changing existing fields:

- `status.provider`: `coreml`, `vision_sequence`, `directml`, or `cpu`.
- `status.compositor`: `metal`, `d3d11`, or `cpu`.
- `status.keyer_pipeline_mode`: set only by the Windows fused path (`fused`,
  `fused_cadence`, `async_lite`, or `off`, see
  `meeting-keyer-auto-degradation.md`). On macOS the field is `null`; the
  macOS path is visible in `degradation_stage` (`fused`, `fused_reused`, ...)
  and in `fallback_active` / `fallback_reason`.
- `status.pipeline_mode`: retains the existing helper lifecycle meaning.
- Detailed mask stage metrics expose remap, stabilization, close/dilate,
  feather, temporal, and total postprocess time.

## Keyer Selection And Fallbacks

### macOS

The fused CoreML path runs whenever the keyer is enabled, the GPU pipeline
switch is on, and a new camera frame is available. The requested `model` does
not select it:

1. `CoreMLKeyer` checks that `MODNet.mlpackage` exists. There is no hash check
   at runtime; the package hashes are compared with
   `models/coreml-manifest.json` only during preparation and release
   verification.
2. CoreML compiles and loads the model with all compute units enabled by
   default.
3. The primary program path synchronously evaluates the current camera frame
   and publishes the mask with `degradation_stage: "fused"` and mask age zero.
4. MPS guided filtering refines the mask against the current camera frame.
5. If the fused keyer fails (model missing, compile, load or inference failure,
   empty mask), the loop marks the fused path as degraded, stores the reason,
   and feeds the asynchronous worker again. The fused keyer is retried on
   every new camera frame; when it succeeds, the fallback ends.
6. Because macOS ONNX is disabled in release builds, Apple Vision person
   segmentation produces the fallback mask in the worker.
7. If no keyer produces a valid mask, the program frame uses passthrough.

The Bridge startup preflight checks only that the CoreML package exists. A
missing package fails the helper start with `keyer_model_missing`.

The release build disables macOS ONNX Runtime because the vendored runtime does
not meet the macOS 13 deployment floor. CoreML is the primary production path,
with Apple Vision as the safe runtime fallback.

Requesting `vision_person_segmentation` does not bypass the fused CoreML
branch (see `meeting-keyer-auto-degradation.md`, B-11). The asynchronous Vision
path is used when the fused path is degraded or switched off with
`BROADIFY_MEETING_GPU_PIPELINE=0`. Vision reuses a CoreVideo pixel buffer and
sequence request handler. A near-full-frame collapse resets the sequence
handler.

### Windows

When `modnet` is requested:

1. ONNX Runtime loads `modnet.onnx` after comparing its SHA-256 with the
   manifest (`src/keyer/modnet_keyer.cpp`).
2. The DirectML execution provider requests a high-performance GPU.
3. The session disables memory patterns and uses sequential execution as
   required by DirectML.
4. Dynamic input sizes follow the performance profile.
5. A new shape builds a fresh session and performs a warmup run before it is
   published.
6. If DirectML is unavailable, ONNX Runtime uses the CPU provider.

The Windows package must place these files next to `meeting-helper.exe`:

- `onnxruntime.dll`
- `onnxruntime_providers_shared.dll`
- `DirectML.dll`
- `models/modnet.onnx`

All three DLLs are included in package, signing, signature verification,
diagnostic collection, and installer smoke checks.

### Windows Auto-Degradation And Cadence

The fused DirectML path is governed by `KeyerAutoGovernor`
(`keyer_governor.cpp`) and `FusedCadenceController` (`keyer_cadence.cpp`):
the governor picks the inference tier (512/320/256, async hand-off, or off)
from a warmup probe plus smoothed inference cost, the cadence runs the model
every Nth frame and reuses the retained matte in between (the guided edge
refine still runs per frame, mask age stays honest). The resulting mode is
published as `keyer_pipeline_mode` (`fused`, `fused_cadence`, `async_lite`,
`off`). Ladder, thresholds, and the environment matrix are documented in
`meeting-keyer-auto-degradation.md`.

## Fused CoreML Pipeline

The default macOS MODNet path keeps the camera frame and its mask in the same
program iteration:

1. Capture publishes the newest camera frame.
2. `CoreMLKeyer` evaluates that frame with all CoreML compute units enabled.
3. `GpuMaskRefiner` scales the model mask, runs an MPS guided filter against
   the camera frame, and applies optional coefficient EMA stabilization.
4. On macOS only the dropout guard `stabilizeFusedMask` (without EMA) runs on
   the fused mask; the close, remap, temporal and feather stages of the
   asynchronous worker are not applied here.
5. The compositor receives the current camera RGB and current refined alpha
   mask separately.
6. Metal renders the background, back FrameBus layer, keyed presenter, front
   FrameBus layer, generated graphics, and cornerbug.

The helper reports `degradation_stage: "fused"` and mask age zero
(`keyer_pipeline_mode` stays `null` on macOS). This mode intentionally couples
program FPS to CoreML inference throughput so the visible silhouette does not
trail the presenter.

There is no keyer revision counter. A camera change or a changed source size
clears the retained fused mask, and a failed fused path is retried on every new
camera frame.

## Asynchronous Fallback Pipeline

The fallback program loop never waits for inference.

1. Capture publishes the newest camera frame.
2. `AsyncKeyerWorker::submit` replaces any pending frame with the newest
   frame and records dropped or throttled submissions.
3. The worker runs the requested keyer, temporal blending, remap,
   stabilization, close/dilate, and feather stages.
4. A near-full-frame collapse is rejected (there is no dedicated
   `mask_collapse_rejected` event). The previous mask keeps its original source
   timestamp, so it ages into passthrough instead of sticking indefinitely.
5. The worker publishes the mask together with its source frame
   (`PairedKeyerFrame` in `src/pipeline/frame_pipeline.cpp` holds both).
6. The program loop checks mask age against `max_mask_age_ms`.
7. A usable mask is edge-refined against the current camera frame. D3D11 is
   used on Windows when available, otherwise the portable guided filter runs.
8. The current camera RGB and refined alpha mask are passed separately to the
   compositor.
9. If the mask is too old or absent, the current camera frame is rendered
   without keying.

A changed keyer configuration (`keyerConfigSignature` in
`src/control/control_server.cpp`) resets the published keyer status to a
pending passthrough state (`<model>_pending`) until the next result arrives. On
Windows a change of the active keyer path also resets the path state (pending
worker result, retained masks, stabilizer state) through
`resetKeyerPathState`.

On macOS a failed fused CoreML attempt is reported through
`fallback_active: true` and `fallback_reason` while Vision keys the frames (see
`meeting-keyer-auto-degradation.md`, B-11). This preserves a complete fallback
path if the model or GPU stage fails at runtime.

## Compositor

The GPU compose plan supports the production single-renderer path:

1. Background mode
2. Back graphics FrameBus layer
3. Media layer (`source: "page"` for rendered document pages or
   `source: "screen"` for the live frame from `ScreenCaptureSource`)
4. Camera layer with optional alpha mask
5. Front graphics FrameBus layer
6. Generated placeholder graphics
7. Cornerbug

Generated graphics and the cornerbug are drawn as cheap CPU overlays after the
Metal or D3D11 frame. They no longer disable the GPU compositor. The GPU plan
has a `media` slot; for screen sharing the captured frame is uploaded with
`cacheKey = timestampNs`, drawn below the keyed presenter and above the plain
camera/background layer.

Metal and D3D11 cache layer textures by dimensions and timestamps. A required
camera, FrameBus graphics, or mask upload failure returns `false`. The caller
immediately renders the complete frame on CPU.

## Runtime Switches

GPU paths are default-on. These environment variables are emergency kill
switches or bounded tuning controls:

- `BROADIFY_MEETING_GPU_COMPOSITOR=0`: disable Metal composition.
- `BROADIFY_MEETING_GPU_COMPOSITOR_D3D11=0`: disable D3D11 composition.
- `BROADIFY_MEETING_GPU_PIPELINE=0`: disable the fused macOS CoreML path.
- `BROADIFY_MEETING_GPU_REFINE=0`: disable MPS mask refine.
- `BROADIFY_MEETING_GPU_GUIDED=0`: disable D3D11 guided refine.
- `BROADIFY_MEETING_GUIDED_REFINE=0`: disable live guided refine.
- `BROADIFY_MEETING_KEYER_DML_LEGACY=1`: use DirectML device 0.
- `BROADIFY_MEETING_COREML_UNITS`: `cpuOnly`, `cpuAndGPU`,
  `cpuAndNeuralEngine`, or the default `all`.
- `BROADIFY_MEETING_GUIDED_RADIUS`: positive guided-filter radius.
- `BROADIFY_MEETING_GUIDED_EPSILON`: positive guided-filter epsilon.
- `BROADIFY_MEETING_GPU_RADIUS`: positive MPS guided-filter radius.
- `BROADIFY_MEETING_GPU_EPSILON`: positive MPS guided-filter epsilon.
- `BROADIFY_MEETING_GPU_REFINE_WIDTH`: positive MPS output width.
- `BROADIFY_MEETING_GPU_EMA`: MPS coefficient EMA value from 0.05 to 1.0.

The Bridge forwards only this fixed allowlist to the helper. This explicit
forwarding is required because macOS LaunchServices does not reliably preserve
the environment of `/usr/bin/open`. Values are restricted to bounded tuning
tokens, redacted in lifecycle logs, and are not exposed as arbitrary remote
command inputs.

## Model Release Artifacts

Windows keeps the existing ONNX model download and manifest verification.

macOS requires `MODNet.mlpackage`. Prepare it with:

```bash
MODNET_COREML_MODEL_SOURCE=/path/to/model-parent \
  npm run prepare:modnet-coreml-model
```

CI can instead provide `MODNET_COREML_MODEL_URL`, pointing to a ZIP archive
that contains `MODNet.mlpackage`. Preparation and release verification compare
all three package files with `models/coreml-manifest.json`.

Electron Builder copies the verified package to
`resources/native/meeting-helper/models/MODNet.mlpackage`.

During development, the Bridge resolves the model directory beside the helper
app bundle, not inside `Contents/MacOS`. It refuses to start the helper and
reports `keyer_model_missing` when the required platform model is absent.

## Verification

Portable native regression test:

```bash
npm run test:meeting-helper-native
```

Portable GPU to CPU parity test:

```bash
npm run test:meeting-helper-gpu
```

Portable keyer inference test:

```bash
npm run test:meeting-helper-keyer
```

The compositor self-test renders the same keyed frame on CPU and Metal or
D3D11 and fails when rendering fails, output sizes differ, or any channel
differs by more than two levels. It also verifies that generated graphics and a
cornerbug do not downgrade the integrated compositor.

On GitHub-hosted Windows runners the portable commands force D3D11 WARP and the
ONNX CPU provider. This still executes the real shader, model, packaged DLLs,
MSI installation and NSIS installation without assuming GPU hardware on the
runner. The self-test-only variables do not change production defaults.

Strict Windows hardware tests use:

```bash
npm run test:meeting-helper-gpu-hardware
npm run test:meeting-helper-keyer-hardware
```

These strict hardware commands can be run manually on a Windows machine with a
real GPU. GitHub-hosted release jobs use the portable WARP and CPU paths instead.
macOS release verification hashes the packaged CoreML model
(`scripts/verify-macos-release-signing.sh`); it does not run a helper
self-test. The helper's option parser knows `--keyer-self-test` but no
`--self-test` (`src/common/options.cpp`), while
`scripts/test-meeting-helper.cjs` passes `--self-test` for the `gpu` variants.
