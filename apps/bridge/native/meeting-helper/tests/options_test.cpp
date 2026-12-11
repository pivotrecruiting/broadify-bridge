// parseOptions must keep UTF-8 argument bytes intact: --models-dir and
// --event-log carry user-profile paths (C:\Users\Jürgen\...) that have to
// match the UTF-8 paths the control JSON hands the helper later.
#include "common/options.h"

#include <cstdlib>
#include <iostream>
#include <string>
#include <vector>

#define CHECK(expr)                                                     \
  do {                                                                  \
    if (!(expr)) {                                                       \
      std::cerr << "CHECK failed at " << __FILE__ << ":" << __LINE__    \
                << ": " << #expr << "\n";                              \
      std::abort();                                                      \
    }                                                                   \
  } while (0)

int main() {
  using broadify::meeting::Options;
  using broadify::meeting::parseOptions;
  using broadify::meeting::processArgumentsUtf8;

  // "\xC3\xBC" is the UTF-8 encoding of U+00FC (u-umlaut).
  const std::string modelsDir = "C:\\Users\\J\xC3\xBCrgen\\m";
  const std::string eventLog = "/tmp/\xC3\xBC/events.log";
  const std::string framebus = "bfy-\xC3\xBC-bus";

  const Options options = parseOptions(std::vector<std::string>{
      "meeting-helper", "--models-dir", modelsDir, "--event-log", eventLog,
      "--framebus-name", framebus, "--width", "1280", "--height", "720",
      "--fps", "25", "--preview-port", "9999", "--parent-pid", "4242",
      "--run"});
  CHECK(options.modelsDir == modelsDir);
  CHECK(options.eventLogPath == eventLog);
  CHECK(options.framebusName == framebus);
  CHECK(options.width == 1280u);
  CHECK(options.height == 720u);
  CHECK(options.fps == 25u);
  CHECK(options.previewPort == 9999u);
  CHECK(options.parentPid == 4242);
  CHECK(options.run);

  // Missing value at the end of the argument list yields an empty string,
  // never a read past the end.
  const Options truncated =
      parseOptions(std::vector<std::string>{"meeting-helper", "--models-dir"});
  CHECK(truncated.modelsDir.empty());
  CHECK(!truncated.run);
  CHECK(!truncated.probeRecording);

  // The recorder capability probe is its own mode, independent of --run.
  const Options probe = parseOptions(
      std::vector<std::string>{"meeting-helper", "--probe-recording"});
  CHECK(probe.probeRecording);
  CHECK(!probe.run);

  // Defaults survive an argument list without flags.
  const Options defaults = parseOptions(std::vector<std::string>{"meeting-helper"});
  CHECK(defaults.width == 1920u);
  CHECK(defaults.height == 1080u);
  CHECK(defaults.fps == 30u);
  CHECK(defaults.previewPort == 9123u);
  CHECK(defaults.parentPid == -1);
  // Without the option a portrait program never captures 4K (host gate).
  CHECK(defaults.cameraUhdPortraitMaxFps == 0u);
  const Options uhdPortrait = parseOptions(std::vector<std::string>{
      "meeting-helper", "--camera-uhd-portrait-max-fps", "30"});
  CHECK(uhdPortrait.cameraUhdPortraitMaxFps == 30u);
  const Options uhdPortraitBad = parseOptions(std::vector<std::string>{
      "meeting-helper", "--camera-uhd-portrait-max-fps", "x"});
  CHECK(uhdPortraitBad.cameraUhdPortraitMaxFps == 0u);
  // Test cameras only on request; the flag takes no value.
  CHECK(!defaults.syntheticCameras);
  const Options synthetic = parseOptions(std::vector<std::string>{
      "meeting-helper", "--synthetic-cameras", "--run"});
  CHECK(synthetic.syntheticCameras);
  CHECK(synthetic.run);
  // The camera lab is its own mode, only on request; the flag takes no value.
  CHECK(!defaults.cameraLab);
  const Options lab = parseOptions(
      std::vector<std::string>{"meeting-helper", "--camera-lab", "--fps", "25"});
  CHECK(lab.cameraLab);
  CHECK(lab.fps == 25u);
  CHECK(!lab.run);
  // Stall recovery: on by default on macOS, off on Windows; 0|1 overrides,
  // anything else keeps the default.
#if defined(_WIN32)
  CHECK(!defaults.stallRecovery);
#else
  CHECK(defaults.stallRecovery);
#endif
  CHECK(!parseOptions(std::vector<std::string>{"meeting-helper", "--stall-recovery", "0"})
             .stallRecovery);
  CHECK(parseOptions(std::vector<std::string>{"meeting-helper", "--stall-recovery", "1"})
            .stallRecovery);
  CHECK(parseOptions(std::vector<std::string>{"meeting-helper", "--stall-recovery", "yes"})
            .stallRecovery == defaults.stallRecovery);

  // Capture backends are always asked for a landscape size: a landscape
  // canvas passes through unchanged, a portrait canvas is transposed.
  {
    using broadify::meeting::CaptureRequestSize;
    using broadify::meeting::captureRequestSize;
    const CaptureRequestSize landscape = captureRequestSize(defaults);
    CHECK(landscape.width == 1920u);
    CHECK(landscape.height == 1080u);
    const CaptureRequestSize small = captureRequestSize(options);
    CHECK(small.width == 1280u);
    CHECK(small.height == 720u);
    const Options portrait = parseOptions(std::vector<std::string>{
        "meeting-helper", "--width", "1080", "--height", "1920"});
    CHECK(portrait.width == 1080u);
    CHECK(portrait.height == 1920u);
    const CaptureRequestSize transposed = captureRequestSize(portrait);
    CHECK(transposed.width == 1920u);
    CHECK(transposed.height == 1080u);
    Options square;
    square.width = 1080u;
    square.height = 1080u;
    const CaptureRequestSize squareSize = captureRequestSize(square);
    CHECK(squareSize.width == 1080u);
    CHECK(squareSize.height == 1080u);
  }

  // The argv wrapper decodes to the same vector shape (args[0] = program).
  // On Windows this reads the real command line of the test process, so only
  // the shape is asserted there; elsewhere the bytes must be identical.
  {
    std::string arg0 = "options_test";
    std::string arg1 = "--models-dir";
    std::string arg2 = modelsDir;
    char *argv[] = {arg0.data(), arg1.data(), arg2.data(), nullptr};
    const std::vector<std::string> args = processArgumentsUtf8(3, argv);
    CHECK(!args.empty());
#if !defined(_WIN32)
    CHECK(args.size() == 3u);
    CHECK(args[1] == arg1);
    CHECK(args[2] == modelsDir);
    const Options viaArgv = parseOptions(3, argv);
    CHECK(viaArgv.modelsDir == modelsDir);
#endif
  }

  std::cout << "options_test passed\n";
  return 0;
}
