cmake_minimum_required(VERSION 3.22)

# Pin the macOS deployment target so the helper runs on the supported floor
# (13.0). Without this it inherits the build host's SDK default (e.g. 15.0 on
# macos-15 runners), which fails release artifact verification. Must be set
# before project(). Overridable via MEETING_HELPER_MACOSX_DEPLOYMENT_TARGET.
if(APPLE AND NOT DEFINED CMAKE_OSX_DEPLOYMENT_TARGET)
  if(DEFINED ENV{MEETING_HELPER_MACOSX_DEPLOYMENT_TARGET} AND NOT "$ENV{MEETING_HELPER_MACOSX_DEPLOYMENT_TARGET}" STREQUAL "")
    set(CMAKE_OSX_DEPLOYMENT_TARGET "$ENV{MEETING_HELPER_MACOSX_DEPLOYMENT_TARGET}" CACHE STRING "Minimum macOS deployment version")
  else()
    set(CMAKE_OSX_DEPLOYMENT_TARGET "13.0" CACHE STRING "Minimum macOS deployment version")
  endif()
endif()

project(broadify_meeting_helper VERSION 0.1.0 LANGUAGES C CXX)

if(WIN32)
  execute_process(
    COMMAND git rev-parse --short=12 HEAD
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}/../../../.."
    OUTPUT_VARIABLE BROADIFY_BUILD_GIT_SHA
    OUTPUT_STRIP_TRAILING_WHITESPACE
    ERROR_QUIET
  )
  if(BROADIFY_BUILD_GIT_SHA STREQUAL "")
    set(BROADIFY_BUILD_GIT_SHA "unknown")
  endif()
  string(TIMESTAMP BROADIFY_BUILD_TIMESTAMP "%Y-%m-%dT%H:%M:%SZ" UTC)
  configure_file(
    "${CMAKE_CURRENT_SOURCE_DIR}/src/build_stamp.h.in"
    "${CMAKE_CURRENT_BINARY_DIR}/generated/build_stamp.h"
    @ONLY
  )
endif()

set(CMAKE_C_STANDARD 11)
set(CMAKE_C_STANDARD_REQUIRED ON)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

if(DEFINED ENV{MEETING_HELPER_ENABLE_MODNET})
  set(MEETING_HELPER_ENABLE_MODNET "$ENV{MEETING_HELPER_ENABLE_MODNET}")
else()
  set(MEETING_HELPER_ENABLE_MODNET "1")
endif()

# Optional OpenVINO matting backend (Windows only): runs MODNet on Intel
# GPU/NPU where DirectML is slow (UHD 630: ~280ms at 512 via DML). Default
# OFF; dist:win enables it. Vendored deps via
# scripts/prepare-windows-openvino-deps.ps1.
if(DEFINED ENV{MEETING_HELPER_ENABLE_OPENVINO})
  set(MEETING_HELPER_ENABLE_OPENVINO "$ENV{MEETING_HELPER_ENABLE_OPENVINO}")
else()
  set(MEETING_HELPER_ENABLE_OPENVINO "0")
endif()

# Native unit tests (ctest). Default ON; overridable via the environment like
# MEETING_HELPER_ENABLE_MODNET. The tests are stdlib-only and never require
# ONNX Runtime, Metal or MediaFoundation.
if(DEFINED ENV{MEETING_HELPER_BUILD_TESTS})
  set(MEETING_HELPER_BUILD_TESTS "$ENV{MEETING_HELPER_BUILD_TESTS}")
else()
  set(MEETING_HELPER_BUILD_TESTS "1")
endif()

enable_testing()

