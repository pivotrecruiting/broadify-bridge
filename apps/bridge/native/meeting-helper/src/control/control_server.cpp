#include "control/control_server.h"

#include "live/program_stream.h"
#include "live_stream/viewer_offer_parse.h"

#include "output/vcam_controller.h"
#include "preview/preview_frame_store.h"
#include "preview/vcam_shm_ring_win.h"
#include "preview/vcam_writer_generation.h"
#include "recorder/meeting_recorder.h"
#include "util/helper_event_log.h"
#include "util/json_utils.h"

#include "helper_common/rpc_transport.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <functional>
#include <iostream>
#include <iterator>
#include <optional>
#include <sstream>
#include <vector>

namespace broadify::meeting {
namespace {

std::string programSectionJson(const MeetingState &state, const std::string &section) {
  if (section == "speaker_layout") {
    return state.speakerLayout.rawJson;
  }
  if (section == "cornerbug") {
    return state.cornerbug.rawJson;
  }
  if (section == "media_layer") {
    return state.mediaLayer.rawJson;
  }
  if (section == "graphics") {
    return state.graphics.rawJson;
  }
  if (section == "camera") {
    return state.cameraRender.rawJson;
  }
  return "{\"enabled\":false}";
}

std::string jsonNumber(double value) {
  if (!std::isfinite(value)) {
    return "0";
  }
  std::ostringstream out;
  out << value;
  return out.str();
}

std::string nullableJsonString(const std::string &value) {
  return value.empty() ? "null" : "\"" + jsonEscape(value) + "\"";
}

// Tri-state boolean: unset = null (e.g. "no check performed").
std::string nullableJsonBool(const std::optional<bool> &value) {
  if (!value.has_value()) {
    return "null";
  }
  return *value ? "true" : "false";
}

// Compact projection of the active program state for the meeting_status push:
// only the parsed on/off + identity fields that other control clients need to
// mirror "which button is active" and geometry. Deliberately excludes
// heavy/volatile data (cornerbug image_data_url, media rendered_page_path) —
// those stay retrievable via program.get so the 2s status push stays small.
std::string programSummaryJson(const MeetingState &state) {
  std::ostringstream out;
  out << "{"
      << "\"media_layer\":{\"enabled\":"
      << (state.mediaLayer.enabled ? "true" : "false") << ",\"mode\":\""
      << jsonEscape(state.mediaLayer.mode) << "\",\"source\":\""
      << jsonEscape(state.mediaLayer.source) << "\",\"page\":" << state.mediaLayer.page
      << ",\"page_count\":" << state.mediaLayer.pageCount << ",\"asset_id\":"
      << nullableJsonString(state.mediaLayer.assetId)
      << ",\"template_id\":" << nullableJsonString(state.mediaLayer.templateId)
      << ",\"render_status\":"
      << nullableJsonString(state.mediaLayer.renderStatus)
      << ",\"x\":" << jsonNumber(state.mediaLayer.x)
      << ",\"y\":" << jsonNumber(state.mediaLayer.y)
      << ",\"width\":" << jsonNumber(state.mediaLayer.width)
      << ",\"height\":" << jsonNumber(state.mediaLayer.height)
      << ",\"rotation\":" << jsonNumber(state.mediaLayer.rotation)
      << ",\"rotation_x\":" << jsonNumber(state.mediaLayer.rotationX)
      << ",\"rotation_y\":" << jsonNumber(state.mediaLayer.rotationY)
      << "},"
      << "\"camera_render\":{\"enabled\":"
      << (state.cameraRender.enabled ? "true" : "false") << ",\"mirror\":"
      << (state.cameraRender.mirror ? "true" : "false") << "},"
      << "\"speaker_layout\":{\"enabled\":"
      << (state.speakerLayout.enabled ? "true" : "false") << ",\"layout\":\""
      << jsonEscape(state.speakerLayout.layout) << "\",\"scale\":"
      << jsonNumber(state.speakerLayout.scale) << "},"
      << "\"cornerbug\":{\"enabled\":"
      << (state.cornerbug.enabled ? "true" : "false") << ",\"has_image\":"
      << (state.cornerbug.hasImage ? "true" : "false")
      << ",\"x\":" << jsonNumber(state.cornerbug.x)
      << ",\"y\":" << jsonNumber(state.cornerbug.y)
      << ",\"size\":" << jsonNumber(state.cornerbug.size)
      << ",\"logo_asset_id\":" << nullableJsonString(state.cornerbug.logoAssetId)
      << "},"
      << "\"graphics\":{\"enabled\":"
      << (state.graphics.enabled ? "true" : "false") << ",\"graphic_id\":"
      << nullableJsonString(state.graphics.graphicId)
      << ",\"template\":"
      << nullableJsonString(state.graphics.templateName)
      << ",\"source\":"
      << nullableJsonString(state.graphics.source)
      << ",\"handoff_target\":"
      << nullableJsonString(state.graphics.handoffTarget)
      << "}}";
  return out.str();
}

bool isProgramSection(const std::string &section) {
  return section == "speaker_layout" || section == "cornerbug" || section == "media_layer" || section == "graphics" || section == "camera";
}

std::string metricNumber(double value) {
  return value >= 0.0 ? std::to_string(value) : "null";
}

std::string normalizedQualityMode(const std::string &qualityMode) {
  if (qualityMode == "fast" || qualityMode == "accurate") {
    return qualityMode;
  }
  return "balanced";
}

std::string normalizedPerformanceMode(const std::string &performanceMode) {
  if (performanceMode == "high_quality" || performanceMode == "quality" ||
      performanceMode == "balanced" || performanceMode == "performance") {
    return performanceMode;
  }
  return "high_quality";
}

uint32_t clampedPixelRadius(int value, uint32_t maxValue) {
  return static_cast<uint32_t>(std::clamp(value, 0, static_cast<int>(maxValue)));
}

double clampedDouble(double value, double minValue, double maxValue) {
  return std::clamp(value, minValue, maxValue);
}

KeyerDegradationSettings normalizedDegradationSettings(KeyerDegradationSettings settings) {
  settings.freshMaskAgeMs = clampedDouble(settings.freshMaskAgeMs, 0.0, 500.0);
  settings.maxMaskAgeMs = clampedDouble(settings.maxMaskAgeMs, settings.freshMaskAgeMs, 2000.0);
  return settings;
}

// Signature over every keyer.configure-relevant field; used to skip the
// disruptive status reset (passthrough/pending) when a configure call does
// not actually change anything (idempotent re-sends from the web app).
std::string keyerConfigSignature(const MeetingState &state) {
  std::ostringstream signature;
  // Identity metadata does not change rendering and must not trigger the signature-driven keyer reset.
  signature << state.keyerEnabled << '|' << state.requestedKeyerModel << '|'
            << state.backgroundMode << '|' << state.backgroundImagePath << '|'
            << state.qualityMode << '|' << state.performanceMode << '|'
            << state.maskErodePx << '|' << state.maskDilatePx << '|'
            << state.maskFeatherPx << '|' << state.dynamicDilation << '|'
            << state.temporalBlendEnabled << '|' << state.edgeStabilizationEnabled << '|'
            << state.edgeStabilizationStrength << '|'
            << state.degradationSettings.freshMaskAgeMs << '|'
            << state.degradationSettings.maxMaskAgeMs;
  return signature.str();
}

int resolveCameraIndex(CameraSource &camera, const std::string &stableKey,
                       int fallbackIndex) {
  if (stableKey.empty()) {
    return fallbackIndex;
  }
  const std::vector<CameraInfo> cameras = camera.listCameras();
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [&stableKey](const CameraInfo &info) {
        return info.stableKey == stableKey || info.cameraId == stableKey;
      });
  return match == cameras.end() ? -1 : match->cameraIndex;
}

bool activeCameraMatches(CameraSource &camera, const std::string &stableKey,
                         int cameraIndex) {
  if (!camera.isRunning()) {
    return false;
  }
  const int activeIndex = camera.activeCameraIndex();
  // camera.select moves the program pointer (activeCameraIndex) WITHOUT opening
  // a capture session for it. Trusting the pointer alone made camera.start's
  // idempotency guard short-circuit a select()-then-start() switch to a
  // not-yet-opened camera — the session was never opened and the feed stayed
  // black (external webcams, both platforms). Only treat the camera as already
  // active when a live capture session actually exists for the program index;
  // activeCameraSet() reports the truly-open cameras (keys of the backend's
  // session/stream map), unlike activeCameraIndex().
  const std::vector<int> openCameras = camera.activeCameraSet();
  if (std::find(openCameras.begin(), openCameras.end(), activeIndex) ==
      openCameras.end()) {
    return false;
  }
  if (stableKey.empty()) {
    return activeIndex == cameraIndex;
  }
  const std::vector<CameraInfo> cameras = camera.listCameras();
  const auto match = std::find_if(
      cameras.begin(), cameras.end(), [activeIndex](const CameraInfo &info) {
        return info.cameraIndex == activeIndex;
      });
  return match != cameras.end() &&
         (match->stableKey == stableKey || match->cameraId == stableKey);
}

void markProgramDirty(MeetingState &state, bool graphicsDirty = false) {
  state.programDirty = true;
  state.graphicsDirty = state.graphicsDirty || graphicsDirty;
  ++state.programRevision;
}

std::string keyerMetricsJson(const KeyerMetrics &metrics) {
  std::ostringstream result;
  result << "{\"camera_copy_ms\":" << metricNumber(metrics.cameraCopyMs)
#if defined(_WIN32)
         << ",\"camera_upload_ms\":" << metricNumber(metrics.cameraUploadMs)
         << ",\"frame_overhead_ms\":" << metricNumber(metrics.frameOverheadMs)
         << ",\"budget_threshold_ms\":" << metricNumber(metrics.budgetThresholdMs)
         << ",\"prepass_gpu\":" << (metrics.prepassGpu ? "true" : "false")
#endif
         << ",\"tensor_ms\":" << metricNumber(metrics.tensorMs)
         << ",\"session_run_ms\":" << metricNumber(metrics.sessionRunMs)
         << ",\"mask_apply_ms\":" << metricNumber(metrics.maskApplyMs)
         << ",\"mask_dilate_ms\":" << metricNumber(metrics.maskDilateMs)
         << ",\"mask_close_ms\":" << metricNumber(metrics.maskCloseMs)
         << ",\"mask_remap_ms\":" << metricNumber(metrics.maskRemapMs)
         << ",\"mask_stabilize_ms\":" << metricNumber(metrics.maskStabilizeMs)
         << ",\"mask_feather_ms\":" << metricNumber(metrics.maskFeatherMs)
         << ",\"mask_temporal_ms\":" << metricNumber(metrics.maskTemporalMs)
         << ",\"mask_postprocess_ms\":" << metricNumber(metrics.maskPostprocessMs)
         << ",\"mask_age_ms\":" << metricNumber(metrics.maskAgeMs)
         << ",\"mask_age_avg_ms\":" << metricNumber(metrics.maskAgeAvgMs)
         << ",\"keyer_input_age_ms\":" << metricNumber(metrics.keyerInputAgeMs)
         << ",\"keyer_processing_ms\":" << metricNumber(metrics.keyerProcessingMs)
         << ",\"keyer_publish_to_program_ms\":" << metricNumber(metrics.keyerPublishToProgramMs)
         << ",\"program_frame_interval_ms\":" << metricNumber(metrics.programFrameIntervalMs)
         << ",\"program_frame_ms\":" << metricNumber(metrics.programFrameMs)
         << ",\"recorder_ms\":" << metricNumber(metrics.recorderMs)
         << ",\"preview_downscale_ms\":" << metricNumber(metrics.previewDownscaleMs)
         << ",\"mjpeg_encode_ms\":" << metricNumber(metrics.mjpegEncodeMs)
         << ",\"vcam_publish_ms\":" << metricNumber(metrics.vcamPublishMs)
         << ",\"keyer_fps\":" << metricNumber(metrics.keyerFps)
         << ",\"program_fps\":" << metricNumber(metrics.programFps)
         << ",\"dropped_frames_per_sec\":" << metricNumber(metrics.droppedFramesPerSec)
         << ",\"mask_width\":" << metrics.maskWidth
         << ",\"mask_height\":" << metrics.maskHeight
         << ",\"refine_width\":" << metrics.maskWidth
         << ",\"session_input_size\":" << metrics.sessionInputSize
         << ",\"dropped_frames\":" << metrics.droppedFrames
         << ",\"skipped_frames\":" << metrics.skippedFrames
         << ",\"vcam_publish_dropped\":" << metrics.vcamPublishDropped
         << ",\"camera_texture_uploads\":" << metrics.cameraTextureUploads
         << ",\"staging_readback_depth\":" << metrics.stagingReadbackDepth
         << "}";
  return result.str();
}

void updateProgramSection(MeetingState &state, const std::string &section, const std::string &values) {
  const std::string safeValues = values.empty() ? "{\"enabled\":false}" : values;
  if (section == "speaker_layout") {
    state.speakerLayout.enabled = extractBoolField(safeValues, "enabled", state.speakerLayout.enabled);
    state.cameraRender.enabled = extractBoolField(safeValues, "camera_enabled", state.cameraRender.enabled);
    const std::string layout = extractStringField(safeValues, "layout");
    if (!layout.empty()) {
      state.speakerLayout.layout = layout;
    }
    state.speakerLayout.scale = extractDoubleField(safeValues, "scale", state.speakerLayout.scale);
    state.speakerLayout.rawJson = safeValues;
    return;
  }
  if (section == "cornerbug") {
    state.cornerbug.enabled = extractBoolField(safeValues, "enabled", state.cornerbug.enabled);
    state.cornerbug.x = extractDoubleField(safeValues, "x", state.cornerbug.x);
    state.cornerbug.y = extractDoubleField(safeValues, "y", state.cornerbug.y);
    state.cornerbug.size = extractDoubleField(safeValues, "size", state.cornerbug.size);
    state.cornerbug.logoAssetId = extractStringField(safeValues, "logo_asset_id");
    // Presence-guarded logo image: while the webapp re-fetches the logo's
    // data URL (signed URLs refresh after reconnects) it omits the field —
    // carry the current image over instead of wiping the on-air logo. An
    // explicit null/empty image_data_url still clears it. Data URLs contain
    // no quotes, so splicing the old value into the new JSON is safe.
    std::string nextRawJson = safeValues;
    if (nextRawJson.find("\"image_data_url\"") == std::string::npos) {
      const std::string previousImage =
          extractStringField(state.cornerbug.rawJson, "image_data_url");
      if (!previousImage.empty() && nextRawJson.size() >= 2 && nextRawJson.front() == '{') {
        nextRawJson.insert(1, "\"image_data_url\":\"" + previousImage + "\",");
      }
    }
    state.cornerbug.hasImage =
        !extractStringField(nextRawJson, "image_data_url").empty();
    state.cornerbug.rawJson = nextRawJson;
    return;
  }
  if (section == "media_layer") {
    state.mediaLayer.enabled = extractBoolField(safeValues, "enabled", state.mediaLayer.enabled);
    const std::string mode = extractStringField(safeValues, "mode");
    if (!mode.empty()) {
      state.mediaLayer.mode = mode;
    }
    const std::string source = extractStringField(safeValues, "source");
    state.mediaLayer.source = source == "screen" ? "screen" : "page";
    state.mediaLayer.assetId = extractStringField(safeValues, "asset_id");
    state.mediaLayer.templateId = extractStringField(safeValues, "template_id");
    state.mediaLayer.renderedPagePath = extractStringField(safeValues, "rendered_page_path");
    state.mediaLayer.renderStatus = extractStringField(safeValues, "render_status");
    state.mediaLayer.page = extractIntField(safeValues, "page", state.mediaLayer.page);
    state.mediaLayer.pageCount = extractIntField(safeValues, "page_count", state.mediaLayer.pageCount);
    state.mediaLayer.x = extractDoubleField(safeValues, "x", state.mediaLayer.x);
    state.mediaLayer.y = extractDoubleField(safeValues, "y", state.mediaLayer.y);
    state.mediaLayer.width = extractDoubleField(safeValues, "width", state.mediaLayer.width);
    state.mediaLayer.height = extractDoubleField(safeValues, "height", state.mediaLayer.height);
    state.mediaLayer.rotation = extractDoubleField(safeValues, "rotation", state.mediaLayer.rotation);
    state.mediaLayer.rotationX = extractDoubleField(safeValues, "rotation_x", state.mediaLayer.rotationX);
    state.mediaLayer.rotationY = extractDoubleField(safeValues, "rotation_y", state.mediaLayer.rotationY);
    state.mediaLayer.rawJson = safeValues;
    return;
  }
  if (section == "graphics") {
    state.graphics.enabled = extractBoolField(safeValues, "enabled", state.graphics.enabled);
    state.graphics.graphicId = extractStringField(safeValues, "graphic_id");
    state.graphics.templateName = extractStringField(safeValues, "template");
    state.graphics.source = extractStringField(safeValues, "source");
    state.graphics.handoffTarget = extractStringField(safeValues, "handoff_target");
    state.graphics.rawJson = safeValues;
    return;
  }
  if (section == "camera") {
    state.cameraRender.enabled = extractBoolField(safeValues, "enabled", state.cameraRender.enabled);
    state.cameraRender.mirror = extractBoolField(safeValues, "mirror", state.cameraRender.mirror);
    state.cameraRender.rawJson = std::string("{\"enabled\":") + (state.cameraRender.enabled ? "true" : "false") +
        ",\"mirror\":" + (state.cameraRender.mirror ? "true" : "false") + "}";
  }
}

std::string optionalCounterJson(const std::optional<uint64_t> &value) {
  return value.has_value() ? std::to_string(*value) : std::string("null");
}

std::string quotedOrNull(const char *value) {
  return value != nullptr ? "\"" + std::string(value) + "\"" : std::string("null");
}

std::string recordingCodecJson(const std::optional<RecordingCodec> &codec) {
  return quotedOrNull(codec ? recordingCodecName(*codec) : nullptr);
}

std::string recordingContainerJson(const std::optional<RecordingCodec> &codec) {
  return quotedOrNull(
      codec ? recordingContainerName(recordingCodecFormat(*codec).container)
            : nullptr);
}

std::string diskSpaceLowJson(const std::optional<RecordingDiskSpace> &space) {
  if (!space) {
    return "null";
  }
  return "{\"required_bytes\":" + std::to_string(space->requiredBytes) +
         ",\"free_bytes\":" + std::to_string(space->freeBytes) + "}";
}

}  // namespace

