import {
  decideStatusPublish,
  projectStableStatus,
  STATUS_METRICS_PUBLISH_INTERVAL_MS,
} from "./status-publish-policy.js";

function makeStatus(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    manager: { state: "running", pid: 1 },
    engine: {
      active_camera_index: 0,
      rendered_frames: 100,
      reused_frames: 5,
      published_preview_frames: 90,
      written_framebus_frames: 100,
    },
    framebus: { running: true, name: "bfy-meet" },
    keyer: {
      status: {
        provider: "coreml",
        inference_ms: 12.5,
        metrics: { keyer_fps: 29.9, dropped_frames: 3 },
      },
    },
    recording: { active: false, elapsed_seconds: 0, video_frames: 0 },
    virtualCamera: { active: false },
    ...overrides,
  };
}

const makeScreenCapture = (
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  running: true,
  picker_pending: false,
  source_id: "display:1",
  kind: "display",
  title: "Display 1",
  app_name: null,
  width: 1920,
  height: 1080,
  captured_frames: 10,
  last_error: null,
  last_error_at: null,
  capabilities: {
    supported: true,
    system_picker: true,
    enumeration: true,
    permission_status: "authorized",
    unsupported_reason: null,
  },
  ...overrides,
});

describe("status-publish-policy", () => {
  it("projection ignores per-frame counters and keyer metrics", () => {
    const a = projectStableStatus(makeStatus());
    const b = projectStableStatus(
      makeStatus({
        engine: {
          active_camera_index: 0,
          rendered_frames: 200,
          reused_frames: 50,
          published_preview_frames: 180,
          written_framebus_frames: 200,
        },
        keyer: {
          status: {
            provider: "coreml",
            inference_ms: 40,
            metrics: { keyer_fps: 12, dropped_frames: 99 },
          },
        },
      }),
    );
    expect(a).toBe(b);
    expect(a).not.toContain("rendered_frames");
    expect(a).not.toContain("keyer_fps");
    expect(a).toContain("coreml");
  });

  it("projection ignores the recorder audio sample counters", () => {
    const a = projectStableStatus(
      makeStatus({
        recording: {
          active: false,
          elapsed_seconds: 0,
          video_frames: 0,
          audio_samples_written: 100,
          audio_samples_dropped: 2,
        },
      }),
    );
    const b = projectStableStatus(
      makeStatus({
        recording: {
          active: false,
          elapsed_seconds: 0,
          video_frames: 0,
          audio_samples_written: 4000,
          audio_samples_dropped: 7,
        },
      }),
    );
    expect(a).toBe(b);
    expect(a).not.toContain("audio_samples_written");
  });

  it("projection ignores the recorder backlog counters", () => {
    // macOS recorder worker (Nov 2026): dropped_frames / queued_frames move
    // on every poll while recording, same nature as video_frames.
    const a = projectStableStatus(
      makeStatus({
        recording: {
          active: false,
          elapsed_seconds: 0,
          video_frames: 0,
          dropped_frames: 1,
          queued_frames: 0,
        },
      }),
    );
    const b = projectStableStatus(
      makeStatus({
        recording: {
          active: false,
          elapsed_seconds: 0,
          video_frames: 0,
          dropped_frames: 12,
          queued_frames: 2,
        },
      }),
    );
    expect(a).toBe(b);
    expect(a).not.toContain("dropped_frames");
    expect(a).not.toContain("queued_frames");
  });

  it("skips an identical projection inside the metrics interval", () => {
    const first = decideStatusPublish({
      status: makeStatus(),
      force: false,
      lastProjection: null,
      lastPublishedAt: null,
      now: 10_000,
    });
    expect(first.publish).toBe(true);
    expect(first.reason).toBe("projection_changed");

    const second = decideStatusPublish({
      status: makeStatus({ engine: { active_camera_index: 0, rendered_frames: 999 } }),
      force: false,
      lastProjection: first.projection,
      lastPublishedAt: 10_000,
      now: 12_000,
    });
    expect(second.publish).toBe(false);
    expect(second.reason).toBe("unchanged");
  });

  it("publishes a metrics-only change once the interval elapsed", () => {
    const first = decideStatusPublish({
      status: makeStatus(),
      force: false,
      lastProjection: null,
      lastPublishedAt: null,
      now: 10_000,
    });
    const later = decideStatusPublish({
      status: makeStatus(),
      force: false,
      lastProjection: first.projection,
      lastPublishedAt: 10_000,
      now: 10_000 + STATUS_METRICS_PUBLISH_INTERVAL_MS,
    });
    expect(later.publish).toBe(true);
    expect(later.reason).toBe("metrics_interval");
  });

  it("always publishes while a recording is active", () => {
    const status = makeStatus({
      recording: { active: true, elapsed_seconds: 4, video_frames: 120 },
    });
    const projection = projectStableStatus(status);
    const decision = decideStatusPublish({
      status: { ...status, recording: { active: true, elapsed_seconds: 5, video_frames: 150 } },
      force: false,
      lastProjection: projection,
      lastPublishedAt: 10_000,
      now: 12_000,
    });
    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("recording_active");
  });

  it("force always publishes", () => {
    const status = makeStatus();
    const decision = decideStatusPublish({
      status,
      force: true,
      lastProjection: projectStableStatus(status),
      lastPublishedAt: 10_000,
      now: 10_001,
    });
    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("forced");
  });

  it("publishes immediately on a state change", () => {
    const status = makeStatus();
    const decision = decideStatusPublish({
      status: makeStatus({
        keyer: { status: { provider: "vision", inference_ms: 1, metrics: {} } },
      }),
      force: false,
      lastProjection: projectStableStatus(status),
      lastPublishedAt: 10_000,
      now: 10_001,
    });
    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("projection_changed");
  });

  it("ignores program_dirty/graphics_dirty flips in the projection", () => {
    const a = projectStableStatus(
      makeStatus({
        engine: {
          active_camera_index: 0,
          program_revision: 7,
          program_dirty: true,
          graphics_dirty: false,
          program: { media_layer: { enabled: true, mode: "pip" } },
        },
      }),
    );
    const b = projectStableStatus(
      makeStatus({
        engine: {
          active_camera_index: 0,
          program_revision: 7,
          program_dirty: false,
          graphics_dirty: true,
          program: { media_layer: { enabled: true, mode: "pip" } },
        },
      }),
    );
    expect(a).toBe(b);
    expect(a).not.toContain("program_dirty");
  });

  it("publishes when program_revision changes", () => {
    const before = makeStatus({
      engine: {
        active_camera_index: 0,
        program_revision: 7,
        program: { media_layer: { enabled: false, mode: "pip" } },
      },
    });
    const decision = decideStatusPublish({
      status: makeStatus({
        engine: {
          active_camera_index: 0,
          program_revision: 8,
          program: { media_layer: { enabled: true, mode: "fullscreen" } },
        },
      }),
      force: false,
      lastProjection: projectStableStatus(before),
      lastPublishedAt: 10_000,
      now: 10_001,
    });
    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("projection_changed");
  });

  it("ignores screen captured_frames-only changes inside the metrics interval", () => {
    const before = makeStatus({
      engine: { screen_capture: makeScreenCapture({ captured_frames: 10 }) },
    });
    const decision = decideStatusPublish({
      status: makeStatus({
        engine: { screen_capture: makeScreenCapture({ captured_frames: 99 }) },
      }),
      force: false,
      lastProjection: projectStableStatus(before),
      lastPublishedAt: 10_000,
      now: 10_001,
    });

    expect(decision.publish).toBe(false);
    expect(decision.reason).toBe("unchanged");
  });

  it("publishes immediately when screen capture running flips", () => {
    const before = makeStatus({
      engine: {
        screen_capture: makeScreenCapture({
          running: false,
          source_id: null,
          kind: null,
          title: null,
          width: null,
          height: null,
          captured_frames: 0,
        }),
      },
    });
    const decision = decideStatusPublish({
      status: makeStatus({
        engine: { screen_capture: makeScreenCapture({ captured_frames: 1 }) },
      }),
      force: false,
      lastProjection: projectStableStatus(before),
      lastPublishedAt: 10_000,
      now: 10_001,
    });

    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("projection_changed");
  });

  it("publishes when content_source changes", () => {
    const before = makeStatus({
      content_source: { video: null, browser: null },
    });
    const decision = decideStatusPublish({
      status: makeStatus({
        content_source: {
          video: {
            asset_id: "asset-1",
            muted: false,
            loop: true,
            mode: "pip",
            x: 0.6,
            y: 0.6,
            width: 0.35,
            height: 0.35,
            rotation: 0,
            rotation_x: 0,
            rotation_y: 0,
            updated_at: 100,
          },
          browser: null,
        },
      }),
      force: false,
      lastProjection: projectStableStatus(before),
      lastPublishedAt: 10_000,
      now: 10_001,
    });

    expect(decision.publish).toBe(true);
    expect(decision.reason).toBe("projection_changed");
  });

  it("ignores updated_at-only changes in the projection", () => {
    const before = makeStatus({
      content_source: {
        video: {
          asset_id: "asset-1",
          muted: false,
          loop: true,
          mode: "pip",
          x: 0.6,
          y: 0.6,
          width: 0.35,
          height: 0.35,
          rotation: 0,
          rotation_x: 0,
          rotation_y: 0,
          updated_at: 100,
        },
        browser: null,
      },
    });
    const decision = decideStatusPublish({
      status: makeStatus({
        content_source: {
          video: {
            asset_id: "asset-1",
            muted: false,
            loop: true,
            mode: "pip",
            x: 0.6,
            y: 0.6,
            width: 0.35,
            height: 0.35,
            rotation: 0,
            rotation_x: 0,
            rotation_y: 0,
            updated_at: 200,
          },
          browser: null,
        },
      }),
      force: false,
      lastProjection: projectStableStatus(before),
      lastPublishedAt: 10_000,
      now: 10_001,
    });

    expect(decision.publish).toBe(false);
    expect(decision.reason).toBe("unchanged");
  });
});