if(APPLE)
  set(DEFAULT_ONNXRUNTIME_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/onnxruntime/macos-arm64")
elseif(WIN32)
  set(DEFAULT_ONNXRUNTIME_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/onnxruntime/windows-x64")
else()
  set(DEFAULT_ONNXRUNTIME_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/onnxruntime/linux-x64")
endif()

set(BROADIFY_ONNXRUNTIME_ROOT "$ENV{BROADIFY_ONNXRUNTIME_ROOT}" CACHE PATH "Path to vendored ONNX Runtime C/C++ distribution")
if(BROADIFY_ONNXRUNTIME_ROOT STREQUAL "")
  set(BROADIFY_ONNXRUNTIME_ROOT "${DEFAULT_ONNXRUNTIME_ROOT}")
endif()

set(MEETING_HELPER_SOURCES
  ../vcam-helper/Shared/src/framebus_reader.c
  Shared/src/framebus_writer.c
  src/capture/camera_source.cpp
  src/capture/camera_capture_plan.cpp
  src/capture/camera_open_jobs.cpp
  src/capture/camera_synthetic.cpp
  src/capture/capture_format_selection.cpp
  src/capture/liveness_watchdog.cpp
  src/capture/screen_capture_source.cpp
  src/capture/screen_capture_stub.cpp
  src/compose/background_image_cache.cpp
  src/compose/compositor.cpp
  src/compose/d3d_adapter_select.cpp
  src/compose/fitted_image.cpp
  src/compose/media_page_cache.cpp
  src/common/options.cpp
  src/control/control_server.cpp
  src/output/vcam_controller.cpp
  src/keyer/dml_device_input.cpp
  src/keyer/keyer_chain.cpp
  src/keyer/keyer_governor.cpp
  src/keyer/keyer_status_projection.cpp
  src/keyer/matting_backend.cpp
  src/keyer/matting_common.cpp
  src/keyer/model_manifest.cpp
  src/keyer/modnet_keyer.cpp
  src/keyer/openvino_keyer.cpp
  src/keyer/ort_session_options_policy.cpp
  src/lab/camera_lab.cpp
  src/main.cpp
  src/pipeline/compositor_input_selection.cpp
  src/pipeline/frame_pipeline.cpp
  src/pipeline/frame_pipeline_gating.cpp
  src/pipeline/framebus_reader_log_gate.cpp
  src/pipeline/guided_mask_refine.cpp
  src/pipeline/guided_work_size.cpp
  src/pipeline/keyer_cadence.cpp
  src/pipeline/mask_retention.cpp
  src/pipeline/subject_presence.cpp
  src/pipeline/tier_handover.cpp
  src/preview/preview_frame_store.cpp
  src/preview/mjpeg_server.cpp
  src/preview/raw_frame_record.cpp
  src/preview/raw_frame_server.cpp
  src/preview/raw_frame_stream_header.cpp
  src/preview/vcam_shm_layout.cpp
  src/preview/vcam_shm_ring_win.cpp
  src/recorder/recorder_frame_mailbox.cpp
  src/recorder/recording_probe.cpp
  src/util/frame_fit.cpp
  src/util/frame_rotate.cpp
  src/util/sha256.cpp
  src/util/pixel_swizzle.cpp
  src/util/win_qos.cpp
)

if(WIN32)
  list(APPEND MEETING_HELPER_SOURCES
    src/preview/vcam_shm_publisher.cpp
    src/preview/vcam_writer_generation.cpp
  )
endif()

if(APPLE)
  enable_language(OBJCXX)
  list(APPEND MEETING_HELPER_SOURCES
    src/capture/avfoundation_capture_format.mm
    src/capture/camera_avfoundation.mm
    # The camera set logic camera_avfoundation.mm runs on (platform-neutral;
    # the Media Foundation backend moves onto it in Windows package 1).
    src/capture/camera_set_controller.cpp
    src/capture/screen_capture_sck.mm
    src/lab/camera_lab_avfoundation.mm
    src/compose/metal_compositor.mm
    src/compose/metal_device.mm
    src/keyer/vision_keyer.mm
    src/keyer/coreml_keyer.mm
    src/keyer/gpu_mask_refine.mm
    src/recorder/meeting_recorder.mm
    src/recorder/recorder_video_worker.mm
    src/recorder/recorder_writer_factory.mm
    src/recorder/recording_probe_videotoolbox.mm
    src/macos/macos_app.mm
  )
  set_source_files_properties(src/keyer/coreml_keyer.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/keyer/gpu_mask_refine.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/recorder/meeting_recorder.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/recorder/recorder_writer_factory.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/recorder/recorder_video_worker.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/capture/avfoundation_capture_format.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/capture/camera_avfoundation.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/capture/screen_capture_sck.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/lab/camera_lab_avfoundation.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/compose/metal_compositor.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/compose/metal_device.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/keyer/vision_keyer.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
  set_source_files_properties(src/macos/macos_app.mm PROPERTIES
    COMPILE_FLAGS "-fobjc-arc"
  )
elseif(WIN32)
  list(APPEND MEETING_HELPER_SOURCES
    src/capture/camera_mediafoundation.cpp
    src/capture/screen_capture_wgc.cpp
    src/lab/camera_lab_mediafoundation.cpp
    src/recorder/meeting_recorder_mediafoundation.cpp
    src/recorder/recording_probe_mediafoundation.cpp
    src/compose/d3d11_compositor.cpp
  )
  set_source_files_properties(src/capture/screen_capture_wgc.cpp PROPERTIES
    COMPILE_OPTIONS "/permissive-;/bigobj"
  )
else()
  list(APPEND MEETING_HELPER_SOURCES
    src/capture/camera_stub.cpp
    src/recorder/meeting_recorder_stub.cpp
    src/recorder/recording_probe_stub.cpp
  )
endif()

# Shared helper code (RPC transport, ...) - see apps/bridge/native/helper-common.
add_subdirectory(../helper-common helper-common)
# Shared hardware encoder + WebRTC publisher (apps/bridge/native/live-stream), also used by the PGM helper.
add_subdirectory(../live-stream live-stream)

if(TARGET live_stream)
  # Where the real program stream is built (macOS, Windows behind the build
  # switch): what it shares with the PGM helper, taken from that helper's
  # sources so that both go through one implementation. Compiled here: the
  # picked encoder's identity for the stream's event and status. Header only:
  # the pacing of failed encoder set-ups (encoder_retry_backoff.h). The users
  # of this library see the PGM helper's `common` directory and nothing else
  # of that tree (both helpers have e.g. a macos/macos_app.h); only the
  # module's own source is compiled with the tree root, which its include
  # names.
  add_library(program_stream_encoder_info STATIC ../pgm-helper/src/common/encoder_info_json.cpp)
  target_include_directories(program_stream_encoder_info
    PUBLIC ../pgm-helper/src/common
    PRIVATE ../pgm-helper/src
  )
  target_link_libraries(program_stream_encoder_info PUBLIC live_stream_core helper_common)
endif()

if(APPLE)
  # Program stream: portable worker + the VideoToolbox frame converter.
  list(APPEND MEETING_HELPER_SOURCES src/live/program_stream.cpp src/live/program_frame_converter_vt.mm)
  set_source_files_properties(src/live/program_frame_converter_vt.mm PROPERTIES COMPILE_FLAGS "-fobjc-arc")
  add_executable(meeting-helper MACOSX_BUNDLE ${MEETING_HELPER_SOURCES})
  target_link_libraries(meeting-helper PRIVATE live_stream program_stream_encoder_info)
elseif(WIN32 AND TARGET live_stream)
  # Windows behind the build switch (ADR-0009): `live_stream` only exists when
  # live-stream was configured with its WebRTC part (BROADIFY_PGM_WINDOWS=1 or
  # -DLIVE_STREAM_WITH_WEBRTC=ON, see build.ps1). Same worker, NV12 frame
  # converter, Media Foundation encoder and libdatachannel from live_stream.
  list(APPEND MEETING_HELPER_SOURCES src/live/program_stream.cpp src/live/program_frame_converter_nv12.cpp)
  add_executable(meeting-helper ${MEETING_HELPER_SOURCES})
  target_link_libraries(meeting-helper PRIVATE live_stream program_stream_encoder_info)
else()
  list(APPEND MEETING_HELPER_SOURCES src/live/program_stream_stub.cpp)
  add_executable(meeting-helper ${MEETING_HELPER_SOURCES})
  target_link_libraries(meeting-helper PRIVATE live_stream_core)
endif()
target_link_libraries(meeting-helper PRIVATE helper_common)

target_include_directories(meeting-helper PRIVATE
  src
  Shared/include
  ../vcam-helper/Shared/include
  ../framebus/include
  third_party/stb
)
if(WIN32)
  target_include_directories(meeting-helper PRIVATE
    "${CMAKE_CURRENT_BINARY_DIR}/generated"
  )
endif()

if(MEETING_HELPER_ENABLE_MODNET STREQUAL "1")
  find_path(ONNXRUNTIME_INCLUDE_DIR
    NAMES onnxruntime_cxx_api.h
    PATHS "${BROADIFY_ONNXRUNTIME_ROOT}/include"
    NO_DEFAULT_PATH
  )
  find_library(ONNXRUNTIME_LIBRARY
    NAMES onnxruntime libonnxruntime
    PATHS "${BROADIFY_ONNXRUNTIME_ROOT}/lib" "${BROADIFY_ONNXRUNTIME_ROOT}/lib64" "${BROADIFY_ONNXRUNTIME_ROOT}"
    NO_DEFAULT_PATH
  )
  if(NOT ONNXRUNTIME_INCLUDE_DIR OR NOT ONNXRUNTIME_LIBRARY)
    message(FATAL_ERROR
      "MODNet is enabled but ONNX Runtime was not found. "
      "Expected vendored deps at ${BROADIFY_ONNXRUNTIME_ROOT} with include/ and lib/. "
      "Set BROADIFY_ONNXRUNTIME_ROOT or build with MEETING_HELPER_ENABLE_MODNET=0."
    )
  endif()
  target_compile_definitions(meeting-helper PRIVATE BROADIFY_ENABLE_MODNET=1)
  target_include_directories(meeting-helper PRIVATE "${ONNXRUNTIME_INCLUDE_DIR}")
  target_link_libraries(meeting-helper PRIVATE "${ONNXRUNTIME_LIBRARY}")
else()
  target_compile_definitions(meeting-helper PRIVATE BROADIFY_ENABLE_MODNET=0)
endif()

# OpenVINO matting backend (Windows only). Mirrors the ONNX Runtime block:
# vendored deps under deps/openvino/windows-x64 (NO_DEFAULT_PATH), overridable
# via BROADIFY_OPENVINO_ROOT, and a hard error when enabled but missing so a
# release can never silently ship without the backend it was told to build.
if(WIN32 AND MEETING_HELPER_ENABLE_OPENVINO STREQUAL "1")
  set(BROADIFY_OPENVINO_ROOT "$ENV{BROADIFY_OPENVINO_ROOT}" CACHE PATH "Path to vendored OpenVINO runtime distribution")
  if(BROADIFY_OPENVINO_ROOT STREQUAL "")
    set(BROADIFY_OPENVINO_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/deps/openvino/windows-x64")
  endif()
  find_path(OPENVINO_INCLUDE_DIR
    NAMES openvino/openvino.hpp
    PATHS "${BROADIFY_OPENVINO_ROOT}/include"
    NO_DEFAULT_PATH
  )
  find_library(OPENVINO_LIBRARY
    NAMES openvino
    PATHS "${BROADIFY_OPENVINO_ROOT}/lib"
    NO_DEFAULT_PATH
  )
  if(NOT OPENVINO_INCLUDE_DIR OR NOT OPENVINO_LIBRARY)
    message(FATAL_ERROR
      "The OpenVINO backend is enabled but the vendored runtime was not found. "
      "Expected deps at ${BROADIFY_OPENVINO_ROOT} with include/ and lib/ "
      "(run scripts/prepare-windows-openvino-deps.ps1), set "
      "BROADIFY_OPENVINO_ROOT, or build with MEETING_HELPER_ENABLE_OPENVINO=0."
    )
  endif()
  target_compile_definitions(meeting-helper PRIVATE BROADIFY_ENABLE_OPENVINO=1)
  target_include_directories(meeting-helper PRIVATE "${OPENVINO_INCLUDE_DIR}")
  target_link_libraries(meeting-helper PRIVATE "${OPENVINO_LIBRARY}")
else()
  target_compile_definitions(meeting-helper PRIVATE BROADIFY_ENABLE_OPENVINO=0)
endif()

if(WIN32)
  target_compile_definitions(meeting-helper PRIVATE
    NOMINMAX
    WIN32_LEAN_AND_MEAN
    BROADIFY_HAS_SCREEN_CAPTURE_BACKEND=1
  )
  # mfsensorgroup is intentionally NOT linked: MFCreateVirtualCamera is
  # resolved at runtime (Windows 11 only); a static import would prevent the
  # helper from loading at all on Windows 10 / Server.
  # shell32: CommandLineToArgvW (UTF-8 argv decoding in common/options.cpp).
  target_link_libraries(meeting-helper PRIVATE ws2_32 mf mfplat mfreadwrite mfuuid ole32 shlwapi shell32 d3d11 dxgi d3d12 d3dcompiler avrt winmm dbghelp advapi32 windowsapp dwmapi)
else()
  target_link_libraries(meeting-helper PRIVATE pthread)
  if(NOT APPLE)
    target_link_libraries(meeting-helper PRIVATE dl)
  endif()
endif()

if(APPLE)
  target_compile_definitions(meeting-helper PRIVATE BROADIFY_HAS_SCREEN_CAPTURE_BACKEND=1)
  target_link_libraries(meeting-helper PRIVATE
    "-framework Accelerate"
    "-framework AppKit"
    "-framework ApplicationServices"
    "-framework AVFoundation"
    "-framework CoreGraphics"
    "-framework CoreImage"
    "-framework CoreML"
    "-framework CoreMedia"
    "-framework CoreVideo"
    "-framework Foundation"
    "-framework ImageIO"
    "-framework Metal"
    "-framework MetalPerformanceShaders"
    "-framework ScreenCaptureKit"
    "-framework VideoToolbox"
    "-framework Vision"
  )
  set_target_properties(meeting-helper PROPERTIES
    OUTPUT_NAME "BroadifyMeetingHelper"
    MACOSX_RPATH ON
    BUILD_RPATH "@loader_path"
    MACOSX_BUNDLE_BUNDLE_NAME "Broadify Bridge Meeting Helper"
    MACOSX_BUNDLE_GUI_IDENTIFIER "com.broadify.bridge.meeting-helper"
    MACOSX_BUNDLE_INFO_PLIST "${CMAKE_CURRENT_SOURCE_DIR}/macos/Info.plist"
  )
endif()

if(MEETING_HELPER_BUILD_TESTS)
  # Each test links ONLY the production sources it exercises, so the test
  # binaries stay dependency-free (no ONNX/Metal/MediaFoundation) and build on
  # every platform regardless of MEETING_HELPER_ENABLE_MODNET.
  add_executable(guided_mask_refine_test
    tests/guided_mask_refine_test.cpp
    src/pipeline/guided_mask_refine.cpp
    src/pipeline/guided_work_size.cpp
  )
  add_executable(guided_work_size_test
    tests/guided_work_size_test.cpp
    src/pipeline/guided_work_size.cpp
  )
  add_executable(recorder_encode_policy_test
    tests/recorder_encode_policy_test.cpp
  )
  # Start claim of the platform recorders (header-only).
  add_executable(recorder_start_claim_test
    tests/recorder_start_claim_test.cpp
  )
  # Codec -> container/audio table of the recorder (header-only).
  add_executable(recording_codec_test
    tests/recording_codec_test.cpp
  )
  # JSON line of `meeting-helper --probe-recording` (platform-neutral part).
  add_executable(recording_probe_test
    tests/recording_probe_test.cpp
    src/recorder/recording_probe.cpp
  )
  add_executable(framebus_reader_log_gate_test
    tests/framebus_reader_log_gate_test.cpp
    src/pipeline/framebus_reader_log_gate.cpp
  )
  add_executable(framebus_writer_test
    tests/framebus_writer_test.cpp
    Shared/src/framebus_writer.c
    ../vcam-helper/Shared/src/framebus_reader.c
  )
  target_include_directories(framebus_writer_test PRIVATE
    Shared/include
    ../vcam-helper/Shared/include
    ../framebus/include
  )
  add_executable(staging_readback_ring_test
    tests/staging_readback_ring_test.cpp
  )
  add_executable(d3d_adapter_select_test
    tests/d3d_adapter_select_test.cpp
    src/compose/d3d_adapter_select.cpp
  )
  add_executable(pixel_swizzle_test
    tests/pixel_swizzle_test.cpp
    src/util/pixel_swizzle.cpp
  )
  add_executable(ort_session_options_policy_test
    tests/ort_session_options_policy_test.cpp
    src/keyer/ort_session_options_policy.cpp
  )
  add_executable(camera_media_type_rank_test
    tests/camera_media_type_rank_test.cpp
  )
  # macOS capture-format selection (tolerant fps match, nearest fallback).
  add_executable(capture_format_selection_test
    tests/capture_format_selection_test.cpp
    src/capture/capture_format_selection.cpp
  )
  # Latest-wins frame mailbox between the pipeline tick and the recorder
  # worker thread (macOS recorder).
  add_executable(recorder_frame_mailbox_test
    tests/recorder_frame_mailbox_test.cpp
    src/recorder/recorder_frame_mailbox.cpp
  )
  add_executable(latest_frame_slot_test
    tests/latest_frame_slot_test.cpp
  )
  add_executable(guarded_frame_slot_test
    tests/guarded_frame_slot_test.cpp
  )
  add_executable(screen_capture_source_test
    tests/screen_capture_source_test.cpp
    src/capture/screen_capture_source.cpp
    src/capture/screen_capture_stub.cpp
  )
  add_executable(liveness_watchdog_test
    tests/liveness_watchdog_test.cpp
    src/capture/liveness_watchdog.cpp
  )
  add_executable(keyer_governor_test
    tests/keyer_governor_test.cpp
    src/keyer/keyer_governor.cpp
  )
  add_executable(keyer_cadence_test
    tests/keyer_cadence_test.cpp
    src/pipeline/keyer_cadence.cpp
  )
  add_executable(budget_overrun_reporter_test
    tests/budget_overrun_reporter_test.cpp
  )
  add_executable(mask_retention_test
    tests/mask_retention_test.cpp
    src/pipeline/mask_retention.cpp
  )
  add_executable(subject_presence_test
    tests/subject_presence_test.cpp
    src/pipeline/subject_presence.cpp
  )
  add_executable(frame_pipeline_stall_test
    tests/frame_pipeline_stall_test.cpp
  )
  add_executable(inference_provider_test
    tests/inference_provider_test.cpp
  )
  add_executable(camera_reopen_policy_test
    tests/camera_reopen_policy_test.cpp
  )
  # Additive camera set (keep/open/reopen/close) and the warm program switch
  # decision of the macOS backend (header-only, AVFoundation-free).
  add_executable(camera_set_plan_test
    tests/camera_set_plan_test.cpp
  )
  add_executable(camera_warm_switch_test
    tests/camera_warm_switch_test.cpp
  )
  # The camera set logic of the multi-session backends (CameraSetController:
  # additive set, warm switch, reopen jobs and their completion) on a fake
  # session backend, and the same calls on the test camera.
  add_executable(camera_set_controller_test
    tests/camera_set_controller_test.cpp
    src/capture/camera_set_controller.cpp
    src/capture/camera_synthetic.cpp
  )
  # The control calls that open cameras as jobs off the control thread
  # (CameraOpenJobs: one pending job per key, stop, the lock a call runs
  # under); no camera, a job is a function.
  add_executable(camera_open_jobs_test
    tests/camera_open_jobs_test.cpp
    src/capture/camera_open_jobs.cpp
  )
  # The scriptable test camera (also the helper's --synthetic-cameras mode).
  add_executable(camera_synthetic_test
    tests/camera_synthetic_test.cpp
    src/capture/camera_synthetic.cpp
  )
  # The camera lab's measuring and reporting (--camera-lab) on the
  # synthetic camera; the device probes are not linked.
  add_executable(camera_lab_test
    tests/camera_lab_test.cpp
    src/lab/camera_lab.cpp
    src/capture/camera_synthetic.cpp
  )
  # Continuity counters of state.get: capture sessions per device and the
  # age of the program's camera picture (header-only).
  add_executable(continuity_counters_test
    tests/continuity_counters_test.cpp
  )
  add_executable(frame_pipeline_gating_test
    tests/frame_pipeline_gating_test.cpp
    src/pipeline/frame_pipeline_gating.cpp
    src/preview/preview_frame_store.cpp
  )
  add_executable(retained_mask_selection_test
    tests/retained_mask_selection_test.cpp
  )
  add_executable(keyer_status_projection_test
    tests/keyer_status_projection_test.cpp
    src/keyer/keyer_status_projection.cpp
  )
  add_executable(json_utils_test
    tests/json_utils_test.cpp
  )
  add_executable(compositor_input_selection_test
    tests/compositor_input_selection_test.cpp
    src/pipeline/compositor_input_selection.cpp
  )
  add_executable(media_page_cache_test
    tests/media_page_cache_test.cpp
    src/compose/media_page_cache.cpp
  )
  # Background image slot: UTF-8 path, retry backoff, one failure event.
  add_executable(background_image_cache_test
    tests/background_image_cache_test.cpp
    src/compose/background_image_cache.cpp
  )
  # Camera capture size per program, rotation and the upscale reasons
  # (ADR-0010 addendum 2026-11-26).
  add_executable(camera_capture_plan_test
    tests/camera_capture_plan_test.cpp
    src/capture/camera_capture_plan.cpp
  )
  # Camera frame buffers circulate instead of one allocation per frame.
  add_executable(camera_frame_recycler_test
    tests/camera_frame_recycler_test.cpp
  )
  # Clockwise camera rotation: vImage path (macOS) equals the scalar path.
  add_executable(frame_rotate_test
    tests/frame_rotate_test.cpp
    src/util/frame_rotate.cpp
  )
  # argv/env decoding keeps UTF-8 path bytes intact (--models-dir, --event-log).
  add_executable(options_test
    tests/options_test.cpp
    src/common/options.cpp
  )
  # Portrait program support: the keyed presenter and the camera PiP keep
  # their 16:9 geometry (numeric parity) and get a defined 9:16 geometry.
  add_executable(program_geometry_test
    tests/program_geometry_test.cpp
  )
  # Contain-fit (pillarbox) of a portrait program into the 16:9 virtual camera.
  add_executable(frame_fit_test
    tests/frame_fit_test.cpp
    src/util/frame_fit.cpp
  )
  # The cornerbug scaled once and blended per tick: byte-identical to the
  # per-frame drawImageFit, and far cheaper at 4K.
  add_executable(fitted_image_test
    tests/fitted_image_test.cpp
    src/compose/fitted_image.cpp
  )
  add_executable(tier_handover_test
    tests/tier_handover_test.cpp
    src/pipeline/tier_handover.cpp
  )
  # Covers the raw-frame HTTP handshake the Windows VCam DLL parses for its
  # geometry; stdlib-only, no sockets.
  add_executable(raw_frame_stream_header_test
    tests/raw_frame_stream_header_test.cpp
    src/preview/raw_frame_stream_header.cpp
  )
  add_executable(raw_frame_record_test
    tests/raw_frame_record_test.cpp
    src/preview/raw_frame_record.cpp
  )
  add_executable(vcam_shm_layout_test
    tests/vcam_shm_layout_test.cpp
    src/preview/vcam_shm_layout.cpp
  )
  add_executable(vcam_shm_retry_state_test
    tests/vcam_shm_retry_state_test.cpp
  )
  add_executable(raw_frame_connect_state_test
    tests/raw_frame_connect_state_test.cpp
  )
  add_executable(preview_frame_store_test
    tests/preview_frame_store_test.cpp
    src/preview/preview_frame_store.cpp
  )
  add_executable(raw_frame_server_test
    tests/raw_frame_server_test.cpp
    src/preview/raw_frame_record.cpp
    src/preview/raw_frame_server.cpp
    src/preview/raw_frame_stream_header.cpp
    src/preview/preview_frame_store.cpp
    src/util/frame_fit.cpp
    src/util/pixel_swizzle.cpp
    src/util/win_qos.cpp
  )
  if(WIN32)
    add_executable(shm_frame_reader_no_frame_test
      tests/shm_frame_reader_no_frame_test.cpp
      ../vcam-helper/windows/shm_frame_reader.cpp
      ../vcam-helper/windows/vcam_log.cpp
      src/preview/vcam_shm_layout.cpp
    )
    add_executable(vcam_shm_service_ring_test
      tests/vcam_shm_service_ring_test.cpp
      src/preview/vcam_shm_layout.cpp
      src/preview/vcam_shm_ring_win.cpp
      src/util/pixel_swizzle.cpp
    )
    add_executable(vcam_shm_publisher_test
      tests/vcam_shm_publisher_test.cpp
      src/preview/vcam_shm_layout.cpp
      src/preview/vcam_shm_publisher.cpp
      src/preview/vcam_shm_ring_win.cpp
      src/util/frame_fit.cpp
      src/util/pixel_swizzle.cpp
    )
    target_include_directories(shm_frame_reader_no_frame_test PRIVATE
      "${CMAKE_CURRENT_BINARY_DIR}/generated"
    )
  endif()
  set(CONTROL_SERVER_TEST_SOURCES
    tests/control_server_test.cpp
    src/capture/camera_capture_plan.cpp
    src/capture/camera_open_jobs.cpp
    src/common/options.cpp
    src/control/control_server.cpp
    src/live/program_stream_stub.cpp
    src/capture/camera_source.cpp
    src/capture/camera_synthetic.cpp
    src/capture/screen_capture_source.cpp
    src/capture/screen_capture_stub.cpp
    src/output/vcam_controller.cpp
    src/preview/preview_frame_store.cpp
    src/preview/vcam_shm_layout.cpp
    src/preview/vcam_shm_ring_win.cpp
    src/recorder/meeting_recorder_stub.cpp
    src/util/frame_rotate.cpp
    src/util/pixel_swizzle.cpp
  )
  if(WIN32)
    list(APPEND CONTROL_SERVER_TEST_SOURCES
      src/preview/vcam_writer_generation.cpp
    )
  endif()
  add_executable(control_server_test ${CONTROL_SERVER_TEST_SOURCES})
  target_link_libraries(control_server_test PRIVATE live_stream_core)
  # Same production sources with the stub stream: the RPC surface of the WebRTC program stream.
  set(PROGRAM_STREAM_RPC_TEST_SOURCES ${CONTROL_SERVER_TEST_SOURCES})
  list(REMOVE_ITEM PROGRAM_STREAM_RPC_TEST_SOURCES tests/control_server_test.cpp)
  list(APPEND PROGRAM_STREAM_RPC_TEST_SOURCES tests/program_stream_rpc_test.cpp)
  add_executable(program_stream_rpc_test ${PROGRAM_STREAM_RPC_TEST_SOURCES})
  target_link_libraries(program_stream_rpc_test PRIVATE live_stream_core)
  # The backend-factory test compiles the production sources WITHOUT the
  # BROADIFY_ENABLE_MODNET/BROADIFY_ENABLE_OPENVINO defines, so the factory
  # policy and the ModnetKeyer fallback wiring are exercised dependency-free
  # (openvino_keyer.cpp is an empty translation unit here).
  add_executable(matting_backend_test
    tests/matting_backend_test.cpp
    src/keyer/matting_backend.cpp
    src/keyer/matting_common.cpp
    src/keyer/model_manifest.cpp
    src/keyer/modnet_keyer.cpp
    src/keyer/openvino_keyer.cpp
    src/keyer/ort_session_options_policy.cpp
    src/util/sha256.cpp
  )
  target_compile_definitions(matting_backend_test PRIVATE
    BROADIFY_MATTING_BACKEND_TESTING=1
  )
  add_executable(matting_common_test
    tests/matting_common_test.cpp
    src/keyer/matting_common.cpp
  )
  foreach(helper_test
    guided_mask_refine_test
    guided_work_size_test
    recorder_encode_policy_test
    recorder_start_claim_test
    recording_codec_test
    recording_probe_test
    framebus_reader_log_gate_test
    framebus_writer_test
    staging_readback_ring_test
    d3d_adapter_select_test
    pixel_swizzle_test
    ort_session_options_policy_test
    inference_provider_test
    camera_media_type_rank_test
    capture_format_selection_test
    recorder_frame_mailbox_test
    camera_reopen_policy_test
    camera_set_plan_test
    camera_warm_switch_test
    camera_set_controller_test
    camera_open_jobs_test
    camera_synthetic_test
    camera_lab_test
    continuity_counters_test
    latest_frame_slot_test
    guarded_frame_slot_test
    screen_capture_source_test
    liveness_watchdog_test
    keyer_governor_test
    keyer_cadence_test
    budget_overrun_reporter_test
    mask_retention_test
    subject_presence_test
    frame_pipeline_stall_test
    frame_pipeline_gating_test
    retained_mask_selection_test
    json_utils_test
    keyer_status_projection_test
    compositor_input_selection_test
    media_page_cache_test
    background_image_cache_test
    options_test
    camera_capture_plan_test
    camera_frame_recycler_test
    frame_rotate_test
    program_geometry_test
    frame_fit_test
    fitted_image_test
    tier_handover_test
    matting_backend_test
    matting_common_test
    control_server_test
    program_stream_rpc_test
    raw_frame_stream_header_test
    raw_frame_record_test
    vcam_shm_layout_test
    vcam_shm_retry_state_test
    raw_frame_connect_state_test
    preview_frame_store_test
    raw_frame_server_test
  )
    target_include_directories(${helper_test} PRIVATE src)
    target_link_libraries(${helper_test} PRIVATE helper_common)
    if(WIN32)
      target_compile_definitions(${helper_test} PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
      if(helper_test STREQUAL "raw_frame_server_test")
        target_link_libraries(${helper_test} PRIVATE ws2_32 avrt winmm)
      elseif(helper_test STREQUAL "control_server_test" OR helper_test STREQUAL "program_stream_rpc_test")
        # Both link control_server.cpp + vcam_controller.cpp: needs the same Win32
        # media/COM libraries as the helper binary (MFStartup, CLSIDs, ...).
        # shell32: CommandLineToArgvW in common/options.cpp (captureRequestSize).
        target_link_libraries(${helper_test} PRIVATE ws2_32 mf mfplat mfreadwrite mfuuid ole32 shlwapi shell32 d3d11 d3dcompiler dbghelp advapi32)
      elseif(helper_test STREQUAL "d3d_adapter_select_test")
        target_link_libraries(${helper_test} PRIVATE dxgi)
      elseif(helper_test STREQUAL "options_test")
        # CommandLineToArgvW lives in shell32.
        target_link_libraries(${helper_test} PRIVATE shell32)
      endif()
    elseif(APPLE AND (helper_test STREQUAL "raw_frame_server_test" OR
                      helper_test STREQUAL "frame_fit_test" OR
                      helper_test STREQUAL "frame_rotate_test" OR
                      helper_test STREQUAL "control_server_test" OR
                      helper_test STREQUAL "program_stream_rpc_test"))
      target_link_libraries(${helper_test} PRIVATE "-framework Accelerate")
    endif()
    if(NOT WIN32 AND (helper_test STREQUAL "liveness_watchdog_test" OR
                      helper_test STREQUAL "camera_set_controller_test" OR
                      helper_test STREQUAL "camera_open_jobs_test" OR
                      helper_test STREQUAL "camera_synthetic_test" OR
                      helper_test STREQUAL "control_server_test" OR
                      helper_test STREQUAL "program_stream_rpc_test" OR
                      helper_test STREQUAL "recorder_frame_mailbox_test"))
      target_link_libraries(${helper_test} PRIVATE pthread)
    endif()
    add_test(NAME ${helper_test} COMMAND ${helper_test})
  endforeach()
  # A lab that waits for a probe before it reads frames blocks on the fake
  # clock; the timeout turns that into a failure.
  set_tests_properties(camera_lab_test PROPERTIES TIMEOUT 60)
  # Real threads and real waits (reopen backoff, first-frame waits): a call
  # that never returns is a failure, not a hang.
  set_tests_properties(camera_set_controller_test PROPERTIES TIMEOUT 120)

  if(WIN32)
    target_include_directories(shm_frame_reader_no_frame_test PRIVATE src)
    target_link_libraries(shm_frame_reader_no_frame_test PRIVATE helper_common)
    target_compile_definitions(shm_frame_reader_no_frame_test PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    target_link_libraries(shm_frame_reader_no_frame_test PRIVATE advapi32)
    add_test(NAME shm_frame_reader_no_frame_test COMMAND shm_frame_reader_no_frame_test)
    target_include_directories(vcam_shm_service_ring_test PRIVATE src)
    target_link_libraries(vcam_shm_service_ring_test PRIVATE helper_common)
    target_compile_definitions(vcam_shm_service_ring_test PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    target_link_libraries(vcam_shm_service_ring_test PRIVATE advapi32)
    add_test(NAME vcam_shm_service_ring_test COMMAND vcam_shm_service_ring_test)
    target_include_directories(vcam_shm_publisher_test PRIVATE src)
    target_link_libraries(vcam_shm_publisher_test PRIVATE helper_common)
    target_compile_definitions(vcam_shm_publisher_test PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    target_link_libraries(vcam_shm_publisher_test PRIVATE advapi32)
    add_test(NAME vcam_shm_publisher_test COMMAND vcam_shm_publisher_test)
  endif()

  # The real program loop (runFramePipeline) on a thread with the synthetic
  # camera, driven through handleRpc: the helper's sources without main.cpp
  # and without anything that reaches a device (the camera and screen capture
  # backends, src/recorder, src/live with the program stream, src/macos,
  # src/lab), the recorder and stream stubs in their place. Built without the ONNX
  # Runtime/OpenVINO defines like matting_backend_test; the CPU compositor is
  # forced so the run is the same with and without a GPU.
  set(FRAME_PIPELINE_LOOP_TEST_SOURCES ${MEETING_HELPER_SOURCES})
  list(FILTER FRAME_PIPELINE_LOOP_TEST_SOURCES EXCLUDE REGEX
    "^src/(main\\.cpp|lab/|live/|macos/|recorder/|capture/(avfoundation_capture_format|camera_(avfoundation|mediafoundation|stub)|screen_capture_(sck|wgc))\\.)"
  )
  list(APPEND FRAME_PIPELINE_LOOP_TEST_SOURCES
    tests/frame_pipeline_loop_test.cpp
    src/live/program_stream_stub.cpp
    src/recorder/meeting_recorder_stub.cpp
  )
  add_executable(frame_pipeline_loop_test ${FRAME_PIPELINE_LOOP_TEST_SOURCES})
  target_include_directories(frame_pipeline_loop_test PRIVATE
    src
    Shared/include
    ../vcam-helper/Shared/include
    ../framebus/include
    third_party/stb
  )
  target_link_libraries(frame_pipeline_loop_test PRIVATE helper_common live_stream_core)
  if(WIN32)
    target_compile_definitions(frame_pipeline_loop_test PRIVATE NOMINMAX WIN32_LEAN_AND_MEAN)
    # The helper's list (compositor, keyer runtime, control server, QoS).
    target_link_libraries(frame_pipeline_loop_test PRIVATE ws2_32 mf mfplat mfreadwrite mfuuid ole32 shlwapi shell32 d3d11 dxgi d3d12 d3dcompiler avrt winmm dbghelp advapi32 windowsapp dwmapi)
  elseif(APPLE)
    target_link_libraries(frame_pipeline_loop_test PRIVATE pthread
      "-framework Accelerate"
      "-framework CoreGraphics"
      "-framework CoreImage"
      "-framework CoreML"
      "-framework CoreVideo"
      "-framework Foundation"
      "-framework ImageIO"
      "-framework Metal"
      "-framework MetalPerformanceShaders"
      "-framework Vision"
    )
  else()
    target_link_libraries(frame_pipeline_loop_test PRIVATE pthread dl)
  endif()
  add_test(NAME frame_pipeline_loop_test COMMAND frame_pipeline_loop_test)
  # About sixty seconds of wall time (stall windows and slow-start waits in
  # real time); the timeout leaves room for a loaded machine.
  set_tests_properties(frame_pipeline_loop_test PROPERTIES
    TIMEOUT 120
    ENVIRONMENT "BROADIFY_MEETING_GPU_COMPOSITOR=0;BROADIFY_MEETING_GPU_COMPOSITOR_D3D11=0"
  )

  if(APPLE)
    # Exercises the production AVAssetWriter configuration across fragment
    # boundaries with accelerated media timestamps, and writes a clip per
    # codec; needs no camera or microphone access, so it runs headless under
    # ctest.
    add_executable(meeting_recorder_writer_test
      tests/meeting_recorder_writer_test.mm
      src/recorder/recorder_frame_mailbox.cpp
      src/recorder/recorder_video_worker.mm
      src/recorder/recorder_writer_factory.mm
      src/recorder/recording_probe.cpp
      src/recorder/recording_probe_videotoolbox.mm
    )
    set_source_files_properties(tests/meeting_recorder_writer_test.mm PROPERTIES
      COMPILE_FLAGS "-fobjc-arc"
    )
    target_include_directories(meeting_recorder_writer_test PRIVATE src)
    target_link_libraries(meeting_recorder_writer_test PRIVATE helper_common)
    target_link_libraries(meeting_recorder_writer_test PRIVATE
      "-framework Accelerate"
      "-framework AVFoundation"
      "-framework CoreMedia"
      "-framework CoreVideo"
      "-framework Foundation"
      "-framework VideoToolbox"
    )
    add_test(NAME meeting_recorder_writer_test COMMAND meeting_recorder_writer_test)
    # Renders program frames through the production compositor: the background
    # image is in the picture while keying is on and never while it is off.
    # Runs twice, once per call site: GPU plan (Metal, when available) and the
    # CPU path (GPU compositor disabled through its environment switch).
    add_executable(compositor_background_render_test
      tests/compositor_background_render_test.cpp
      src/compose/background_image_cache.cpp
      src/compose/compositor.cpp
      src/compose/fitted_image.cpp
      src/compose/media_page_cache.cpp
      src/compose/metal_compositor.mm
      src/compose/metal_device.mm
    )
    target_include_directories(compositor_background_render_test PRIVATE src)
    target_link_libraries(compositor_background_render_test PRIVATE helper_common
      "-framework Accelerate"
      "-framework CoreGraphics"
      "-framework CoreVideo"
      "-framework Foundation"
      "-framework ImageIO"
      "-framework Metal"
    )
    add_test(NAME compositor_background_render_test COMMAND compositor_background_render_test)
    add_test(NAME compositor_background_render_cpu_test COMMAND compositor_background_render_test)
    set_tests_properties(compositor_background_render_cpu_test PROPERTIES
      ENVIRONMENT "BROADIFY_MEETING_GPU_COMPOSITOR=0"
    )
    # Camera fit through the production compositor (ADR-0010 addendum
    # 2026-11-26): a turned camera in a landscape program is contained, the
    # CPU path resamples an enlarged picture. GPU and CPU path, like above.
    add_executable(compositor_camera_fit_test
      tests/compositor_camera_fit_test.cpp
      src/compose/background_image_cache.cpp
      src/compose/compositor.cpp
      src/compose/fitted_image.cpp
      src/compose/media_page_cache.cpp
      src/compose/metal_compositor.mm
      src/compose/metal_device.mm
    )
    target_include_directories(compositor_camera_fit_test PRIVATE src)
    target_link_libraries(compositor_camera_fit_test PRIVATE helper_common
      "-framework Accelerate"
      "-framework CoreGraphics"
      "-framework CoreVideo"
      "-framework Foundation"
      "-framework ImageIO"
      "-framework Metal"
    )
    add_test(NAME compositor_camera_fit_test COMMAND compositor_camera_fit_test)
    add_test(NAME compositor_camera_fit_cpu_test COMMAND compositor_camera_fit_test)
    set_tests_properties(compositor_camera_fit_cpu_test PROPERTIES
      ENVIRONMENT "BROADIFY_MEETING_GPU_COMPOSITOR=0"
    )
    # Catmull-Rom camera scaler and sharpening of the Metal compositor on a
    # synthetic texture against a CPU reference (skips without Metal).
    add_executable(metal_camera_scaler_test
      tests/metal_camera_scaler_test.cpp
      src/compose/metal_compositor.mm
      src/compose/metal_device.mm
    )
    target_include_directories(metal_camera_scaler_test PRIVATE src)
    target_link_libraries(metal_camera_scaler_test PRIVATE helper_common
      "-framework CoreVideo"
      "-framework Foundation"
      "-framework Metal"
    )
    add_test(NAME metal_camera_scaler_test COMMAND metal_camera_scaler_test)
    # Regression for the program-stream pixel buffer overflow: drives the
    # production pool + RGBA->BGRA copy without WebRTC (run it under
    # -fsanitize=address to see the pre-fix write past the buffer).
    add_executable(program_stream_scale_test
      tests/program_stream_scale_test.mm
      src/live/program_frame_converter_vt.mm
      src/util/pixel_swizzle.cpp
    )
    set_source_files_properties(tests/program_stream_scale_test.mm PROPERTIES
      COMPILE_FLAGS "-fobjc-arc"
    )
    target_include_directories(program_stream_scale_test PRIVATE src)
    target_link_libraries(program_stream_scale_test PRIVATE live_stream)
    add_test(NAME program_stream_scale_test COMMAND program_stream_scale_test)
    set_tests_properties(program_stream_scale_test PROPERTIES TIMEOUT 60)
  endif()

  # Tests of the real program stream: wherever it is built, i.e. macOS and
  # Windows behind the build switch. A Windows build without the switch has no
  # `live_stream` target and none of these.
  if(TARGET live_stream)
    # The NV12 frame converter (the Windows one) is pure C++: converted pixels,
    # plane layout and the way through the encoder's NV12 input stage.
    add_executable(program_frame_converter_nv12_test
      tests/program_frame_converter_nv12_test.cpp
      src/live/program_frame_converter_nv12.cpp
    )
    target_include_directories(program_frame_converter_nv12_test PRIVATE src)
    target_link_libraries(program_frame_converter_nv12_test PRIVATE live_stream_core helper_common)
    add_test(NAME program_frame_converter_nv12_test COMMAND program_frame_converter_nv12_test)

    # The worker end to end against a libdatachannel viewer in the same
    # process, with the platform's frame converter and hardware encoder.
    set(PROGRAM_STREAM_LOOPBACK_TEST_SOURCES
      tests/program_stream_loopback_test.cpp
      src/live/program_stream.cpp
      src/preview/preview_frame_store.cpp
    )
    if(APPLE)
      list(APPEND PROGRAM_STREAM_LOOPBACK_TEST_SOURCES
        src/live/program_frame_converter_vt.mm
        src/util/pixel_swizzle.cpp
      )
    else()
      list(APPEND PROGRAM_STREAM_LOOPBACK_TEST_SOURCES src/live/program_frame_converter_nv12.cpp)
    endif()
    add_executable(program_stream_loopback_test ${PROGRAM_STREAM_LOOPBACK_TEST_SOURCES})
    # The same test on top of the NV12 converter and an encoder defined in the
    # test (it replaces createHardwareEncoder(); the platform encoder object in
    # the live_stream archive is then never pulled in). Runs without hardware,
    # also on macOS: the Windows frame hand-over of the worker.
    add_executable(program_stream_nv12_loopback_test
      tests/program_stream_loopback_test.cpp
      src/live/program_stream.cpp
      src/live/program_frame_converter_nv12.cpp
      src/preview/preview_frame_store.cpp
    )
    target_compile_definitions(program_stream_nv12_loopback_test PRIVATE PROGRAM_STREAM_TEST_ENCODER=1)
    foreach(stream_test program_stream_loopback_test program_stream_nv12_loopback_test)
      target_include_directories(${stream_test} PRIVATE src)
      target_link_libraries(${stream_test} PRIVATE live_stream program_stream_encoder_info helper_common)
      add_test(NAME ${stream_test} COMMAND ${stream_test})
      set_tests_properties(${stream_test} PROPERTIES TIMEOUT 120)
    endforeach()

    if(APPLE)
      # Regression for the worker spinning on a cleared PreviewFrameStore: the
      # real ProgramStream with a registered viewer, judged by the CPU time of
      # the process while there is no frame to take.
      add_executable(program_stream_idle_test
        tests/program_stream_idle_test.cpp
        src/live/program_stream.cpp
        src/live/program_frame_converter_vt.mm
        src/preview/preview_frame_store.cpp
        src/util/pixel_swizzle.cpp
      )
      target_include_directories(program_stream_idle_test PRIVATE src)
      target_link_libraries(program_stream_idle_test PRIVATE live_stream program_stream_encoder_info helper_common)
      add_test(NAME program_stream_idle_test COMMAND program_stream_idle_test)
      set_tests_properties(program_stream_idle_test PROPERTIES TIMEOUT 60)
    endif()
  endif()
endif()