std::string recordingStatusJson(const RecordingStatus &s) {
  std::ostringstream out;
  out << "{\"ok\":true,\"recording\":{"
      << "\"active\":" << (s.active ? "true" : "false") << ","
      << "\"file_path\":\"" << jsonEscape(s.filePath) << "\","
      // Codec and container of the current or last recording (ADR-0010);
      // null before the first start.
      << "\"codec\":" << recordingCodecJson(s.codec) << ","
      << "\"container\":" << recordingContainerJson(s.codec) << ","
      << "\"elapsed_seconds\":" << s.elapsedSeconds << ","
      << "\"video_frames\":" << s.videoFrames << ","
      // Frames the recorder could not encode / frames waiting for the macOS
      // recorder worker (Nov 2026, additive counters).
      << "\"dropped_frames\":" << s.droppedFrames << ","
      << "\"queued_frames\":" << s.queuedFrames << ","
      // Additive audio diagnostics (Windows fills them, macOS/stub: null).
      << "\"audio_samples_written\":"
      << optionalCounterJson(s.audioSamplesWritten) << ","
      << "\"audio_samples_dropped\":"
      << optionalCounterJson(s.audioSamplesDroppedBeforeStart) << ","
      // What a start refused with recording_disk_space_low needed and found.
      << "\"disk_space_low\":" << diskSpaceLowJson(s.diskSpaceLow) << ","
      << "\"last_error\":\"" << jsonEscape(s.lastError) << "\"}}";
  return out.str();
}

