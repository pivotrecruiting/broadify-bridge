#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>

#include "recorder/mp4_recorder.h"

#include "helper_common/recording_encode_policy.h"

#include <chrono>
#include <optional>
#include <sys/stat.h>
#include <sys/statvfs.h>

namespace broadify::pgm {

namespace {

std::optional<uint64_t> freeBytesNextTo(const std::string &filePath) {
  const size_t slash = filePath.find_last_of('/');
  const std::string directory = slash == std::string::npos ? "." : filePath.substr(0, slash + 1);
  struct statvfs volume {};
  if (statvfs(directory.c_str(), &volume) != 0) {
    return std::nullopt;
  }
  return static_cast<uint64_t>(volume.f_bavail) * volume.f_frsize;
}

constexpr char kDiskFullMessage[] = "Not enough free disk space for the recording.";

}  // namespace

struct Mp4Recorder::Impl {
  mutable std::mutex mutex;
  AVAssetWriter *writer = nil;
  AVAssetWriterInput *videoInput = nil;
  AVAssetWriterInput *audioInput = nil;
  CMTime sessionStart = kCMTimeInvalid;
  bool active = false;
  bool started = false;  // startWriting + session begun
  bool withAudio = false;
  std::string filePath;
  std::string partPath;
  std::string failure;
  std::string error;
  RecordingVolumeLimits limits;
  uint64_t startedAtMs = 0;
  uint64_t appendedVideo = 0;

  void failLocked(const std::string &reason, const std::string &message) {
    if (active && failure.empty()) {
      failure = reason;
      error = message;
    }
  }

  /** A failed writer (disk gone, I/O error) never recovers and takes no more samples. */
  void noteWriterFailureLocked() {
    if (writer != nil && writer.status == AVAssetWriterStatusFailed) {
      failLocked(kRecordingWriteFailed, writer.error != nil ? [[writer.error localizedDescription] UTF8String] : "The file could not be written.");
    }
  }

  void resetLocked() {
    writer = nil;
    videoInput = nil;
    audioInput = nil;
    sessionStart = kCMTimeInvalid;
    active = false;
    started = false;
    withAudio = false;
    filePath.clear();
    partPath.clear();
    appendedVideo = 0;
  }
};

bool Mp4Recorder::supported() { return true; }

Mp4Recorder::Mp4Recorder() : impl_(new Impl) {}

Mp4Recorder::~Mp4Recorder() {
  stop();
  delete impl_;
}

bool Mp4Recorder::start(const std::string &filePath, bool withAudio, const RecordingVolumeLimits &limits, std::string &error) {
  @autoreleasepool {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (impl_->active) {
      error = "A recording is already running.";
      return false;
    }
    impl_->failure.clear();
    impl_->error.clear();
    const std::optional<uint64_t> freeBytes = limits.startBytes > 0 ? freeBytesNextTo(filePath) : std::nullopt;
    if (freeBytes && *freeBytes < limits.startBytes) {
      error = kDiskFullMessage;
      impl_->failure = kRecordingDiskFull;
      impl_->error = error;
      return false;
    }
    impl_->partPath = filePath + ".part";
    unlink(impl_->partPath.c_str());
    NSError *nsError = nil;
    NSURL *url = [NSURL fileURLWithPath:[NSString stringWithUTF8String:impl_->partPath.c_str()]];
    AVAssetWriter *writer = [[AVAssetWriter alloc] initWithURL:url fileType:AVFileTypeMPEG4 error:&nsError];
    if (writer == nil) {
      error = nsError != nil ? [[nsError localizedDescription] UTF8String] : "Could not create the MP4 writer.";
      impl_->partPath.clear();
      return false;
    }
    writer.shouldOptimizeForNetworkUse = NO;
    if (withAudio) {
      NSDictionary *audioSettings = @{
        AVFormatIDKey : @(kAudioFormatMPEG4AAC),
        AVSampleRateKey : @(48000),
        AVNumberOfChannelsKey : @(2),
        AVEncoderBitRateKey : @(192000),
      };
      AVAssetWriterInput *audioInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeAudio outputSettings:audioSettings];
      audioInput.expectsMediaDataInRealTime = YES;
      if ([writer canAddInput:audioInput]) {
        [writer addInput:audioInput];
        impl_->audioInput = audioInput;
      }
    }
    impl_->writer = writer;
    impl_->filePath = filePath;
    impl_->withAudio = withAudio;
    impl_->active = true;
    impl_->started = false;
    impl_->limits = limits;
    impl_->appendedVideo = 0;
    impl_->startedAtMs = static_cast<uint64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count());
    return true;
  }
}

void Mp4Recorder::appendVideo(const EncodedAccessUnit &unit) { appendVideo(unit.sample, unit.keyframe); }

void Mp4Recorder::appendAudio(const AudioChunk &chunk) { appendAudio(chunk.sample); }

