import os from "node:os";

import {
  DEFAULT_MEETING_PROGRAM_FORMAT,
  MEETING_CAMERA_UHD_PORTRAIT_FPS,
  MEETING_ENGINE_RESTART_REQUIRED_CODE,
  MEETING_KEYER_FPS_UNSUPPORTED_CODE,
  MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE,
  MEETING_PROGRAM_FORMAT_LIMITS,
  MEETING_PROGRAM_FORMAT_UNSUPPORTED_CODE,
  MEETING_PROGRAM_PORTRAIT_UNSUPPORTED_CODE,
  MEETING_RECORDER_SUPPORTED_CODECS,
  MEETING_RECORDING_ACTIVE_CODE,
  MEETING_RECORDING_CODEC_UNSUPPORTED_CODE,
  MEETING_RECORDING_UNKNOWN_CODE,
  MEETING_RECORDER_CODEC_MAX_FPS,
  MEETING_UHD_MIN_MEMORY_BYTES,
  type MeetingHostT,
  checkRequestedRecordingCodec,
  currentMeetingHost,
  findKeyerFpsExcess,
  findKeyerResolutionExcess,
  getMeetingCameraUhdPortrait,
  getMeetingCapabilities,
  getMeetingProgramFormatLimits,
  isMeetingCameraRotationSupported,
  isMeetingUhdHost,
  isPortraitGeometry,
  isSameProgramFormat,
  isSupportedProgramFormat,
  resolveMeetingProgramFormat,
} from "./meeting-capabilities.js";
import type { MeetingRecordingProbeT } from "./meeting-recording-probe.js";

const PROGRAM_FORMATS = {
  max_width: 1920,
  max_height: 1080,
  fps: [25, 30],
  keyer_max_fps: 30,
  keyer_max_height: 1080,
};
const MAC_PROGRAM_FORMATS = { ...PROGRAM_FORMATS, fps: [25, 30, 50, 60] };
const UHD = { width: 3840, height: 2160, fps: [25, 30] };
/** A machine the 4K program is meant for (`isMeetingUhdHost`): M1 Pro, 32 GB. */
const UHD_HOST: MeetingHostT = { arch: "arm64", totalMemoryBytes: 32 * 1024 ** 3 };
/**
 * A Mac without the 4K program: an Intel build (`dist:mac:x64`), whatever its
 * memory. The defaults read this machine (`currentMeetingHost`), so every
 * expectation below that wants the base envelope on macOS names a host.
 */
const BASE_HOST: MeetingHostT = { arch: "x64", totalMemoryBytes: 32 * 1024 ** 3 };
const MAC_UHD_LIMITS = getMeetingProgramFormatLimits("darwin", UHD_HOST);

/** What an Apple Silicon Mac with ProRes hardware reports. */
const MAC_PROBE: MeetingRecordingProbeT = {
  backend: "videotoolbox",
  encoders: [
    { codec: "prores_422", name: "AppleProResHW 422" },
    { codec: "prores_422_hq", name: "AppleProResHW 422 HQ" },
    { codec: "prores_422_lt", name: "AppleProResHW 422 LT" },
    { codec: "h264", name: "Apple H.264 (HW)" },
    { codec: "hevc", name: "Apple HEVC (HW)" },
  ],
};

