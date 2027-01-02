#pragma once

#include "audio/audio_source.h"
#include "common/live_types.h"
#include "live_stream/video_encoder.h"

#include <cstdint>
#include <mutex>
#include <string>

#if defined(__APPLE__)
#include <CoreMedia/CoreMedia.h>
#endif

namespace broadify::pgm {

/** Why a recording can no longer be written (RecordingStatus::failure, `reason` of the `pgm_recording` event). */
inline constexpr char kRecordingDiskFull[] = "disk_full";
inline constexpr char kRecordingWriteFailed[] = "write_failed";
inline constexpr char kRecordingStalled[] = "stalled";

/** Free space on the target volume: needed to start, and the floor below which writing stops. 0: not checked. */
struct RecordingVolumeLimits {
  uint64_t startBytes = 0;
  uint64_t stopBytes = 0;
};

struct RecordingStatus {
  bool active = false;
  std::string filePath;
  uint64_t startedAtMs = 0;
  uint64_t bytes = 0;
  /** Frames written to the file. */
  uint64_t frames = 0;
  /** Set once nothing is written any more; stays until the next start. */
  std::string failure;
  std::string error;
};

struct RecordingResult {
  bool ok = true;
  /** The finished file, or the unfinished `.part` when it could not be finished; empty when nothing was written. */
  std::string filePath;
  std::string error;
};

/**
 * Records the program as MP4 from the engine's dedicated recording encoder
 * (VideoToolbox H.264 High, ADR-0006): the encoder's samples are written
 * through unchanged (passthrough input with the encoder's format description,
 * no second encode in the container), audio goes in as AAC from the captured
 * PCM sample buffers. The session starts at the first keyframe; audio before
 * that is dropped. Writes <path>.part and renames on a clean stop; the
 * finalize step is bounded by the shared kRecorderFinalizeTimeoutMs.
 * A recording that can no longer be written says so in status().failure and
 * drops everything after that; the owner looks and calls stop(), which
 * finishes the file as far as it goes.
 */
class Mp4Recorder {
 public:
  Mp4Recorder();
  ~Mp4Recorder();
  Mp4Recorder(const Mp4Recorder &) = delete;
  Mp4Recorder &operator=(const Mp4Recorder &) = delete;

  /** False where the platform has no recording backend (mp4_recorder_stub.cpp); `start` then always fails. */
  static bool supported();

  bool start(const std::string &filePath, bool withAudio, const RecordingVolumeLimits &limits, std::string &error);
  RecordingResult stop();
  /** Ends writing with `failure` unless the recording has failed already. */
  void fail(const std::string &failure, const std::string &message);
  /** Ends writing when the volume has run below RecordingVolumeLimits::stopBytes. */
  void checkVolume();
  bool isActive() const;
  RecordingStatus status() const;

  /** One access unit of the recording encoder; called on the encoder's thread. The unit stays owned by the caller. */
  void appendVideo(const EncodedAccessUnit &unit);
  /** One captured PCM chunk; called on the audio capture thread. */
  void appendAudio(const AudioChunk &chunk);

#if defined(__APPLE__)
  void appendVideo(CMSampleBufferRef encodedSample, bool keyframe);
  void appendAudio(CMSampleBufferRef pcmSample);
#endif

 private:
  struct Impl;
  Impl *impl_;
};

}  // namespace broadify::pgm
