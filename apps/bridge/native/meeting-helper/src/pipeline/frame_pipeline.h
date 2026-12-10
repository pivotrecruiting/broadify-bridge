#pragma once

#include "capture/camera_source.h"
#include "capture/screen_capture_source.h"
#include "common/options.h"
#include "preview/preview_frame_store.h"
#include "preview/vcam_shm_ring_win.h"
#if defined(_WIN32)
#include "preview/vcam_shm_publisher.h"
#endif
#include "state/meeting_state.h"

#include <atomic>

namespace broadify::meeting {

class MeetingRecorder;

void runFramePipeline(const Options &options,
                      MeetingState &state,
                      CameraSource &camera,
                      ScreenCaptureSource &screen,
                      PreviewFrameStore &previewFrames,
                      VcamShmRingWin *vcamShm,
#if defined(_WIN32)
                      VcamShmPublisher *vcamShmPublisher,
#endif
                      MeetingRecorder &recorder,
                      std::atomic<bool> &running);

}  // namespace broadify::meeting