describe("meeting-capabilities", () => {
  it("advertises the portrait program on macOS only", () => {
    expect(getMeetingCapabilities({ platform: "darwin", host: BASE_HOST })).toEqual({
      program_portrait: true,
      layer_canvas: true,
      program_formats: MAC_PROGRAM_FORMATS,
      recording_probe: "pending",
      recording_upload: false,
      graphics_format_guard: true,
      engine_stop_guard: true,
      camera_rotation: true,
      camera_set: "additive",
      camera_keys: true,
      camera_opens: true,
    });
    // Same helper code, but not verified on a Windows device yet.
    expect(getMeetingCapabilities({ platform: "win32" })).toEqual({
      program_portrait: false,
      layer_canvas: true,
      program_formats: PROGRAM_FORMATS,
      recording_probe: "pending",
      recording_upload: false,
      graphics_format_guard: true,
      engine_stop_guard: true,
    });
    expect(getMeetingCapabilities({ platform: "linux" })).toMatchObject({
      program_portrait: false,
      layer_canvas: true,
      program_formats: PROGRAM_FORMATS,
    });
  });

  it.each(["darwin", "win32", "linux"] as NodeJS.Platform[])(
    "advertises the graphics format guard on %s (a command-router check)",
    (platform) => {
      expect(getMeetingCapabilities({ platform }).graphics_format_guard).toBe(true);
    },
  );

  it.each(["darwin", "win32", "linux"] as NodeJS.Platform[])(
    "advertises the engine stop guard on %s (a command-handler check)",
    (platform) => {
      expect(getMeetingCapabilities({ platform }).engine_stop_guard).toBe(true);
    },
  );

  it("advertises the additive camera set on macOS only (ADR-0012)", () => {
    expect(getMeetingCapabilities({ platform: "darwin" }).camera_set).toBe("additive");
    // The Windows backend closes every camera on each set change.
    expect(getMeetingCapabilities({ platform: "win32" })).not.toHaveProperty("camera_set");
    expect(getMeetingCapabilities({ platform: "linux" })).not.toHaveProperty("camera_set");
  });

  it("advertises cameras by stable key on macOS only (camera cleanup plan, rule R6)", () => {
    expect(getMeetingCapabilities({ platform: "darwin" }).camera_keys).toBe(true);
    // The Windows backend still keys its sessions by list position and names
    // neither the program nor the PiP camera by device in the status.
    expect(getMeetingCapabilities({ platform: "win32" })).not.toHaveProperty("camera_keys");
    expect(getMeetingCapabilities({ platform: "linux" })).not.toHaveProperty("camera_keys");
  });

  it("advertises the camera opens in the status on macOS only (camera cleanup plan, rule R9)", () => {
    expect(getMeetingCapabilities({ platform: "darwin" }).camera_opens).toBe(true);
    // The Windows backend opens on its control thread and reports no jobs.
    expect(getMeetingCapabilities({ platform: "win32" })).not.toHaveProperty("camera_opens");
    expect(getMeetingCapabilities({ platform: "linux" })).not.toHaveProperty("camera_opens");
  });

  describe("camera rotation and 4K portrait capture (ADR-0010 addendum 2026-11-26)", () => {
    it("advertises camera_rotation on macOS only", () => {
      expect(isMeetingCameraRotationSupported("darwin")).toBe(true);
      expect(isMeetingCameraRotationSupported("win32")).toBe(false);
      expect(getMeetingCapabilities({ platform: "darwin" }).camera_rotation).toBe(true);
      expect(getMeetingCapabilities({ platform: "win32" })).not.toHaveProperty("camera_rotation");
      expect(getMeetingCapabilities({ platform: "linux" })).not.toHaveProperty("camera_rotation");
    });

    it("advertises camera_uhd_portrait only on an Apple Silicon Mac with 16 GB", () => {
      expect(MEETING_CAMERA_UHD_PORTRAIT_FPS).toEqual([25, 30]);
      expect(getMeetingCameraUhdPortrait("darwin", UHD_HOST)).toEqual({ fps: [25, 30] });
      expect(
        getMeetingCapabilities({ platform: "darwin", host: UHD_HOST }).camera_uhd_portrait,
      ).toEqual({ fps: [25, 30] });
      // On Windows, on an Intel build, below 16 GB.
      expect(getMeetingCameraUhdPortrait("win32", UHD_HOST)).toBeNull();
      expect(getMeetingCameraUhdPortrait("darwin", BASE_HOST)).toBeNull();
      expect(
        getMeetingCameraUhdPortrait("darwin", { ...UHD_HOST, totalMemoryBytes: 8 * 1024 ** 3 }),
      ).toBeNull();
      expect(
        getMeetingCapabilities({ platform: "darwin", host: BASE_HOST }),
      ).not.toHaveProperty("camera_uhd_portrait");
      expect(
        getMeetingCapabilities({ platform: "win32", host: UHD_HOST }),
      ).not.toHaveProperty("camera_uhd_portrait");
    });

    it("hands out a copy of the frame rates", () => {
      const first = getMeetingCameraUhdPortrait("darwin", UHD_HOST);
      first?.fps.push(60);
      expect(getMeetingCameraUhdPortrait("darwin", UHD_HOST)).toEqual({ fps: [25, 30] });
    });
  });

  it("advertises 1080p everywhere: at 25/30 fps, on macOS at 50/60 fps as well, no 4K on an Intel Mac", () => {
    expect(MEETING_PROGRAM_FORMAT_LIMITS).toEqual({
      darwin: { ...MAC_PROGRAM_FORMATS, uhd: UHD },
    });
    expect(getMeetingProgramFormatLimits("darwin", BASE_HOST)).toEqual(MAC_PROGRAM_FORMATS);
    expect(getMeetingProgramFormatLimits("win32")).toEqual(PROGRAM_FORMATS);
    expect(getMeetingProgramFormatLimits("linux")).toEqual(PROGRAM_FORMATS);
    expect(getMeetingProgramFormatLimits()).toEqual(
      getMeetingProgramFormatLimits(process.platform),
    );
  });

  it("hands out a copy of the frame rate list", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const before = getMeetingProgramFormatLimits(platform).fps;
      getMeetingCapabilities({ platform }).program_formats?.fps.push(120);
      getMeetingProgramFormatLimits(platform).fps.push(120);
      expect(getMeetingProgramFormatLimits(platform).fps).toEqual(before);
    }
    getMeetingProgramFormatLimits("darwin", UHD_HOST).uhd?.fps.push(60);
    expect(getMeetingProgramFormatLimits("darwin", UHD_HOST).uhd).toEqual(UHD);
  });

  describe("4K program (uhd, ADR-0010 addendum, released 2026-12-09)", () => {
    it("is reported on macOS on an Apple Silicon Mac with 32 GB, without any switch", () => {
      expect(getMeetingProgramFormatLimits("darwin", UHD_HOST)).toEqual({
        ...MAC_PROGRAM_FORMATS,
        uhd: UHD,
      });
      expect(getMeetingCapabilities({ platform: "darwin", host: UHD_HOST }).program_formats)
        .toEqual({ ...MAC_PROGRAM_FORMATS, uhd: UHD });
      // The gate reads nothing from the environment.
      const savedEnv = { ...process.env };
      try {
        process.env.BRIDGE_MEETING_UHD = "0";
        expect(getMeetingProgramFormatLimits("darwin", UHD_HOST)).toHaveProperty("uhd", UHD);
      } finally {
        delete process.env.BRIDGE_MEETING_UHD;
        Object.assign(process.env, savedEnv);
      }
    });

    it("is not reported on Windows or Linux, whatever the machine", () => {
      for (const platform of ["win32", "linux"] as const) {
        expect(getMeetingProgramFormatLimits(platform, UHD_HOST)).toEqual(PROGRAM_FORMATS);
        expect(
          getMeetingCapabilities({ platform, host: UHD_HOST }).program_formats,
        ).not.toHaveProperty("uhd");
      }
    });

    it("is reported only on Apple Silicon with at least 16 GB", () => {
      const limitsOn = (host: MeetingHostT) => getMeetingProgramFormatLimits("darwin", host);
      const GB = 1024 ** 3;
      // Intel build (dist:mac:x64), also when it runs under Rosetta.
      expect(limitsOn({ arch: "x64", totalMemoryBytes: 64 * GB })).not.toHaveProperty("uhd");
      expect(limitsOn(BASE_HOST)).not.toHaveProperty("uhd");
      // Base M1/M2 with 8 GB: not measured.
      expect(limitsOn({ arch: "arm64", totalMemoryBytes: 8 * GB })).not.toHaveProperty("uhd");
      expect(limitsOn({ arch: "arm64", totalMemoryBytes: 16 * GB })).toHaveProperty("uhd", UHD);
      expect(limitsOn({ arch: "arm64", totalMemoryBytes: 18 * GB })).toHaveProperty("uhd", UHD);
      expect(limitsOn({ arch: "arm64", totalMemoryBytes: 32 * GB })).toHaveProperty("uhd", UHD);
      expect(MEETING_UHD_MIN_MEMORY_BYTES).toBe(16 * GB);
      // The base envelope (and keying up to 1080 lines) stays on every machine.
      expect(limitsOn({ arch: "x64", totalMemoryBytes: 8 * GB })).toEqual(MAC_PROGRAM_FORMATS);
    });

    it("takes the machine from the deps, by default this one", () => {
      const capabilities = getMeetingCapabilities({
        platform: "darwin",
        recordingProbe: {
          backend: "videotoolbox",
          encoders: [{ codec: "h264", name: "Apple H.264 (HW)", uhd: true }],
        },
        host: BASE_HOST,
      });
      expect(capabilities.program_formats).not.toHaveProperty("uhd");
      // No 4K program, so no codec records 2160 lines either.
      expect(capabilities.recording?.codecs.map((entry) => entry.max_height)).toEqual([1080]);
      expect(
        isSupportedProgramFormat(
          { width: 3840, height: 2160, fps: 30 },
          getMeetingProgramFormatLimits("darwin", BASE_HOST),
        ),
      ).toBe(false);

      expect(currentMeetingHost().arch).toBe(process.arch);
      expect(isMeetingUhdHost(currentMeetingHost())).toBe(
        process.arch === "arm64" && os.totalmem() >= 16 * 1024 ** 3,
      );
      expect(getMeetingProgramFormatLimits("darwin")).toEqual(
        getMeetingProgramFormatLimits("darwin", currentMeetingHost()),
      );
      expect(getMeetingProgramFormatLimits("darwin")).toEqual(
        getMeetingCapabilities({ platform: "darwin" }).program_formats,
      );
    });

    it("keeps the base envelope that portrait and keying apply to", () => {
      expect(MAC_UHD_LIMITS.max_width).toBe(1920);
      expect(MAC_UHD_LIMITS.max_height).toBe(1080);
      expect(MAC_UHD_LIMITS.keyer_max_height).toBe(1080);
    });

    it.each([
      [{ width: 3840, height: 2160, fps: 30 }, true],
      [{ width: 3840, height: 2160, fps: 25 }, true],
      // 50/60 fps are not part of uhd in v1.
      [{ width: 3840, height: 2160, fps: 50 }, false],
      [{ width: 3840, height: 2160, fps: 60 }, false],
      // Landscape only.
      [{ width: 2160, height: 3840, fps: 30 }, false],
      // Exactly the 4K size; nothing between the base envelope and it.
      [{ width: 2560, height: 1440, fps: 30 }, false],
      [{ width: 4096, height: 2160, fps: 30 }, false],
      [{ width: 3840, height: 2400, fps: 30 }, false],
      // The base envelope still passes.
      [{ width: 1920, height: 1080, fps: 60 }, true],
      [{ width: 1080, height: 1920, fps: 30 }, true],
    ])("checks %j against the macOS limits of a qualifying Mac: %s", (format, accepted) => {
      expect(isSupportedProgramFormat(format, MAC_UHD_LIMITS)).toBe(accepted);
    });

    it("refuses 4K on an Intel Mac and on Windows", () => {
      const format = { width: 3840, height: 2160, fps: 30 };
      expect(isSupportedProgramFormat(format, getMeetingProgramFormatLimits("darwin", BASE_HOST)))
        .toBe(false);
      expect(isSupportedProgramFormat(format, getMeetingProgramFormatLimits("win32", UHD_HOST)))
        .toBe(false);
    });
  });

  describe("recording_probe", () => {
    it("is pending until a state is known and carries no recording block", () => {
      const capabilities = getMeetingCapabilities({ platform: "darwin" });
      expect(capabilities.recording_probe).toBe("pending");
      expect(capabilities).not.toHaveProperty("recording");
    });

    it.each(["pending", "failed"] as const)(
      "reports %s without a recording block",
      (recordingProbeState) => {
        const capabilities = getMeetingCapabilities({
          platform: "darwin",
          recordingProbe: null,
          recordingProbeState,
        });
        expect(capabilities.recording_probe).toBe(recordingProbeState);
        expect(capabilities).not.toHaveProperty("recording");
      },
    );

    it("is done exactly when the recording block is present, also with an empty list", () => {
      const capabilities = getMeetingCapabilities({
        platform: "darwin",
        recordingProbe: { backend: "videotoolbox", encoders: [] },
        recordingProbeState: "done",
      });
      expect(capabilities.recording_probe).toBe("done");
      expect(capabilities.recording).toEqual({ codecs: [], upload_copy: false });
    });

    it("is done with an empty list on a platform without a recorder, whatever the probe did", () => {
      for (const recordingProbeState of ["pending", "failed"] as const) {
        const capabilities = getMeetingCapabilities({
          platform: "linux",
          recordingProbeState,
        });
        expect(capabilities.recording_probe).toBe("done");
        expect(capabilities.recording).toEqual({ codecs: [], upload_copy: false });
      }
    });
  });

  describe("recording", () => {
    it("is left out while the encoder probe result is unknown", () => {
      for (const platform of ["darwin", "win32"] as const) {
        expect(getMeetingCapabilities({ platform })).not.toHaveProperty("recording");
        expect(
          getMeetingCapabilities({ platform, recordingProbe: null }),
        ).not.toHaveProperty("recording");
      }
    });

    it("lists what each platform recorder writes: everything on macOS, H.264 on Windows", () => {
      expect(MEETING_RECORDER_SUPPORTED_CODECS).toEqual({
        darwin: ["h264", "hevc", "prores_422_lt", "prores_422", "prores_422_hq"],
        win32: ["h264"],
      });
    });

    it("advertises every codec on a Mac with HEVC and ProRes hardware, each in its container", () => {
      expect(
        getMeetingCapabilities({ platform: "darwin", recordingProbe: MAC_PROBE })
          .recording,
      ).toEqual({
        codecs: [
          { codec: "h264", container: "mp4", max_height: 1080, max_fps: 60 },
          { codec: "hevc", container: "mp4", max_height: 1080, max_fps: 60 },
          { codec: "prores_422_lt", container: "mov", max_height: 1080, max_fps: 60 },
          { codec: "prores_422", container: "mov", max_height: 1080, max_fps: 60 },
          { codec: "prores_422_hq", container: "mov", max_height: 1080, max_fps: 60 },
        ],
        upload_copy: false,
      });
    });

    describe("4K per codec (encoder.uhd)", () => {
      const UHD_PROBE: MeetingRecordingProbeT = {
        backend: "videotoolbox",
        encoders: MAC_PROBE.encoders.map((encoder) => ({
          ...encoder,
          uhd: encoder.codec !== "prores_422_lt",
        })),
      };

      it("records 2160 lines with every codec whose encoder takes 4K, when uhd is reported", () => {
        const capabilities = getMeetingCapabilities({
          platform: "darwin",
          recordingProbe: UHD_PROBE,
          host: UHD_HOST,
        });
        expect(capabilities.recording?.codecs).toEqual([
          { codec: "h264", container: "mp4", max_height: 2160, max_fps: 60 },
          { codec: "hevc", container: "mp4", max_height: 2160, max_fps: 60 },
          { codec: "prores_422_lt", container: "mov", max_height: 1080, max_fps: 60 },
          { codec: "prores_422", container: "mov", max_height: 2160, max_fps: 60 },
          { codec: "prores_422_hq", container: "mov", max_height: 2160, max_fps: 60 },
        ]);
        const uhdProgram = { width: 3840, height: 2160, fps: 30 };
        expect(checkRequestedRecordingCodec(capabilities, "h264", uhdProgram)).toEqual({
          ok: true,
          codec: "h264",
        });
        // A codec without a 4K encoder is refused for a 4K program, never
        // swapped for another one.
        expect(checkRequestedRecordingCodec(capabilities, "prores_422_lt", uhdProgram))
          .toEqual({ ok: false, reason: "program_format_exceeded" });
        // The same codec still records everything in the base envelope.
        expect(
          checkRequestedRecordingCodec(capabilities, "prores_422_lt", {
            width: 1920,
            height: 1080,
            fps: 60,
          }),
        ).toEqual({ ok: true, codec: "prores_422_lt" });
      });

      it("stays at 1080 lines on an Intel Mac, without the flag, and on Windows", () => {
        const heights = (deps: Parameters<typeof getMeetingCapabilities>[0]) =>
          getMeetingCapabilities(deps).recording?.codecs.map((entry) => entry.max_height);
        expect(heights({ platform: "darwin", recordingProbe: UHD_PROBE, host: BASE_HOST })).toEqual([
          1080, 1080, 1080, 1080, 1080,
        ]);
        expect(heights({ platform: "darwin", recordingProbe: MAC_PROBE, host: UHD_HOST })).toEqual([
          1080, 1080, 1080, 1080, 1080,
        ]);
        expect(
          heights({
            platform: "win32",
            recordingProbe: {
              backend: "mediafoundation",
              encoders: [{ codec: "h264", name: "NVIDIA H.264 Encoder MFT", uhd: true }],
            },
            host: UHD_HOST,
          }),
        ).toEqual([1080]);
      });

      it("takes a codec as 4K when any of its encoders takes 4K", () => {
        const capabilities = getMeetingCapabilities({
          platform: "darwin",
          recordingProbe: {
            backend: "videotoolbox",
            encoders: [
              { codec: "h264", name: "first", uhd: false },
              { codec: "h264", name: "second", uhd: true },
            ],
          },
          host: UHD_HOST,
        });
        expect(capabilities.recording?.codecs).toEqual([
          { codec: "h264", container: "mp4", max_height: 2160, max_fps: 60 },
        ]);
      });
    });

    it("offers no ProRes on a Mac without ProRes hardware", () => {
      const noProRes: MeetingRecordingProbeT = {
        backend: "videotoolbox",
        encoders: [
          { codec: "h264", name: "Apple H.264 (HW)" },
          { codec: "hevc", name: "Apple HEVC (HW)" },
        ],
      };
      expect(
        getMeetingCapabilities({ platform: "darwin", recordingProbe: noProRes })
          .recording?.codecs.map((entry) => entry.codec),
      ).toEqual(["h264", "hevc"]);
    });

    it("stays at H.264 on Windows even with HEVC hardware, and has no recorder elsewhere", () => {
      const windowsProbe: MeetingRecordingProbeT = {
        backend: "mediafoundation",
        encoders: [
          { codec: "h264", name: "NVIDIA H.264 Encoder MFT", vendor: "nvidia" },
          { codec: "hevc", name: "NVIDIA HEVC Encoder MFT", vendor: "nvidia" },
        ],
      };
      expect(
        getMeetingCapabilities({ platform: "win32", recordingProbe: windowsProbe })
          .recording,
      ).toEqual({
        codecs: [{ codec: "h264", container: "mp4", max_height: 1080, max_fps: 30 }],
        upload_copy: false,
      });
      expect(
        getMeetingCapabilities({ platform: "linux", recordingProbe: windowsProbe })
          .recording,
      ).toEqual({ codecs: [], upload_copy: false });
    });

    it("caps every codec of a platform recorder at a frame rate the platform runs", () => {
      expect(MEETING_RECORDER_CODEC_MAX_FPS).toEqual({
        darwin: {
          h264: 60,
          hevc: 60,
          prores_422_lt: 60,
          prores_422: 60,
          prores_422_hq: 60,
        },
        win32: { h264: 30 },
      });
      for (const platform of ["darwin", "win32"] as const) {
        expect(Object.keys(MEETING_RECORDER_CODEC_MAX_FPS[platform] ?? {})).toEqual(
          MEETING_RECORDER_SUPPORTED_CODECS[platform],
        );
        const capabilities = getMeetingCapabilities({
          platform,
          recordingProbe: MAC_PROBE,
        });
        const limits = getMeetingProgramFormatLimits(platform);
        for (const entry of capabilities.recording?.codecs ?? []) {
          expect(entry.max_height).toBeLessThanOrEqual(limits.max_height);
          expect(limits.fps).toContain(entry.max_fps);
          expect(entry.max_fps).toBe(MEETING_RECORDER_CODEC_MAX_FPS[platform]?.[entry.codec]);
        }
      }
    });

    describe("checkRequestedRecordingCodec", () => {
      const mac = getMeetingCapabilities({
        platform: "darwin",
        recordingProbe: MAC_PROBE,
      });
      const windows = getMeetingCapabilities({
        platform: "win32",
        recordingProbe: MAC_PROBE,
      });
      const refused = (reason: string) => ({ ok: false, reason });

      it("passes an advertised codec and names it", () => {
        expect(checkRequestedRecordingCodec(mac, "prores_422_hq", null)).toEqual({
          ok: true,
          codec: "prores_422_hq",
        });
        expect(checkRequestedRecordingCodec(windows, "h264", null)).toEqual({
          ok: true,
          codec: "h264",
        });
      });

      it("refuses a codec that is not advertised, a name outside the contract included", () => {
        expect(checkRequestedRecordingCodec(windows, "hevc", null)).toEqual(
          refused("encoder_unavailable"),
        );
        expect(checkRequestedRecordingCodec(mac, "av1", null)).toEqual(
          refused("encoder_unavailable"),
        );
      });

      it.each(["pending", "failed"] as const)(
        "refuses every codec while the probe is %s: the encoders are unknown",
        (recordingProbeState) => {
          const unknown = getMeetingCapabilities({
            platform: "darwin",
            recordingProbeState,
          });
          expect(checkRequestedRecordingCodec(unknown, "h264", null)).toEqual(
            refused("encoders_unknown"),
          );
        },
      );

      it("holds the codec to the running program: shorter edge and frame rate", () => {
        const capped = {
          ...mac,
          recording: {
            codecs: [
              { codec: "hevc", container: "mp4", max_height: 1080, max_fps: 30 },
            ],
            upload_copy: false,
          },
        } as const;
        const check = (width: number, height: number, fps: number) =>
          checkRequestedRecordingCodec(capped, "hevc", { width, height, fps });

        expect(check(1920, 1080, 30)).toEqual({ ok: true, codec: "hevc" });
        expect(check(1920, 1080, 25)).toEqual({ ok: true, codec: "hevc" });
        // Portrait is measured by its shorter edge.
        expect(check(1080, 1920, 30)).toEqual({ ok: true, codec: "hevc" });
        expect(check(1920, 1080, 50)).toEqual(refused("program_format_exceeded"));
        expect(check(1920, 1080, 60)).toEqual(refused("program_format_exceeded"));
        expect(check(3840, 2160, 30)).toEqual(refused("program_format_exceeded"));
        expect(check(2160, 3840, 30)).toEqual(refused("program_format_exceeded"));
      });

      it("records a 60 fps program with every macOS codec", () => {
        for (const entry of mac.recording?.codecs ?? []) {
          expect(
            checkRequestedRecordingCodec(mac, entry.codec, {
              width: 1920,
              height: 1080,
              fps: 60,
            }),
          ).toEqual({ ok: true, codec: entry.codec });
        }
      });
    });

    it("lists a codec once even when two hardware encoders offer it", () => {
      const probe: MeetingRecordingProbeT = {
        backend: "mediafoundation",
        encoders: [
          { codec: "h264", name: "NVIDIA H.264 Encoder MFT", vendor: "nvidia" },
          { codec: "h264", name: "Intel Quick Sync H.264", vendor: "intel" },
        ],
      };
      expect(
        getMeetingCapabilities({ platform: "win32", recordingProbe: probe }).recording
          ?.codecs,
      ).toEqual([{ codec: "h264", container: "mp4", max_height: 1080, max_fps: 30 }]);
    });

    it("advertises no codec without a hardware encoder for it (no software fallback)", () => {
      const hevcOnly: MeetingRecordingProbeT = {
        backend: "mediafoundation",
        encoders: [{ codec: "hevc", name: "HEVC Encoder MFT", vendor: "amd" }],
      };
      expect(
        getMeetingCapabilities({ platform: "win32", recordingProbe: hevcOnly })
          .recording,
      ).toEqual({
        codecs: [],
        upload_copy: false,
      });
      expect(
        getMeetingCapabilities({
          platform: "darwin",
          recordingProbe: { backend: "none", encoders: [] },
        }).recording,
      ).toEqual({ codecs: [], upload_copy: false });
    });
  });

  describe("recording_upload (ADR-0011)", () => {
    it("is false unless the bridge can upload, on every platform", () => {
      for (const platform of ["darwin", "win32", "linux"] as const) {
        expect(getMeetingCapabilities({ platform }).recording_upload).toBe(false);
        expect(getMeetingCapabilities({ platform, recordingUpload: true }).recording_upload).toBe(true);
      }
    });

    it("does not touch upload_copy, which stays reserved for the ProRes upload copy", () => {
      const capabilities = getMeetingCapabilities({
        platform: "darwin",
        recordingProbe: { backend: "videotoolbox", encoders: [{ codec: "h264" }] },
        recordingUpload: true,
      });
      expect(capabilities.recording_upload).toBe(true);
      expect(capabilities.recording?.upload_copy).toBe(false);
    });
  });

  it("advertises the per-layer canvas on every platform", () => {
    // A feature of the graphics renderer, not of the portrait engine: it must
    // not follow program_portrait.
    for (const platform of ["darwin", "win32", "linux"] as const) {
      expect(getMeetingCapabilities({ platform }).layer_canvas).toBe(true);
    }
  });

  it("defaults to the platform of the running process", () => {
    expect(getMeetingCapabilities()).toEqual(
      getMeetingCapabilities({ platform: process.platform }),
    );
  });

  it("keeps the error codes the web app matches on", () => {
    expect(MEETING_PROGRAM_PORTRAIT_UNSUPPORTED_CODE).toBe(
      "meeting_program_portrait_unsupported",
    );
    expect(MEETING_PROGRAM_FORMAT_UNSUPPORTED_CODE).toBe(
      "meeting_program_format_unsupported",
    );
    expect(MEETING_ENGINE_RESTART_REQUIRED_CODE).toBe(
      "meeting_engine_restart_required",
    );
    expect(MEETING_RECORDING_CODEC_UNSUPPORTED_CODE).toBe(
      "meeting_recording_codec_unsupported",
    );
    expect(MEETING_KEYER_FPS_UNSUPPORTED_CODE).toBe("meeting_keyer_fps_unsupported");
    expect(MEETING_KEYER_RESOLUTION_UNSUPPORTED_CODE).toBe(
      "meeting_keyer_resolution_unsupported",
    );
    // The codes the web app already uses for its own recording check.
    expect(MEETING_RECORDING_ACTIVE_CODE).toBe("meeting_recording_active");
    expect(MEETING_RECORDING_UNKNOWN_CODE).toBe("meeting_recording_unknown");
  });

  describe("keyer_max_height", () => {
    it.each(["darwin", "win32", "linux"] as const)(
      "advertises keying up to 1080 lines on %s, with and without the 4K program",
      (platform) => {
        expect(
          getMeetingCapabilities({ platform, host: BASE_HOST }).program_formats?.keyer_max_height,
        ).toBe(1080);
        expect(
          getMeetingCapabilities({ platform, host: UHD_HOST }).program_formats?.keyer_max_height,
        ).toBe(1080);
      },
    );

    it.each([
      [{ width: 1920, height: 1080, fps: 30 }, null],
      [{ width: 1080, height: 1920, fps: 30 }, null],
      [{ width: 1280, height: 720, fps: 25 }, null],
      [{ width: 3840, height: 2160, fps: 30 }, { program_height: 2160, keyer_max_height: 1080 }],
      [{ width: 3840, height: 2160, fps: 25 }, { program_height: 2160, keyer_max_height: 1080 }],
      // Measured by the shorter edge, like the codec gate.
      [{ width: 2160, height: 3840, fps: 30 }, { program_height: 2160, keyer_max_height: 1080 }],
    ])("checks %j against the limit", (format, excess) => {
      expect(findKeyerResolutionExcess(format, MAC_UHD_LIMITS)).toEqual(excess);
    });

    it("leaves a 1080p program at 60 fps to the frame-rate check", () => {
      const format = { width: 1920, height: 1080, fps: 60 };
      expect(findKeyerResolutionExcess(format, MAC_UHD_LIMITS)).toBeNull();
      expect(findKeyerFpsExcess(format, MAC_UHD_LIMITS)).toEqual({
        program_fps: 60,
        keyer_max_fps: 30,
      });
    });

    it("has nothing to exceed without a running program or without a limit", () => {
      const format = { width: 3840, height: 2160, fps: 30 };
      expect(findKeyerResolutionExcess(null, MAC_UHD_LIMITS)).toBeNull();
      expect(findKeyerResolutionExcess(format, undefined)).toBeNull();
      expect(
        findKeyerResolutionExcess(format, { max_width: 1920, max_height: 1080, fps: [30] }),
      ).toBeNull();
    });

    it("follows the advertised limit, not a fixed 1080", () => {
      const limits = { ...PROGRAM_FORMATS, keyer_max_height: 2160 };
      expect(findKeyerResolutionExcess({ width: 3840, height: 2160, fps: 30 }, limits))
        .toBeNull();
    });
  });

  describe("keyer_max_fps", () => {
    it.each(["darwin", "win32", "linux"] as const)(
      "advertises keying at up to 30 fps on %s",
      (platform) => {
        expect(
          getMeetingCapabilities({ platform }).program_formats?.keyer_max_fps,
        ).toBe(30);
      },
    );

    it.each(["darwin", "win32", "linux"] as const)(
      "starts a first-use engine on %s at 30 fps, a rate keying runs at",
      (platform) => {
        const firstUse = resolveMeetingProgramFormat({});
        const limits = getMeetingProgramFormatLimits(platform);
        expect(firstUse.fps).toBe(30);
        expect(isSupportedProgramFormat(firstUse, limits)).toBe(true);
        expect(findKeyerFpsExcess(firstUse, limits)).toBeNull();
      },
    );

    it.each([
      [25, null],
      [30, null],
      [50, { program_fps: 50, keyer_max_fps: 30 }],
      [60, { program_fps: 60, keyer_max_fps: 30 }],
    ])("checks a %i fps program against the limit", (fps, excess) => {
      expect(
        findKeyerFpsExcess(
          { width: 1920, height: 1080, fps },
          getMeetingProgramFormatLimits("darwin"),
        ),
      ).toEqual(excess);
    });

    it("follows the advertised limit, not a fixed 30", () => {
      const limits = { ...PROGRAM_FORMATS, fps: [25, 30, 50, 60], keyer_max_fps: 50 };
      expect(findKeyerFpsExcess({ width: 1920, height: 1080, fps: 50 }, limits)).toBeNull();
      expect(findKeyerFpsExcess({ width: 1920, height: 1080, fps: 60 }, limits)).toEqual({
        program_fps: 60,
        keyer_max_fps: 50,
      });
    });

    it("has nothing to exceed without a running program or without a limit", () => {
      expect(findKeyerFpsExcess(null, getMeetingProgramFormatLimits("darwin"))).toBeNull();
      const format = { width: 1920, height: 1080, fps: 60 };
      expect(findKeyerFpsExcess(format, undefined)).toBeNull();
      expect(
        findKeyerFpsExcess(format, { max_width: 1920, max_height: 1080, fps: [60] }),
      ).toBeNull();
    });
  });

  it("fills the engine defaults into a partial start payload", () => {
    expect(DEFAULT_MEETING_PROGRAM_FORMAT).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(resolveMeetingProgramFormat({})).toEqual({ width: 1920, height: 1080, fps: 30 });
    expect(resolveMeetingProgramFormat({ width: 1080, height: 1920 })).toEqual({
      width: 1080,
      height: 1920,
      fps: 30,
    });
    expect(resolveMeetingProgramFormat({ fps: 60 })).toEqual({
      width: 1920,
      height: 1080,
      fps: 60,
    });
  });

  it("treats only height > width as portrait", () => {
    expect(isPortraitGeometry({ width: 1080, height: 1920 })).toBe(true);
    expect(isPortraitGeometry({ width: 1920, height: 1080 })).toBe(false);
    expect(isPortraitGeometry({ width: 1080, height: 1080 })).toBe(false);
  });

  it("compares program formats by width, height and frame rate", () => {
    const format = { width: 1920, height: 1080, fps: 30 };
    expect(isSameProgramFormat(format, { ...format })).toBe(true);
    expect(isSameProgramFormat(format, { width: 1080, height: 1920, fps: 30 })).toBe(
      false,
    );
    expect(isSameProgramFormat(format, { ...format, fps: 25 })).toBe(false);
  });

  it.each([
    [{ width: 1920, height: 1080, fps: 30 }, true, true],
    [{ width: 1920, height: 1080, fps: 25 }, true, true],
    [{ width: 1280, height: 720, fps: 30 }, true, true],
    // Portrait is measured with its edges swapped.
    [{ width: 1080, height: 1920, fps: 30 }, true, true],
    [{ width: 720, height: 1280, fps: 25 }, true, true],
    // 50 and 60 fps on macOS only.
    [{ width: 1920, height: 1080, fps: 50 }, true, false],
    [{ width: 1920, height: 1080, fps: 60 }, true, false],
    [{ width: 1080, height: 1920, fps: 60 }, true, false],
    [{ width: 1920, height: 1080, fps: 24 }, false, false],
    [{ width: 1920, height: 1080, fps: 120 }, false, false],
    [{ width: 3840, height: 2160, fps: 30 }, false, false],
    [{ width: 2160, height: 3840, fps: 30 }, false, false],
    [{ width: 1920, height: 1200, fps: 30 }, false, false],
    [{ width: 1200, height: 1920, fps: 30 }, false, false],
  ])(
    "checks %j against the advertised program formats: macOS %s, elsewhere %s",
    (format, onMac, elsewhere) => {
      // The base envelope of macOS: an Intel Mac. The 4K program of a
      // qualifying Mac is checked in the 4K block above.
      expect(
        isSupportedProgramFormat(format, getMeetingProgramFormatLimits("darwin", BASE_HOST)),
      ).toBe(onMac);
      for (const platform of ["win32", "linux"] as const) {
        expect(
          isSupportedProgramFormat(format, getMeetingProgramFormatLimits(platform)),
        ).toBe(elsewhere);
      }
      expect(isSupportedProgramFormat(format)).toBe(
        isSupportedProgramFormat(format, getMeetingProgramFormatLimits(process.platform)),
      );
    },
  );

  it("checks a program format against explicit limits", () => {
    const limits = { max_width: 3840, max_height: 2160, fps: [50] };
    expect(isSupportedProgramFormat({ width: 3840, height: 2160, fps: 50 }, limits)).toBe(
      true,
    );
    expect(isSupportedProgramFormat({ width: 3840, height: 2160, fps: 30 }, limits)).toBe(
      false,
    );
  });
});