void Mp4Recorder::appendVideo(CMSampleBufferRef sample, bool keyframe) {
  @autoreleasepool {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (!impl_->active || !impl_->failure.empty() || impl_->writer == nil || sample == nullptr) {
      return;
    }
    if (!impl_->started) {
      if (!keyframe) {
        return;  // the file must open on an IDR with its parameter sets
      }
      CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sample);
      if (format == nullptr) {
        return;
      }
      // Passthrough: nil output settings + the encoder's format description, no second encode.
      AVAssetWriterInput *videoInput = [AVAssetWriterInput assetWriterInputWithMediaType:AVMediaTypeVideo outputSettings:nil sourceFormatHint:format];
      videoInput.expectsMediaDataInRealTime = YES;
      if (![impl_->writer canAddInput:videoInput]) {
        impl_->failLocked(kRecordingWriteFailed, "The writer does not take the encoder's format.");
        return;
      }
      [impl_->writer addInput:videoInput];
      impl_->videoInput = videoInput;
      if (![impl_->writer startWriting]) {
        impl_->failLocked(kRecordingWriteFailed, impl_->writer.error != nil ? [[impl_->writer.error localizedDescription] UTF8String] : "startWriting failed");
        return;
      }
      impl_->sessionStart = CMSampleBufferGetPresentationTimeStamp(sample);
      [impl_->writer startSessionAtSourceTime:impl_->sessionStart];
      impl_->started = true;
    }
    if (impl_->writer.status == AVAssetWriterStatusWriting && impl_->videoInput.isReadyForMoreMediaData &&
        [impl_->videoInput appendSampleBuffer:sample]) {
      impl_->appendedVideo += 1;
      return;
    }
    impl_->noteWriterFailureLocked();
  }
}

void Mp4Recorder::appendAudio(CMSampleBufferRef sample) {
  @autoreleasepool {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (!impl_->active || !impl_->failure.empty() || !impl_->started || impl_->audioInput == nil || sample == nullptr) {
      return;
    }
    const CMTime pts = CMSampleBufferGetPresentationTimeStamp(sample);
    if (CMTIME_IS_VALID(pts) && CMTimeCompare(pts, impl_->sessionStart) < 0) {
      return;
    }
    if (impl_->writer.status == AVAssetWriterStatusWriting && impl_->audioInput.isReadyForMoreMediaData) {
      [impl_->audioInput appendSampleBuffer:sample];
    }
  }
}

void Mp4Recorder::fail(const std::string &failure, const std::string &message) {
  std::lock_guard<std::mutex> lock(impl_->mutex);
  impl_->failLocked(failure, message);
}

void Mp4Recorder::checkVolume() {
  std::string path;
  uint64_t stopBytes = 0;
  {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (!impl_->active || impl_->limits.stopBytes == 0) {
      return;
    }
    impl_->noteWriterFailureLocked();
    path = impl_->partPath;
    stopBytes = impl_->limits.stopBytes;
  }
  // Outside the mutex: a volume that does not answer must not hold up the capture thread.
  const std::optional<uint64_t> freeBytes = freeBytesNextTo(path);
  if (freeBytes && *freeBytes < stopBytes) {
    fail(kRecordingDiskFull, kDiskFullMessage);
  }
}

RecordingResult Mp4Recorder::stop() {
  const auto finish = [this](const std::string &filePath, const std::string &error) {
    std::lock_guard<std::mutex> lock(impl_->mutex);
    if (impl_->error.empty()) {
      impl_->error = error;
    }
    return RecordingResult{error.empty(), filePath, error};
  };
  @autoreleasepool {
    AVAssetWriter *writer = nil;
    AVAssetWriterInput *videoInput = nil;
    AVAssetWriterInput *audioInput = nil;
    std::string partPath;
    std::string filePath;
    bool started = false;
    {
      std::lock_guard<std::mutex> lock(impl_->mutex);
      if (!impl_->active) {
        return RecordingResult{};
      }
      writer = impl_->writer;
      videoInput = impl_->videoInput;
      audioInput = impl_->audioInput;
      partPath = impl_->partPath;
      filePath = impl_->filePath;
      started = impl_->started;
      impl_->resetLocked();
    }
    if (!started) {
      // Nothing was written (no keyframe arrived): drop the empty part file.
      unlink(partPath.c_str());
      return finish("", "No frames were recorded.");
    }
    if (writer.status != AVAssetWriterStatusWriting) {
      // A failed writer takes no more calls; what it wrote stays as it is.
      return finish(partPath, writer.error != nil ? [[writer.error localizedDescription] UTF8String] : "The file could not be written.");
    }
    [videoInput markAsFinished];
    [audioInput markAsFinished];
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    [writer finishWritingWithCompletionHandler:^{
      dispatch_semaphore_signal(done);
    }];
    // Bounded like the meeting recorder: below the bridge's pgm.recording.stop
    // RPC timeout (scripts/pgm-helper-release-contract.test.cjs guards it).
    const int64_t finalizeNs = static_cast<int64_t>(broadify::helper::kRecorderFinalizeTimeoutMs) * static_cast<int64_t>(NSEC_PER_MSEC);
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, finalizeNs)) != 0) {
      return finish(partPath, "finishWriting exceeded " + std::to_string(broadify::helper::kRecorderFinalizeTimeoutMs / 1000) + " s");
    }
    if (writer.status != AVAssetWriterStatusCompleted) {
      return finish(partPath, writer.error != nil ? [[writer.error localizedDescription] UTF8String] : "finishWriting failed");
    }
    if (rename(partPath.c_str(), filePath.c_str()) != 0) {
      return finish(partPath, "Could not rename the recording to its final name.");
    }
    return finish(filePath, "");
  }
}

bool Mp4Recorder::isActive() const {
  std::lock_guard<std::mutex> lock(impl_->mutex);
  return impl_->active;
}

RecordingStatus Mp4Recorder::status() const {
  std::lock_guard<std::mutex> lock(impl_->mutex);
  RecordingStatus s;
  s.active = impl_->active;
  s.filePath = impl_->filePath;
  s.startedAtMs = impl_->startedAtMs;
  s.frames = impl_->appendedVideo;
  s.failure = impl_->failure;
  s.error = impl_->error;
  if (impl_->active && !impl_->partPath.empty()) {
    struct stat st {};
    if (stat(impl_->partPath.c_str(), &st) == 0) {
      s.bytes = static_cast<uint64_t>(st.st_size);
    }
  }
  return s;
}

}  // namespace broadify::pgm
