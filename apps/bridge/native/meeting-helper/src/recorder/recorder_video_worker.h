#pragma once

#if defined(__APPLE__)

#import <AVFoundation/AVFoundation.h>
#import <CoreMedia/CoreMedia.h>

#include "recorder/recorder_encode_policy.h"
#include "recorder/recorder_frame_mailbox.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <mutex>
#include <optional>
#include <string>
#include <thread>

namespace broadify::meeting {

// lastError() once free disk space ran below Config::diskStopBytes while
// recording. The token web apps already map to "not enough free disk space
// for the recording".
inline constexpr char kRecorderDiskFullError[] = "disk_full";

// Encodes program frames for the macOS meeting recorder on its own thread.
//
// The pipeline tick only hands the RGBA frame to offer() (one memcpy into
// the mailbox, measured ~0.2 ms for 1080p) and returns; this worker performs
// the RGBA->BGRA swizzle into a pooled CVPixelBuffer, the constant-frame-rate
// planning (RecorderFrameClock, fed with the CAPTURE time the tick recorded,
// never the worker's own clock) and the AVAssetWriter append. A frame the
// mailbox had to replace because the encoder fell behind is counted as
// dropped (droppedFrames + mailboxReplaced) and reported through a
// rate-limited "mailbox_replaced" recorder event.
//
// Lifecycle: start() spawns the thread, stop() stops accepting, drains what
// is pending, joins the thread and returns; the owner finishes the writer
// afterwards. Both are idempotent and the destructor stops.
//
// counters() and lastError() never wait for the encoder: the counters are
// atomics and the one lock only guards the error text. The worker waits for
// the encoder (up to one frame interval per sample) without holding it, so
// recording.status, which the bridge polls every 2 s under the recorder
// mutex, cannot stall the program tick or the microphone callback behind a
// busy encoder (review 2026-11-24).
//
// Free disk space while recording (REC-02): with Config::freeDiskBytes set,
// the worker asks it every Config::diskCheckInterval. Below
// Config::diskStopBytes it stops appending for good (writingHalted(); the
// microphone callback checks it too) and reports kRecorderDiskFullError
// through lastError(). The writer never runs into a full disk, so the file
// written so far is finished intact when the recording stops, instead of a
// failed writer whose ".part" file is deleted.
class RecorderVideoWorker {
 public:
  struct Config {
    AVAssetWriter *writer = nil;
    AVAssetWriterInput *videoInput = nil;
    AVAssetWriterInputPixelBufferAdaptor *videoAdaptor = nil;
    CMTime sessionStart = kCMTimeInvalid;
    uint32_t width = 0;
    uint32_t height = 0;
    uint32_t fps = 30;
    bool cfrEnabled = true;
    // Free bytes of the volume the file is written to; nullopt when it
    // cannot be read (then nothing is decided). Unset = no check.
    std::function<std::optional<uint64_t>()> freeDiskBytes;
    // Below this many free bytes writing stops (recorderStopFreeDiskBytes).
    uint64_t diskStopBytes = 0;
    std::chrono::milliseconds diskCheckInterval{2000};
    // Tests only: replaces videoInput.isReadyForMoreMediaData, so a test can
    // hold the worker in its wait for a busy encoder deterministically.
    std::function<bool()> videoInputReadyOverride;
  };

  struct Counters {
    uint64_t offered = 0;           // frames the tick offered
    uint64_t videoFrames = 0;       // samples appended to the writer
    uint64_t duplicatedFrames = 0;  // CFR fill samples among videoFrames
    uint64_t droppedFrames = 0;     // mailbox replacements + CFR drops
    uint64_t queuedFrames = 0;      // pending in the mailbox right now
    uint64_t mailboxReplaced = 0;   // part of droppedFrames
  };

  explicit RecorderVideoWorker(Config config);
  ~RecorderVideoWorker();

  RecorderVideoWorker(const RecorderVideoWorker &) = delete;
  RecorderVideoWorker &operator=(const RecorderVideoWorker &) = delete;

  void start();

  // Pipeline thread. Returns false when the geometry does not match the
  // configured one or the worker is stopped.
  bool offer(const uint8_t *rgba, uint32_t width, uint32_t height,
             uint64_t captureElapsedNs);

  // Stops accepting, drains the mailbox, joins the thread.
  void stop();

  Counters counters() const;

  // First writer failure seen by the worker (REC-02), empty when none.
  std::string lastError() const;

  // True once free disk space fell below Config::diskStopBytes: nothing is
  // appended any more (video here, audio by the recorder's callback).
  bool writingHalted() const;

 private:
  void run();
  void encodeFrame(const RecorderMailboxFrame &frame);
  bool waitForVideoInputReady();
  void noteWriterFailure();
  void checkDiskSpace();
  void setLastErrorOnce(const std::string &error);
  void reportReplacedFrames();

  Config config_;
  RecorderFrameMailbox mailbox_;
  std::thread thread_;
  bool started_ = false;
  bool stopped_ = false;

  // Read by counters() from any thread, written by the worker thread only.
  std::atomic<uint64_t> videoFrames_{0};
  std::atomic<uint64_t> duplicatedFrames_{0};
  std::atomic<uint64_t> cfrDroppedFrames_{0};
  std::atomic<bool> writingHalted_{false};

  // Worker thread only (and stop() after the join).
  RecorderFrameClock frameClock_;
  bool cfrDropLogged_ = false;
  bool cfrDiscontinuityLogged_ = false;
  uint64_t replacedReported_ = 0;
  std::chrono::steady_clock::time_point replacedReportedAt_{};
  std::chrono::steady_clock::time_point diskCheckedAt_{};

  // Guards lastError_ only; never held while waiting for the encoder.
  mutable std::mutex mutex_;
  std::string lastError_;
};

}  // namespace broadify::meeting

#endif  // __APPLE__
