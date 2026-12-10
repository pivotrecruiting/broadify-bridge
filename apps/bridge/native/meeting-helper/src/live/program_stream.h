#pragma once

#include "live_stream/viewer_types.h"

#include <cstddef>
#include <cstdint>
#include <string>

namespace broadify::meeting {

class PreviewFrameStore;
struct MeetingState;

struct ProgramStreamConfig {
  uint32_t width = 1920;
  uint32_t height = 1080;
  uint32_t fps = 30;
};

/**
 * WebRTC stream of the composited program (the picture the virtual camera and
 * the recorder get): hardware H.264 + libdatachannel from the shared
 * live_stream library, one PeerConnection per viewer, answering browser
 * offers the bridge relays (`program.viewer.offer`).
 *
 * Runs on its own thread and pulls frames from PreviewFrameStore, so the
 * frame pipeline (and with it the virtual camera and the recording) never
 * waits for the encoder: without viewers nothing is copied or encoded; with
 * viewers each new program frame goes through the platform's frame converter
 * (program_frame_converter.h) and is handed to the hardware encoder, which
 * encodes asynchronously. macOS: RGBA→BGRA into a pooled, IOSurface-backed
 * CVPixelBuffer in one pass under the store lock, VideoToolbox scales.
 * Windows (build switch BROADIFY_PGM_WINDOWS=1, ADR-0009): the frame is
 * copied out of the store, converted to NV12 on the CPU and scaled by the
 * Media Foundation encoder's input stage; no Media Foundation call happens
 * while the store lock is held. A frame the encoder cannot take is dropped,
 * never queued; an encoder that keeps refusing frames (or reports itself
 * broken) is torn down and set up again (encode_failure_policy.h, status
 * `encoder_restarts`, event `encoder_restarted`), with the pending keyframe
 * request kept. Viewer state changes are emitted as `meeting_viewer_state`
 * helper events. Unsupported (stub) on platforms without the hardware
 * encoder path, i.e. Windows without the build switch: every offer fails
 * with `program_stream_unavailable`.
 */
class ProgramStream {
 public:
  ProgramStream(PreviewFrameStore &frames, MeetingState &state, ProgramStreamConfig config);
  ~ProgramStream();
  ProgramStream(const ProgramStream &) = delete;
  ProgramStream &operator=(const ProgramStream &) = delete;

  void start();
  void stop();

  bool supported() const;
  /** Answer SDP for a recvonly browser offer; throws live::RpcFailure. */
  std::string viewerOffer(const live::ViewerOfferRequest &request);
  void viewerClose(const std::string &viewerId);
  size_t viewerCount() const;
  /** JSON array of live viewers (id, state, candidate type, age). */
  std::string sessionsJson() const;
  /** JSON object: supported, active, viewers, encoder, frame counters. */
  std::string statusJson() const;

  struct Impl;

 private:
  Impl *impl_;
};

}  // namespace broadify::meeting
