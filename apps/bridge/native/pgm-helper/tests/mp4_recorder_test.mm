// The recorder with the real hardware encoder: a session that is set up again
// in the middle continues the same file, and a volume without room is refused
// and ends a running recording with a file that plays.
#import <AVFoundation/AVFoundation.h>

#include "live_stream/bitrate_ladder.h"
#include "live_stream/video_encoder.h"
#include "recorder/mp4_recorder.h"

#include <cstdlib>
#include <iostream>
#include <string>
#include <unistd.h>

using namespace broadify::pgm;

static void fail(const std::string &m) { std::cerr << "mp4_recorder_test failed: " << m << std::endl; std::exit(1); }

static CVPixelBufferRef makeBuffer(uint8_t luma) {
  CVPixelBufferRef buffer = nullptr;
  NSDictionary *attrs = @{(id)kCVPixelBufferIOSurfacePropertiesKey : @{}};
  if (CVPixelBufferCreate(nullptr, 1280, 720, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange, (__bridge CFDictionaryRef)attrs, &buffer) != kCVReturnSuccess) fail("pixel buffer");
  CVPixelBufferLockBaseAddress(buffer, 0);
  memset(CVPixelBufferGetBaseAddressOfPlane(buffer, 0), luma, CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) * 720);
  memset(CVPixelBufferGetBaseAddressOfPlane(buffer, 1), 128, CVPixelBufferGetBytesPerRowOfPlane(buffer, 1) * 360);
  CVPixelBufferUnlockBaseAddress(buffer, 0);
  return buffer;
}

static void encodeFrames(VideoEncoder &encoder, int from, int count) {
  for (int i = from; i < from + count; ++i) {
    CVPixelBufferRef buffer = makeBuffer(static_cast<uint8_t>(40 + i % 150));
    CapturedFrame frame;
    frame.pixelBuffer = buffer;
    frame.width = 1280;
    frame.height = 720;
    frame.captureNs = 1'000'000'000ULL + static_cast<uint64_t>(i) * 1'000'000'000ULL / 30;
    if (!encoder.encode(frame, false)) fail("encode");
    CVPixelBufferRelease(buffer);
  }
}

/** Decodes the whole file and returns the number of pictures. */
static int decodedFrames(const std::string &path) {
  AVURLAsset *asset = [AVURLAsset URLAssetWithURL:[NSURL fileURLWithPath:@(path.c_str())] options:nil];
  dispatch_semaphore_t loaded = dispatch_semaphore_create(0);
  __block AVAssetTrack *track = nil;
  [asset loadTracksWithMediaType:AVMediaTypeVideo completionHandler:^(NSArray<AVAssetTrack *> *tracks, NSError *) {
    track = tracks.firstObject;
    dispatch_semaphore_signal(loaded);
  }];
  dispatch_semaphore_wait(loaded, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC));
  if (track == nil) return 0;
  AVAssetReader *reader = [AVAssetReader assetReaderWithAsset:asset error:nil];
  AVAssetReaderTrackOutput *output = [AVAssetReaderTrackOutput assetReaderTrackOutputWithTrack:track
      outputSettings:@{(id)kCVPixelBufferPixelFormatTypeKey : @(kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange)}];
  [reader addOutput:output];
  [reader startReading];
  int frames = 0;
  while (CMSampleBufferRef sample = [output copyNextSampleBuffer]) {
    frames += CMSampleBufferGetImageBuffer(sample) != nullptr ? 1 : 0;
    CFRelease(sample);
  }
  return reader.status == AVAssetReaderStatusCompleted ? frames : -1;
}

int main() {
  @autoreleasepool {
    char dir[] = "/tmp/broadify-pgm-recorder-XXXXXX";
    if (mkdtemp(dir) == nullptr) fail("mkdtemp");
    const std::string path = std::string(dir) + "/a.mp4";

    Mp4Recorder recorder;
    auto encoder = broadify::live::createHardwareEncoder();
    encoder->onAccessUnit = [&](EncodedAccessUnit &&unit) {
      recorder.appendVideo(unit);
      releaseEncodedSample(unit);
    };
    const EncodeTarget target = selectRecordingTarget(1280, 720, 30, 1);
    std::string code;
    std::string error;
    if (!encoder->configure(target, code, error)) {
      std::cout << "mp4_recorder_test skipped: " << error << std::endl;
      rmdir(dir);
      return 0;
    }

    // No room at the start: refused, nothing is left behind.
    if (recorder.start(path, false, {UINT64_MAX, 0}, error)) fail("a full volume must be refused");
    if (recorder.status().failure != kRecordingDiskFull || recorder.isActive()) fail("refusal reason");
    if (access((path + ".part").c_str(), F_OK) == 0) fail("refused start left a file");

    // The encoder is set up again in the middle: one file with all pictures.
    if (!recorder.start(path, false, {}, error)) fail(error);
    encodeFrames(*encoder, 0, 30);
    if (!encoder->configure(target, code, error)) fail(error);
    encodeFrames(*encoder, 30, 30);
    encoder->flush();
    if (recorder.status().frames != 60) fail("written frames: " + std::to_string(recorder.status().frames));
    RecordingResult result = recorder.stop();
    if (!result.ok || result.filePath != path) fail("stop: " + result.error);
    if (const int frames = decodedFrames(path); frames != 60) fail("decoded frames: " + std::to_string(frames));
    unlink(path.c_str());

    // Room runs out: writing stops, the reason is known at once, the file plays.
    if (!recorder.start(path, false, {0, UINT64_MAX}, error)) fail(error);
    encoder->requestKeyframe();
    encodeFrames(*encoder, 60, 30);
    encoder->flush();
    recorder.checkVolume();
    if (recorder.status().failure != kRecordingDiskFull) fail("low disk space not noticed");
    encodeFrames(*encoder, 90, 10);
    encoder->flush();
    result = recorder.stop();
    if (!result.ok) fail("stop after low disk space: " + result.error);
    if (const int frames = decodedFrames(path); frames != 30) fail("decoded frames after low disk space: " + std::to_string(frames));
    unlink(path.c_str());

    // Nothing recorded: no file, and the result says so.
    if (!recorder.start(path, false, {}, error)) fail(error);
    result = recorder.stop();
    if (result.ok || result.error.empty() || !result.filePath.empty()) fail("empty recording");
    if (access((path + ".part").c_str(), F_OK) == 0) fail("empty recording left a file");
    rmdir(dir);
  }
  std::cout << "mp4_recorder_test passed" << std::endl;
  return 0;
}