namespace {

std::string recordingStatusResponse(MeetingRecorder &recorder) {
  return recordingStatusJson(recorder.status());
}

}  // namespace

std::string handleRpc(const std::string &line,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      MeetingRecorder &recorder,
                      VcamShmRingWin *vcamShm,
                      const Options &options,
                      std::atomic<bool> &running,
                      ProgramStream *programStream) {
  const std::string id = extractStringField(line, "id");
  const std::string method = extractStringField(line, "method");
  if (method.empty()) {
    return errorResponse(id, "invalid_request", "Missing JSON-RPC method.");
  }

  // WebRTC program stream (the composited picture, for the web app's floating viewer).
  if (method == "program.stream.status") {
    return okResponse(id, programStream != nullptr
                              ? programStream->statusJson()
                              : std::string("{\"supported\":false,\"active\":false,\"viewers\":0,\"encoder\":null,\"encoded_frames\":0,\"dropped_frames\":0}"));
  }
  if (method == "program.sessions.list") {
    return okResponse(id, "{\"sessions\":" + (programStream != nullptr ? programStream->sessionsJson() : std::string("[]")) + "}");
  }
  if (method == "program.viewer.offer") {
    const std::string params = extractObjectField(line, "params");
    broadify::live::ViewerOfferRequest request;
    request.viewerId = extractStringField(params, "viewer_id");
    request.sdp = extractStringField(params, "sdp");
    request.profile = extractStringField(params, "profile");
    request.iceServers = broadify::live::parseIceServers(params);
    if (request.viewerId.empty() || request.sdp.empty()) {
      return errorResponse(id, "invalid_params", "viewer_id and sdp are required");
    }
    if (programStream == nullptr || !programStream->supported()) {
      return errorResponse(id, "program_stream_unavailable", "The program stream is not available on this helper.");
    }
    try {
      const std::string answer = programStream->viewerOffer(request);
      return okResponse(id, "{\"sdp\":\"" + jsonEscape(answer) + "\"}");
    } catch (const broadify::live::RpcFailure &failure) {
      return errorResponse(id, failure.code, failure.message);
    }
  }
  if (method == "program.viewer.close") {
    const std::string params = extractObjectField(line, "params");
    const std::string viewerId = extractStringField(params, "viewer_id");
    if (viewerId.empty()) {
      return errorResponse(id, "invalid_params", "viewer_id is required");
    }
    if (programStream != nullptr) {
      programStream->viewerClose(viewerId);
    }
    return okResponse(id, "{\"closed\":true}");
  }

  if (method == "control.ping") {
    return okResponse(id, "{\"pong\":true}");
  }

  if (method == "control.shutdown") {
    previewFrames.clear();
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.framebusRunning = false;
      state.vcamRawRunning = false;
    }
    stopVirtualCamera();
    // Finalize an in-flight recording while the RPC caller is still waiting:
    // the main() exit path also stops the recorder, but only after this
    // response has been sent and the bridge may already be killing us. stop()
    // is a no-op when nothing is recording.
    recorder.stop();
    noteHelperExitReason("control_shutdown");
    running.store(false);
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "state.get") {
    const ScreenCaptureStatus screenStatus = screen.status();
    const ScreenCaptureCapabilities screenCapabilities = screen.capabilities();
    const std::string screenLastError = screen.stickyLastError();
    const uint64_t screenLastErrorAtMs = screen.stickyLastErrorAtMs();
    std::lock_guard<std::mutex> lock(state.mutex);
    std::ostringstream result;
    result << "{\"bridge_running\":true,"
           << "\"camera_running\":" << (state.cameraRunning ? "true" : "false") << ","
           << "\"camera_stalled\":" << (state.cameraStalled ? "true" : "false") << ","
           // What the program camera delivers; below the program rate each
           // of its frames is shown more than once (the web app says so).
           << "\"camera_format\":" << cameraCaptureFormatToJson(camera.programCaptureFormat()) << ","
           << "\"preview_running\":true,"
           << "\"active_camera_index\":" << (state.activeCameraIndex >= 0 ? std::to_string(state.activeCameraIndex) : "null") << ","
           << "\"pip_camera_index\":" << (state.pipCameraIndex >= 0 ? std::to_string(state.pipCameraIndex) : "null") << ","
           << "\"auto_director_enabled\":" << (state.autoDirectorEnabled ? "true" : "false") << ","
           << "\"keyer_enabled\":" << (state.keyerEnabled ? "true" : "false") << ","
           << "\"pipeline_mode\":\"" << jsonEscape(state.pipelineMode) << "\","
           << "\"keyer_provider\":" << (state.provider.empty() ? "null" : "\"" + jsonEscape(state.provider) + "\"") << ","
           << "\"gpu_adapter\":" << (state.gpuAdapter.empty() ? "null" : "\"" + jsonEscape(state.gpuAdapter) + "\"") << ","
           << "\"dml_queue\":" << (state.dmlQueue.empty() ? "null" : "\"" + jsonEscape(state.dmlQueue) + "\"") << ","
           << "\"dml_path\":" << (state.dmlPath.empty() ? "null" : "\"" + jsonEscape(state.dmlPath) + "\"") << ","
           << "\"compositor_adapter\":" << (state.compositorAdapter.empty() ? "null" : "\"" + jsonEscape(state.compositorAdapter) + "\"") << ","
           << "\"preview_clients\":" << state.previewClientCount << ","
           << "\"vcam_clients\":" << state.vcamClientCount << ","
           << "\"framebus_running\":" << (state.framebusRunning ? "true" : "false") << ","
           << "\"program_dirty\":" << (state.programDirty ? "true" : "false") << ","
           << "\"graphics_dirty\":" << (state.graphicsDirty ? "true" : "false") << ","
           << "\"program_revision\":" << state.programRevision << ","
           << "\"program\":" << programSummaryJson(state) << ","
           << "\"rendered_frames\":" << state.renderedFrames << ","
           << "\"reused_frames\":" << state.reusedFrames << ","
           << "\"published_preview_frames\":" << state.publishedPreviewFrames << ","
           << "\"written_framebus_frames\":" << state.writtenFramebusFrames << ","
           << "\"camera_permission_status\":\"" << jsonEscape(camera.cameraPermissionStatus()) << "\","
           // camera_last_error is the STICKY error (survives a camera list so
           // the UI can keep showing "camera stopped delivering frames");
           // last_error stays live (cleared by listCameras) for existing
           // consumers of the transient value.
           << "\"camera_last_error\":" << (camera.stickyLastError().empty() ? "null" : "\"" + jsonEscape(camera.stickyLastError()) + "\"") << ","
           << "\"camera_last_error_at\":" << (camera.stickyLastErrorAtMs() == 0 ? "null" : std::to_string(camera.stickyLastErrorAtMs())) << ","
           << "\"screen_capture\":{"
           << "\"running\":" << (screenStatus.running ? "true" : "false")
           << ",\"picker_pending\":" << (screenStatus.pickerPending ? "true" : "false")
           << ",\"source_id\":" << nullableJsonString(screenStatus.sourceId)
           << ",\"kind\":" << nullableJsonString(screenStatus.kind)
           << ",\"title\":" << nullableJsonString(screenStatus.title)
           << ",\"app_name\":" << nullableJsonString(screenStatus.appName)
           << ",\"width\":" << screenStatus.width
           << ",\"height\":" << screenStatus.height
           << ",\"captured_frames\":" << screenStatus.capturedFrames
           << ",\"last_error\":" << nullableJsonString(screenLastError)
           << ",\"last_error_at\":"
           << (screenLastErrorAtMs == 0u ? "null" : std::to_string(screenLastErrorAtMs))
           << ",\"capabilities\":" << screenCapabilitiesToJson(screenCapabilities)
           << "},"
           << "\"last_error\":" << (camera.lastError().empty() ? "null" : "\"" + jsonEscape(camera.lastError()) + "\"") << "}";
    return okResponse(id, result.str());
  }

  if (method == "camera.list") {
    const std::vector<CameraInfo> cameras = camera.listCameras();
    const std::string lastError = camera.lastError();
    const std::string permissionStatus = camera.cameraPermissionStatus();
    if (cameras.empty() && !lastError.empty()) {
      const std::string code = permissionStatus == "denied" || permissionStatus == "restricted"
          ? "camera_permission_denied"
          : "camera_discovery_failed";
      return errorResponse(id, code, lastError);
    }
    return okResponse(id, camerasToJson(cameras));
  }

  if (method == "camera.permission.request") {
    const std::string permissionStatus = camera.requestCameraPermission();
    return okResponse(id, "{\"camera_permission_status\":\"" + jsonEscape(permissionStatus) + "\"}");
  }

  if (method == "camera.select") {
    const std::string stableKey = extractStringField(line, "stable_key");
    const int cameraIndex = resolveCameraIndex(
        camera, stableKey, extractIntField(line, "camera_index", 0));
    if (cameraIndex < 0) {
      return errorResponse(id, "camera_select_failed",
                           "Requested camera stable_key is not available.");
    }
    const bool selected = camera.selectCamera(cameraIndex);
    if (!selected) {
      return errorResponse(id, "camera_select_failed", camera.lastError());
    }
    return okResponse(id, "{\"ok\":true,\"camera_index\":" + std::to_string(cameraIndex) + ",\"selection_source\":\"native_helper\"}");
  }

  if (method == "camera.start") {
    const std::string stableKey = extractStringField(line, "stable_key");
    int cameraIndex = resolveCameraIndex(
        camera, stableKey, extractIntField(line, "camera_index", camera.activeCameraIndex()));
    if (cameraIndex < 0 && stableKey.empty()) {
      // Defensive fallback for an index-less start: a fresh machine's setup
      // page can issue camera.start before any camera is selected
      // (activeCameraIndex() is -1 when nothing runs), which used to fail to a
      // black preview. Degrade to the first available camera (the built-in on
      // most machines) instead of camera_start_failed. A concrete stable_key
      // that does not resolve is still a hard error (below) — never silently
      // open a different camera than the one that was asked for.
      const std::vector<CameraInfo> cameras = camera.listCameras();
      const auto firstAvailable = std::find_if(
          cameras.begin(), cameras.end(),
          [](const CameraInfo &info) { return info.available; });
      if (firstAvailable != cameras.end()) {
        cameraIndex = firstAvailable->cameraIndex;
        std::cout << "{\"type\":\"meeting_camera\",\"event\":"
                     "\"camera_start_default_fallback\",\"camera_index\":"
                  << cameraIndex << "}" << std::endl;
      }
    }
    if (cameraIndex < 0) {
      return errorResponse(id, "camera_start_failed",
                           "Requested camera stable_key is not available.");
    }
    bool cameraStalled = false;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      cameraStalled = state.cameraStalled;
    }
    if (!cameraStalled && activeCameraMatches(camera, stableKey, cameraIndex)) {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraRunning = true;
      state.activeCameraIndex = cameraIndex;
      state.cameraStalled = false;
      return okResponse(id, "{\"ok\":true,\"camera_index\":" + std::to_string(cameraIndex) + ",\"backend\":\"native\",\"reopened\":false}");
    }
    // Cameras only offer landscape modes: a portrait canvas still requests
    // the landscape equivalent and the compositor cover-fits it.
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool started = camera.start(cameraIndex, captureSize.width, captureSize.height, options.fps);
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraRunning = started;
      state.activeCameraIndex = started ? camera.activeCameraIndex() : -1;
      state.cameraStalled = false;
      markProgramDirty(state);
    }
    if (!started) {
      const std::string permissionStatus = camera.cameraPermissionStatus();
      const std::string code = permissionStatus == "denied" || permissionStatus == "restricted"
          ? "camera_permission_denied"
          : "camera_start_failed";
      return errorResponse(id, code, camera.lastError());
    }
    return okResponse(id, "{\"ok\":true,\"camera_index\":" + std::to_string(camera.activeCameraIndex()) + ",\"backend\":\"native\",\"reopened\":true}");
  }

  if (method == "camera.reopen") {
    if (!camera.isRunning()) {
      return okResponse(id, "{\"ok\":true,\"reopened\":false}");
    }
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool reopened = camera.reopen(captureSize.width, captureSize.height, options.fps);
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraRunning = camera.isRunning();
      state.activeCameraIndex = state.cameraRunning ? camera.activeCameraIndex() : -1;
      state.cameraStalled = !reopened;
      markProgramDirty(state);
    }
    if (!reopened) {
      return errorResponse(id, "camera_reopen_failed", camera.lastError());
    }
    return okResponse(id, "{\"ok\":true,\"reopened\":true,\"camera_index\":" + std::to_string(camera.activeCameraIndex()) + "}");
  }

  if (method == "camera.stop") {
    camera.stop();
    previewFrames.clear();
    std::lock_guard<std::mutex> lock(state.mutex);
    state.cameraRunning = false;
    state.cameraStalled = false;
    state.activeCameraIndex = -1;
    markProgramDirty(state);
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "screen.list") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    std::vector<ScreenSourceInfo> sources;
    if (caps.enumeration) {
      sources = screen.listSources();
      const std::string lastError = screen.lastError();
      if (sources.empty() && !lastError.empty()) {
        return errorResponse(id, "screen_discovery_failed", lastError);
      }
    }
    return okResponse(id, "{\"sources\":" + screenSourcesToJson(sources) +
                              ",\"capabilities\":" +
                              screenCapabilitiesToJson(caps) + "}");
  }

  if (method == "screen.start") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    if (!caps.supported) {
      return errorResponse(id, "screen_capture_unsupported",
                           caps.unsupportedReason);
    }
    if (!caps.enumeration) {
      return errorResponse(id, "screen_capture_unsupported",
                           "source_ids_unavailable_use_picker");
    }
    const std::string sourceId = extractStringField(line, "source_id");
    if (sourceId.empty()) {
      return errorResponse(id, "invalid_request",
                           "screen.start requires source_id.");
    }
    const ScreenCaptureStatus beforeStatus = screen.status();
    const bool reopened =
        beforeStatus.running && beforeStatus.sourceId != sourceId;
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool started = screen.start(
        sourceId,
        ScreenCaptureStartOptions{
            captureSize.width, captureSize.height, options.fps,
            extractBoolField(line, "include_cursor", true)});
    if (!started) {
      const std::string lastError = screen.lastError();
      return errorResponse(
          id, lastError == "source_not_found" ? "screen_source_not_found"
                                              : "screen_start_failed",
          lastError);
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      markProgramDirty(state);
    }
    const ScreenCaptureStatus status = screen.status();
    std::ostringstream result;
    result << "{\"ok\":true,\"source_id\":\"" << jsonEscape(status.sourceId)
           << "\",\"kind\":\"" << jsonEscape(status.kind)
           << "\",\"width\":" << status.width
           << ",\"height\":" << status.height
           << ",\"reopened\":"
           << (reopened ? "true" : "false")
           << "}";
    return okResponse(id, result.str());
  }

  if (method == "screen.stop") {
    screen.stop();
    std::lock_guard<std::mutex> lock(state.mutex);
    markProgramDirty(state);
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "screen.pick") {
    const ScreenCaptureCapabilities caps = screen.capabilities();
    if (!caps.systemPicker) {
      return errorResponse(
          id, "screen_capture_unsupported",
          caps.unsupportedReason.empty() ? "system_picker_unavailable"
                                         : caps.unsupportedReason);
    }
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool picked = screen.presentPicker(
        ScreenCaptureStartOptions{
            captureSize.width, captureSize.height, options.fps,
            extractBoolField(line, "include_cursor", true)});
    if (!picked) {
      const std::string lastError = screen.lastError();
      return errorResponse(id,
                           lastError == "picker_busy" ? "screen_picker_busy"
                                                      : "screen_picker_failed",
                           lastError);
    }
    return okResponse(id, "{\"ok\":true,\"picker_pending\":true}");
  }

  if (method == "recording.microphones") {
    const std::vector<MicrophoneInfo> mics = recorder.listMicrophones();
    std::ostringstream out;
    out << "{\"ok\":true,\"microphones\":[";
    for (size_t i = 0; i < mics.size(); ++i) {
      if (i > 0) {
        out << ",";
      }
      out << "{\"device_id\":\"" << jsonEscape(mics[i].deviceId) << "\","
          << "\"label\":\"" << jsonEscape(mics[i].label) << "\","
          << "\"is_default\":" << (mics[i].isDefault ? "true" : "false")
          << "}";
    }
    out << "]}";
    return okResponse(id, out.str());
  }

  if (method == "recording.start") {
    const std::string filePath = extractStringField(line, "file_path");
    const std::string micDeviceId = extractStringField(line, "mic_device_id");
    if (filePath.empty()) {
      return errorResponse(id, "invalid_request",
                           "recording.start requires file_path.");
    }
    // Absent codec = H.264, the only codec before the recording format
    // became selectable (ADR-0010). A codec that is present must be a name
    // this helper knows: anything else (unknown name, empty string, not a
    // string) is refused like a codec the machine cannot encode, never
    // recorded as H.264.
    const std::optional<RecordingCodec> codec =
        hasField(line, "codec")
            ? recordingCodecFromName(extractStringField(line, "codec"))
            : RecordingCodec::H264;
    if (!codec) {
      return errorResponse(id, "recording_start_failed",
                           kRecordingCodecUnsupportedError);
    }
    RecordingRequest request;
    request.filePath = filePath;
    request.micDeviceId = micDeviceId;
    request.width = options.width;
    request.height = options.height;
    request.fps = options.fps;
    request.codec = *codec;
    switch (recorder.start(request)) {
      case RecordingStartOutcome::Started:
        return okResponse(id, recordingStatusResponse(recorder));
      case RecordingStartOutcome::AlreadyRecording:
        // The status belongs to the recording that runs; the refusal is
        // reported here only.
        return errorResponse(id, "recording_start_failed",
                             kRecordingAlreadyRecordingError);
      case RecordingStartOutcome::Failed:
        break;
    }
    return errorResponse(id, "recording_start_failed",
                         recorder.status().lastError);
  }

  if (method == "recording.stop") {
    recorder.stop();
    return okResponse(id, recordingStatusResponse(recorder));
  }

  if (method == "recording.status") {
    return okResponse(id, recordingStatusResponse(recorder));
  }

  // Conference: open several cameras at once. Payload
  // "camera_indices":[0,1,2] — the first becomes the program feed. The others
  // stay running so program_select can cut between them with no reopen.
  if (method == "camera.open_set") {
    std::vector<int> indices;
    const std::string key = "\"camera_indices\"";
    const size_t keyPos = line.find(key);
    if (keyPos != std::string::npos) {
      const size_t open = line.find('[', keyPos);
      const size_t close = open == std::string::npos
                               ? std::string::npos
                               : line.find(']', open);
      if (open != std::string::npos && close != std::string::npos) {
        const std::string inner = line.substr(open + 1, close - open - 1);
        std::stringstream ss(inner);
        std::string token;
        while (std::getline(ss, token, ',')) {
          try {
            indices.push_back(std::stoi(token));
          } catch (...) {
          }
        }
      }
    }
    // Prefer stable keys when present (device symbolic links survive
    // re-enumeration; positional indices do not). camera_stable_keys is
    // position-matched to camera_indices; an empty or unresolved key falls
    // back to the positional index, unresolved-with-no-fallback is dropped.
    const std::vector<std::string> stableKeys =
        extractStringArrayField(line, "camera_stable_keys");
    if (!stableKeys.empty()) {
      std::vector<int> resolved;
      resolved.reserve(stableKeys.size());
      for (size_t i = 0; i < stableKeys.size(); ++i) {
        const int fallback =
            i < indices.size() ? indices[i] : -1;
        const int index = resolveCameraIndex(camera, stableKeys[i], fallback);
        if (index >= 0) {
          resolved.push_back(index);
        }
      }
      indices = std::move(resolved);
    }
    const CaptureRequestSize captureSize = captureRequestSize(options);
    const bool started = camera.startSet(indices, captureSize.width,
                                         captureSize.height, options.fps);
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.cameraRunning = started;
      state.activeCameraIndex = started ? camera.activeCameraIndex() : -1;
      markProgramDirty(state);
    }
    if (!started) {
      const std::string permissionStatus = camera.cameraPermissionStatus();
      const std::string code =
          permissionStatus == "denied" || permissionStatus == "restricted"
              ? "camera_permission_denied"
              : "camera_start_failed";
      return errorResponse(id, code, camera.lastError());
    }
    const std::vector<int> openSet = camera.activeCameraSet();
    std::ostringstream result;
    result << "{\"ok\":true,\"program_index\":" << camera.activeCameraIndex()
           << ",\"open\":[";
    for (size_t i = 0; i < openSet.size(); ++i) {
      result << (i ? "," : "") << openSet[i];
    }
    result << "]}";
    return okResponse(id, result.str());
  }

  // Conference: cut the program feed to an already-open camera (seamless).
  if (method == "camera.program_select") {
    const std::string stableKey = extractStringField(line, "stable_key");
    const int cameraIndex =
        resolveCameraIndex(camera, stableKey, extractIntField(line, "camera_index", 0));
    if (cameraIndex < 0) {
      return errorResponse(id, "camera_program_select_failed",
                           "Requested camera stable_key is not available.");
    }
    if (!camera.setProgramCamera(cameraIndex)) {
      return errorResponse(id, "camera_program_select_failed",
                           camera.lastError());
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    state.activeCameraIndex = camera.activeCameraIndex();
    markProgramDirty(state);
    return okResponse(
        id, "{\"ok\":true,\"program_index\":" + std::to_string(cameraIndex) +
                "}");
  }

  // Conference: draw an open camera as picture-in-picture (-1 = off).
  if (method == "camera.pip_set") {
    const int cameraIndex = extractIntField(line, "camera_index", -1);
    std::lock_guard<std::mutex> lock(state.mutex);
    state.pipCameraIndex = cameraIndex;
    markProgramDirty(state);
    return okResponse(
        id, "{\"ok\":true,\"pip_index\":" + std::to_string(cameraIndex) + "}");
  }

  // Conference auto-director: per-camera microphone level (0..1) of the open
  // cameras, for the loudest-speaker switching logic.
  if (method == "camera.audio_levels") {
    const std::map<int, float> levels = camera.cameraAudioLevels();
    std::ostringstream result;
    result << "{\"ok\":true,\"levels\":{";
    bool first = true;
    for (const auto &entry : levels) {
      result << (first ? "" : ",") << "\"" << entry.first
             << "\":" << entry.second;
      first = false;
    }
    result << "}}";
    return okResponse(id, result.str());
  }

  // Conference auto-director on/off (+ optional speech threshold). The pipeline
  // loop reads these flags and cuts the program to the loudest camera.
  if (method == "camera.auto_director") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.autoDirectorEnabled =
        extractBoolField(line, "enabled", state.autoDirectorEnabled);
    const double threshold =
        extractDoubleField(line, "threshold", state.autoDirectorThreshold);
    if (threshold > 0.0 && threshold < 1.0) {
      state.autoDirectorThreshold = static_cast<float>(threshold);
    }
    std::ostringstream result;
    result << "{\"ok\":true,\"auto_director\":"
           << (state.autoDirectorEnabled ? "true" : "false")
           << ",\"threshold\":" << state.autoDirectorThreshold << "}";
    return okResponse(id, result.str());
  }

  if (method == "keyer.get") {
    std::lock_guard<std::mutex> lock(state.mutex);
    std::ostringstream result;
    result << "{\"settings\":{\"enabled\":" << (state.keyerEnabled ? "true" : "false")
           << ",\"model\":\"" << jsonEscape(state.requestedKeyerModel) << "\",\"background_type\":\"mode\",\"background_mode\":\""
           << jsonEscape(state.backgroundMode)
           << "\",\"background_asset_id\":" << nullableJsonString(state.backgroundAssetId)
           << ",\"background_template_id\":" << nullableJsonString(state.backgroundTemplateId)
           << ",\"background_image_set\":" << (state.backgroundImagePath.empty() ? "false" : "true")
           << ",\"quality_mode\":\"" << jsonEscape(state.qualityMode)
           << "\",\"performance_mode\":\"" << jsonEscape(state.performanceMode)
           << "\",\"mask_erode_px\":" << state.maskErodePx
           << ",\"mask_dilate_px\":" << state.maskDilatePx
           << ",\"mask_feather_px\":" << state.maskFeatherPx
           << ",\"dynamic_dilation\":" << (state.dynamicDilation ? "true" : "false")
           << ",\"temporal_blend_enabled\":" << (state.temporalBlendEnabled ? "true" : "false")
           << ",\"edge_stabilization_enabled\":" << (state.edgeStabilizationEnabled ? "true" : "false")
           << ",\"edge_stabilization_strength\":" << state.edgeStabilizationStrength
           << ",\"fresh_mask_age_ms\":" << state.degradationSettings.freshMaskAgeMs
           << ",\"max_mask_age_ms\":" << state.degradationSettings.maxMaskAgeMs << "},"
           << "\"status\":{\"active_keyer\":\"" << jsonEscape(state.activeKeyer)
           << "\",\"fallback_active\":" << (state.fallbackActive ? "true" : "false")
           << ",\"keyer_degraded\":" << (state.keyerDegraded ? "true" : "false")
           << ",\"keyer_ready\":" << (state.keyerReady ? "true" : "false")
           << ",\"fallback_reason\":" << (state.fallbackReason.empty() ? "null" : "\"" + jsonEscape(state.fallbackReason) + "\"")
           << ",\"degradation_stage\":\"" << jsonEscape(state.degradationStage)
           << "\",\"empty_valid\":"
           << (state.degradationStage == "no_subject" ||
                       state.degradationStage == "background_only"
                   ? "true"
                   : "false")
           << ",\"no_subject\":"
           << (state.degradationStage == "no_subject" ? "true" : "false")
           << ",\"compositor\":\"" << jsonEscape(state.compositorBackend)
           << "\",\"gpu_adapter\":" << (state.gpuAdapter.empty() ? "null" : "\"" + jsonEscape(state.gpuAdapter) + "\"")
           << ",\"compositor_adapter\":" << (state.compositorAdapter.empty() ? "null" : "\"" + jsonEscape(state.compositorAdapter) + "\"")
           << ",\"stale_mask_active\":" << (state.staleMaskActive ? "true" : "false")
           << ",\"model\":\"" << jsonEscape(state.requestedKeyerModel)
           << "\",\"backend\":\"" << jsonEscape(state.keyerBackend)
           << "\",\"quality_mode\":\"" << jsonEscape(state.activeQualityMode)
           << "\",\"performance_mode\":\"" << jsonEscape(state.performanceMode)
           << "\",\"active_performance_mode\":" << (state.activePerformanceMode.empty() ? "null" : "\"" + jsonEscape(state.activePerformanceMode) + "\"")
           << ",\"provider\":" << (state.provider.empty() ? "null" : "\"" + jsonEscape(state.provider) + "\"")
           << ",\"inference_ms\":" << (state.inferenceMs >= 0.0 ? std::to_string(state.inferenceMs) : "null")
           << ",\"model_hash_ok\":" << nullableJsonBool(state.modelHashOk)
           << ",\"model_path\":" << (state.modelPath.empty() ? "null" : "\"" + jsonEscape(state.modelPath) + "\"")
           << ",\"pipeline_mode\":\"" << jsonEscape(state.pipelineMode)
           << "\",\"keyer_pipeline_mode\":" << (state.keyerPipelineMode.empty() ? "null" : "\"" + jsonEscape(state.keyerPipelineMode) + "\"")
           << ",\"preview_clients\":" << state.previewClientCount
           << ",\"vcam_clients\":" << state.vcamClientCount
           << ",\"vcam_transport_status\":\""
           << jsonEscape(state.vcamTransport == "shm" && vcamShm != nullptr &&
                                 !vcamShm->active()
                             ? "shm_pending"
                             : state.vcamTransport)
           << "\""
           << ",\"program_dirty\":" << (state.programDirty ? "true" : "false")
           << ",\"graphics_dirty\":" << (state.graphicsDirty ? "true" : "false")
           << ",\"rendered_frames\":" << state.renderedFrames
           << ",\"reused_frames\":" << state.reusedFrames
           << ",\"published_preview_frames\":" << state.publishedPreviewFrames
           << ",\"written_framebus_frames\":" << state.writtenFramebusFrames
           << ",\"metrics\":" << keyerMetricsJson(state.keyerMetrics) << "}}";
    return okResponse(id, result.str());
  }

  if (method == "keyer.configure") {
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      const std::string signatureBefore = keyerConfigSignature(state);
      state.keyerEnabled = extractBoolField(line, "enabled", state.keyerEnabled);
      const std::string model = extractStringField(line, "model");
      if (!model.empty()) {
        state.requestedKeyerModel = model;
      }
      const std::string backgroundMode = extractStringField(line, "background_mode");
      if (!backgroundMode.empty()) {
        state.backgroundMode = backgroundMode;
      }
      // Sent with every keyer configure (empty string clears the image).
      // Presence-guarded: several callers (builder live-test start, the
      // connections/buttons pages, conference safety nets) send keyer patches
      // WITHOUT this field — that must keep the current background, otherwise
      // every such patch silently wipes it back to default. Only an explicit
      // empty string clears the image.
      if (line.find("\"background_image_path\"") != std::string::npos) {
        state.backgroundImagePath = extractStringField(line, "background_image_path");
      }
      if (line.find("\"background_asset_id\"") != std::string::npos) {
        state.backgroundAssetId = extractStringField(line, "background_asset_id");
      }
      if (line.find("\"background_template_id\"") != std::string::npos) {
        state.backgroundTemplateId = extractStringField(line, "background_template_id");
      }
      const std::string qualityMode = extractStringField(line, "quality_mode");
      if (!qualityMode.empty()) {
        state.qualityMode = normalizedQualityMode(qualityMode);
        state.activeQualityMode = state.qualityMode;
      }
      const std::string performanceMode = extractStringField(line, "performance_mode");
      if (!performanceMode.empty()) {
        state.performanceMode = normalizedPerformanceMode(performanceMode);
      }
      state.maskErodePx = clampedDouble(extractDoubleField(line, "mask_erode_px", state.maskErodePx), 0.0, 3.0);
      state.maskDilatePx = clampedPixelRadius(
          extractIntField(line, "mask_dilate_px", static_cast<int>(state.maskDilatePx)), 8u);
      state.maskFeatherPx = clampedPixelRadius(
          extractIntField(line, "mask_feather_px", static_cast<int>(state.maskFeatherPx)), 3u);
      state.dynamicDilation = extractBoolField(line, "dynamic_dilation", state.dynamicDilation);
      state.temporalBlendEnabled = extractBoolField(line, "temporal_blend_enabled", state.temporalBlendEnabled);
      state.edgeStabilizationEnabled =
          extractBoolField(line, "edge_stabilization_enabled", state.edgeStabilizationEnabled);
      state.edgeStabilizationStrength =
          clampedDouble(extractDoubleField(line, "edge_stabilization_strength", state.edgeStabilizationStrength), 0.0, 1.0);
      KeyerDegradationSettings degradation = state.degradationSettings;
      degradation.freshMaskAgeMs = extractDoubleField(line, "fresh_mask_age_ms", degradation.freshMaskAgeMs);
      degradation.maxMaskAgeMs = extractDoubleField(line, "max_mask_age_ms", degradation.maxMaskAgeMs);
      state.degradationSettings = normalizedDegradationSettings(degradation);
      if (keyerConfigSignature(state) != signatureBefore) {
        state.activeKeyer = "passthrough";
        state.fallbackActive = true;
        state.fallbackReason = state.keyerEnabled ? state.requestedKeyerModel + "_pending" : "keyer_disabled";
        state.keyerBackend = "passthrough";
        state.degradationStage = "fresh";
        state.staleMaskActive = false;
        state.provider.clear();
        state.inferenceMs = -1.0;
        state.keyerMetrics = KeyerMetrics{};
        markProgramDirty(state);
      }
    }
    return handleRpc("{\"id\":\"" + id + "\",\"method\":\"keyer.get\"}",
                     state, camera, screen, previewFrames, recorder, vcamShm,
                     options, running);
  }

  if (method == "keyer.reset") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.keyerEnabled = false;
    state.activeKeyer = "passthrough";
    state.fallbackActive = true;
    state.fallbackReason = "keyer_disabled";
    state.keyerBackend = "passthrough";
    state.qualityMode = "balanced";
    state.activeQualityMode = "balanced";
    state.backgroundImagePath.clear();
    state.backgroundAssetId.clear();
    state.backgroundTemplateId.clear();
    state.performanceMode = kDefaultKeyerPerformanceMode;
    state.maskErodePx = 0.0;
    state.maskDilatePx = 0u;
    state.maskFeatherPx = 0u;
    state.dynamicDilation = false;
    state.temporalBlendEnabled = true;
    state.edgeStabilizationEnabled = true;
    state.edgeStabilizationStrength = 0.35;
    state.degradationSettings = KeyerDegradationSettings{};
    state.degradationStage = "fresh";
    state.staleMaskActive = false;
    state.provider.clear();
    state.inferenceMs = -1.0;
    state.keyerMetrics = KeyerMetrics{};
    markProgramDirty(state);
    return okResponse(id, "{\"ok\":true,\"active_keyer\":\"passthrough\"}");
  }

  if (method == "program.get") {
    const std::string section = extractStringField(line, "section");
    if (!isProgramSection(section)) {
      return errorResponse(id, "invalid_program_section", "Unknown program section: " + section);
    }
    std::lock_guard<std::mutex> lock(state.mutex);
    return okResponse(id, programSectionJson(state, section));
  }

  if (method == "program.update") {
    const std::string section = extractStringField(line, "section");
    const std::string values = extractObjectField(line, "values");
    if (!isProgramSection(section)) {
      return errorResponse(id, "invalid_program_section", "Unknown program section: " + section);
    }
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      updateProgramSection(state, section, values);
      markProgramDirty(state, section == "graphics");
    }
    return okResponse(id, "{\"ok\":true,\"section\":\"" + jsonEscape(section) + "\"}");
  }

  if (method == "output.framebus.status") {
    std::lock_guard<std::mutex> lock(state.mutex);
    std::ostringstream result;
    result << "{\"enabled\":true,\"running\":" << (state.framebusRunning ? "true" : "false")
           << ",\"name\":\"" << jsonEscape(options.framebusName) << "\",\"last_error\":null}";
    return okResponse(id, result.str());
  }

  // The FrameBus output (shared memory, read by the conference display
  // output) and the raw-frame TCP stream (read by the virtual-camera
  // consumers) are independent outputs: toggling one must not black out the
  // other.
  if (method == "output.framebus.start") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.framebusRunning = true;
    markProgramDirty(state);
    return okResponse(id, "{\"enabled\":true,\"running\":true}");
  }

  if (method == "output.framebus.stop") {
    std::lock_guard<std::mutex> lock(state.mutex);
    state.framebusRunning = false;
    markProgramDirty(state);
    return okResponse(id, "{\"enabled\":true,\"running\":false}");
  }

  if (method == "output.vcam.raw.start") {
    std::string transport;
    {
      std::lock_guard<std::mutex> lock(state.mutex);
      state.vcamRawRunning = true;
#if defined(_WIN32)
      if (state.vcamTransport == "shm") {
        if (state.vcamWriterGeneration == 0u) {
          state.vcamWriterGeneration = initialVcamWriterGeneration();
        } else {
          ++state.vcamWriterGeneration;
        }
      }
#else
      if (state.vcamTransport == "shm") {
        ++state.vcamWriterGeneration;
      }
#endif
      transport = state.vcamTransport;
      markProgramDirty(state);
    }
    return okResponse(id, std::string("{\"enabled\":true,\"running\":true,\"transport\":\"") +
                              jsonEscape(transport) + "\"}");
  }

  if (method == "output.vcam.raw.stop") {
    previewFrames.clear();
    std::lock_guard<std::mutex> lock(state.mutex);
    state.vcamRawRunning = false;
    (void)vcamShm;
    markProgramDirty(state);
    return okResponse(id, std::string("{\"enabled\":true,\"running\":false,\"transport\":\"") +
                              jsonEscape(state.vcamTransport) + "\"}");
  }

  if (method == "output.framebus.configure") {
    return okResponse(id, "{\"ok\":true}");
  }

  if (method == "output.vcam.start") {
    std::string vcamError;
    if (startVirtualCamera(vcamError)) {
      return okResponse(id, "{\"ok\":true,\"active\":true}");
    }
    return errorResponse(id, "vcam_start_failed", vcamError);
  }

  if (method == "output.vcam.stop") {
    stopVirtualCamera();
    return okResponse(id, "{\"ok\":true,\"active\":false}");
  }

  if (method == "output.vcam.status") {
    const VcamStatus vcam = virtualCameraStatus();
    std::ostringstream result;
    result << "{\"active\":" << (vcam.active ? "true" : "false")
           << ",\"supported\":" << (vcam.supported ? "true" : "false")
           << ",\"transport\":\"" << jsonEscape(vcam.transport) << "\""
           << ",\"last_error\":"
           << (vcam.lastError.empty() ? "null"
                                      : "\"" + jsonEscape(vcam.lastError) + "\"")
           << "}";
    return okResponse(id, result.str());
  }

  return errorResponse(id, "unknown_method", "Unknown meeting-helper method: " + method);
}

// The socket / named-pipe accept loop lives in helper-common (shared with the
// PGM helper); this keeps the meeting-specific dispatch and the transport apart.
void runControlServer(const std::string &socketPath,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      MeetingRecorder &recorder,
                      const Options &options,
                      std::atomic<bool> &running,
                      const std::function<void()> &onListening,
                      VcamShmRingWin *vcamShm,
                      ProgramStream *programStream) {
  broadify::helper::RpcTransportCallbacks callbacks;
  callbacks.handle = [&](const std::string &line) {
    return handleRpc(line, state, camera, screen, previewFrames, recorder, vcamShm, options, running, programStream);
  };
  callbacks.emitEvent = [](const std::string &jsonLine) { emitHelperEvent(jsonLine); };
  callbacks.onListening = onListening;
  broadify::helper::runLineRpcServer(socketPath, running, callbacks);
}

}  // namespace broadify::meeting
