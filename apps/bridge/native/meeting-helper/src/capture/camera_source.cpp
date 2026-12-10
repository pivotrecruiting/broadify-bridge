#include "capture/camera_source.h"

#include "util/json_utils.h"

#include <sstream>

namespace broadify::meeting {

std::string cameraToJson(const CameraInfo &camera) {
  std::ostringstream out;
  out << "{\"camera_index\":" << camera.cameraIndex
      << ",\"label\":\"" << jsonEscape(camera.label)
      << "\",\"camera_id\":\"" << jsonEscape(camera.cameraId)
      << "\",\"display_name\":\"" << jsonEscape(camera.displayName)
      << "\",\"stable_key\":\"" << jsonEscape(camera.stableKey)
      << "\",\"backend\":\"" << jsonEscape(camera.backend)
      << "\",\"device_name\":\"" << jsonEscape(camera.deviceName)
      << "\",\"is_builtin_camera_candidate\":" << (camera.builtinCandidate ? "true" : "false")
      << ",\"is_virtual_camera_candidate\":" << (camera.virtualCandidate ? "true" : "false")
      << ",\"is_continuity_camera_candidate\":" << (camera.continuityCandidate ? "true" : "false")
      << ",\"available\":" << (camera.available ? "true" : "false")
      << ",\"active\":" << (camera.active ? "true" : "false");
  if (camera.uhdFps) {
    out << ",\"uhd_fps\":[";
    for (size_t i = 0; i < camera.uhdFps->size(); ++i) {
      out << (i > 0 ? "," : "") << (*camera.uhdFps)[i];
    }
    out << "]";
  }
  out << "}";
  return out.str();
}

std::string camerasToJson(const std::vector<CameraInfo> &cameras) {
  std::ostringstream out;
  out << "[";
  for (size_t i = 0; i < cameras.size(); ++i) {
    if (i > 0) {
      out << ",";
    }
    out << cameraToJson(cameras[i]);
  }
  out << "]";
  return out.str();
}

std::string cameraCaptureFormatToJson(
    const std::optional<CameraCaptureFormat> &format) {
  if (!format) {
    return "null";
  }
  std::ostringstream out;
  out.precision(10);
  out << "{\"width\":" << format->width
      << ",\"height\":" << format->height
      << ",\"fps\":" << format->fps
      << ",\"requested_fps\":" << format->requestedFps
      << ",\"match\":\"" << jsonEscape(format->match) << "\"";
  if (format->draw) {
    const CameraCaptureDraw &draw = *format->draw;
    std::ostringstream scale;
    scale.setf(std::ios::fixed);
    scale.precision(3);
    scale << draw.scaleFactor;
    out << ",\"requested_width\":" << draw.requestedWidth
        << ",\"requested_height\":" << draw.requestedHeight
        << ",\"rotation\":" << draw.rotation
        << ",\"fit\":\"" << jsonEscape(draw.fit) << "\""
        << ",\"scale_factor\":" << scale.str()
        << ",\"upscaled\":" << (draw.upscaled ? "true" : "false")
        << ",\"upscale_reason\":"
        << (draw.upscaleReason.empty() ? std::string("null")
                                       : "\"" + jsonEscape(draw.upscaleReason) + "\"");
  }
  out << "}";
  return out.str();
}

std::string cameraStreamStatusToJson(const std::vector<CameraStreamStatus> &streams) {
  std::ostringstream out;
  out << "[";
  for (size_t i = 0; i < streams.size(); ++i) {
    const CameraStreamStatus &stream = streams[i];
    out << (i > 0 ? "," : "") << "{\"camera_index\":" << stream.cameraIndex
        << ",\"stable_key\":\"" << jsonEscape(stream.stableKey) << "\""
        << ",\"frames\":" << stream.frames
        << ",\"last_frame_age_ms\":"
        << (stream.lastFrameAgeMs < 0 ? std::string("null")
                                      : std::to_string(stream.lastFrameAgeMs))
        << ",\"pending\":" << (stream.pending ? "true" : "false") << "}";
  }
  out << "]";
  return out.str();
}

}  // namespace broadify::meeting
