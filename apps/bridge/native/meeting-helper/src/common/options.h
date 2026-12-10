#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace broadify::meeting {

struct Options {
  bool run = false;
  // Standalone keyer benchmark (--keyer-self-test): time MODNet inference per
  // input-size mode and exit, instead of running the meeting pipeline.
  bool keyerSelfTest = false;
  // Recorder capability probe (--probe-recording): print the hardware video
  // encoders of this machine as one JSON line and exit (recorder/recording_probe.h).
  bool probeRecording = false;
  // Camera lab (--camera-lab): a guided measurement that opens the real
  // cameras without the bridge and prints JSON lines (lab/camera_lab.h);
  // with --synthetic-cameras the test cameras instead. Never passed by the
  // bridge.
  bool cameraLab = false;
  bool vcamShmSelfTest = false;
  bool vcamShmReaderSelfTest = false;
  bool vcamShmSelfTestLocalNamespace = false;
  std::string vcamShmSelfTestControlName;
  std::string framebusName = "broadify-meeting-framebus";
  std::string controlSocket;
  // Bridge PID for the orphan watchdog; -1 = not provided.
  int parentPid = -1;
  std::string modelsDir;
  // Sidecar file mirroring helper JSON events; empty disables. On macOS the
  // `open`-based launch swallows stdio, so this is the surviving channel.
  std::string eventLogPath;
  uint32_t width = 1920;
  uint32_t height = 1080;
  uint32_t fps = 30;
  uint16_t previewPort = 9123;
  uint16_t vcamFramePort = 18787;
  // --camera-uhd-portrait-max-fps: highest program frame rate at which a
  // portrait program may capture an upright camera in 4K (planCameraCapture,
  // ADR-0010 addendum 2026-11-26). 0 = not given: this host does not capture
  // 4K for a portrait program (upscale_reason "host"). The bridge passes it
  // only where `camera_uhd_portrait` is released.
  uint32_t cameraUhdPortraitMaxFps = 0;
  // --synthetic-cameras: scripted test cameras instead of the platform
  // backend (capture/camera_synthetic.h), plus the camera.synthetic.fault
  // RPC. Tests and soak runs only; never set by the bridge.
  bool syntheticCameras = false;
  // --stall-recovery 0|1: the program loop reopens a camera that delivers no
  // frame (camera_stall_watch.h). On by default on macOS, off on Windows
  // until its backend is reworked after a device measurement; the bridge
  // passes the flag only for BROADIFY_MEETING_STALL_RECOVERY.
#if defined(_WIN32)
  bool stallRecovery = false;
#else
  bool stallRecovery = true;
#endif
};

// Size requested from the capture backends (camera modes, screen capture
// bounds) for a program canvas. Capture devices only offer landscape modes,
// so a portrait canvas (1080x1920) still asks for the landscape equivalent
// (1920x1080) and the compositor cover-fits the result; a landscape canvas is
// returned unchanged.
struct CaptureRequestSize {
  uint32_t width = 0;
  uint32_t height = 0;
};
CaptureRequestSize captureRequestSize(const Options &options);

// The process arguments as UTF-8. On Windows `main(argc, argv)` is ANSI, so
// the wide command line (GetCommandLineW + CommandLineToArgvW) is decoded
// instead; a user name with an umlaut in --models-dir / --event-log then
// matches the UTF-8 paths the control JSON carries. Other platforms copy argv.
std::vector<std::string> processArgumentsUtf8(int argc, char **argv);

// Environment variable as UTF-8 (GetEnvironmentVariableW on Windows,
// std::getenv elsewhere). Empty string when unset or empty.
std::string getenvUtf8(const char *name);

// Parses UTF-8 arguments (args[0] is the program name) on top of the
// MEETING_* environment defaults.
Options parseOptions(const std::vector<std::string> &args);
// Convenience wrapper: processArgumentsUtf8 + parseOptions.
Options parseOptions(int argc, char **argv);

}  // namespace broadify::meeting