describe("status-publish-policy with a running macOS camera (audit MGR-V6, CMD-V10)", () => {
  // The shape of a macOS state.get with an open camera, as the bridge
  // publishes it: per-stream counters, the helper's event ring and the
  // continuity counters move on every 2 s poll.
  const pollStatus = (poll: number, overrides: Record<string, unknown> = {}) =>
    makeStatus({
      engine: {
        active_camera_index: 0,
        camera_running: true,
        rendered_frames: 100 + poll * 60,
        cameras_open: [
          {
            camera_index: 0,
            stable_key: "0x1420000046d0825",
            frames: 1842 + poll * 60,
            last_frame_age_ms: 31 + (poll % 3),
            pending: false,
          },
        ],
        helper_events: {
          seq: 12 + poll,
          events: [{ seq: 12 + poll, line: { type: "x" } }],
        },
        continuity: {
          camera_sessions: {
            "0x1420000046d0825": {
              session_token: "1a2b3c4d-1",
              opens: 1,
              closes: 0,
            },
          },
          program_camera: {
            current_ms: 20 + (poll % 5),
            max_ms: 40 + poll,
            max_10s_ms: 40,
            stale_total_ms: poll,
          },
          vcam_raw_connects: 1,
          ticks_without_camera_layer: poll,
        },
        ...overrides,
      },
      continuity: {
        helper_process: {
          starts: 1,
          exits: {
            stopped: 0,
            crashed: 0,
            control_channel_lost: 0,
            start_failed: 0,
          },
        },
      },
    });

  it("projects only counters apart as the same status", () => {
    expect(projectStableStatus(pollStatus(1))).toBe(
      projectStableStatus(pollStatus(2)),
    );
    const projection = projectStableStatus(pollStatus(1));
    expect(projection).not.toContain("last_frame_age_ms");
    expect(projection).not.toContain("helper_events");
    expect(projection).not.toContain("continuity");
    expect(projection).toContain("0x1420000046d0825");
  });

  it("still publishes a change of the open cameras at once", () => {
    const decision = decideStatusPublish({
      status: pollStatus(2, {
        cameras_open: [
          {
            camera_index: 0,
            stable_key: "0x1420000046d0825",
            frames: 9,
            last_frame_age_ms: 1,
            pending: false,
          },
          {
            camera_index: 1,
            stable_key: "0x8020000005ac8514",
            frames: 0,
            last_frame_age_ms: null,
            pending: true,
          },
        ],
      }),
      force: false,
      lastProjection: projectStableStatus(pollStatus(1)),
      lastPublishedAt: 10_000,
      now: 12_000,
    });
    expect(decision).toMatchObject({
      publish: true,
      reason: "projection_changed",
    });
  });

  // Camera opens the helper runs as jobs (engine.camera_opens, rule R9 of
  // the camera cleanup plan): the ages of a listed job move on every poll.
  const openJob = (poll: number, state: string) => ({
    job: 3,
    method: "camera.start",
    state,
    age_ms: 100 + poll * 2000,
    run_ms: 80 + poll * 2000,
    stable_key: "cam-b",
    camera_index: 1,
  });

  it("projects a pending camera open whose ages moved as the same status", () => {
    expect(projectStableStatus(pollStatus(1, { camera_opens: [openJob(1, "running")] }))).toBe(
      projectStableStatus(pollStatus(2, { camera_opens: [openJob(2, "running")] })),
    );
    const projection = projectStableStatus(
      pollStatus(1, { camera_opens: [openJob(1, "running")] }),
    );
    expect(projection).not.toContain("age_ms");
    expect(projection).not.toContain("run_ms");
    expect(projection).toContain("camera_opens");
  });

  it.each([
    ["a camera open that begins", [], [openJob(2, "running")]],
    ["a camera open that ends", [openJob(1, "running")], [{ ...openJob(2, "done"), result: { ok: true } }]],
    ["a camera open that fails", [openJob(1, "running")], [{ ...openJob(2, "failed"), error: { code: "camera_start_failed", message: "x" } }]],
  ])("publishes %s at once", (_name, before, after) => {
    const decision = decideStatusPublish({
      status: pollStatus(2, { camera_opens: after }),
      force: false,
      lastProjection: projectStableStatus(pollStatus(1, { camera_opens: before })),
      lastPublishedAt: 10_000,
      now: 12_000,
    });
    expect(decision).toMatchObject({ publish: true, reason: "projection_changed" });
  });

  it("keeps the 6 s floor while only counters move", () => {
    // Pinned: the web app mirrors this value (MEETING_STATUS_PUBLISH_INTERVAL_MS
    // in lib/meeting/meeting-status-liveness.ts) and reads the state after
    // 12 s without a status. Changing it needs the web app first.
    expect(STATUS_METRICS_PUBLISH_INTERVAL_MS).toBe(6000);
    let lastProjection: string | null = null;
    let lastPublishedAt: number | null = null;
    const published: number[] = [];
    for (let poll = 0; poll <= 15; poll += 1) {
      const now = 10_000 + poll * 2000;
      const decision = decideStatusPublish({
        status: pollStatus(poll),
        force: false,
        lastProjection,
        lastPublishedAt,
        now,
      });
      if (decision.publish) {
        published.push(now - 10_000);
        lastProjection = decision.projection;
        lastPublishedAt = now;
      }
    }
    // Every poll published before (2 s); now every third, never less often.
    expect(published).toEqual([0, 6000, 12_000, 18_000, 24_000, 30_000]);
  });
});
