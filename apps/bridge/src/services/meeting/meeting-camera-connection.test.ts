import {
  createMeetingCameraConnection,
  MEETING_CAMERA_CONNECTION_ID,
  MeetingCameraConnectionTracker,
  type MeetingCameraObservationT,
} from "./meeting-camera-connection.js";

const observation = (
  overrides: Partial<MeetingCameraObservationT> = {},
): MeetingCameraObservationT => ({
  wanted: true,
  helper: "running",
  helperError: null,
  restartAttempt: 0,
  restartDueAt: null,
  camera: { running: true, stalled: false, lastError: null },
  cameraRetryAttempt: 0,
  cameraRetryDueAt: null,
  target: { stable_key: "cam-1", camera_index: 0 },
  ...overrides,
});

const createTracker = () => {
  const clock = { now: 1_000_000 };
  const tracker = new MeetingCameraConnectionTracker({ now: () => clock.now });
  return { tracker, clock };
};

describe("MeetingCameraConnectionTracker", () => {
  describe("what the camera is doing", () => {
    it("is off before anyone started a camera", () => {
      const { tracker } = createTracker();

      expect(tracker.getState()).toMatchObject({
        id: MEETING_CAMERA_CONNECTION_ID,
        kind: "meeting_camera",
        desired: false,
        phase: "off",
        target: null,
        attempt: 0,
        next_attempt_at: null,
        last_error: null,
      });
    });

    it("is off while no camera is wanted, also with the engine running", () => {
      const { tracker } = createTracker();

      tracker.observe(observation({ wanted: false, target: null }));

      expect(tracker.getState()).toMatchObject({ desired: false, phase: "off", target: null });
    });

    it("is connected while the helper runs and the camera delivers", () => {
      const { tracker } = createTracker();

      tracker.observe(observation());

      expect(tracker.getState()).toMatchObject({
        desired: true,
        phase: "connected",
        target: { kind: "meeting_camera", stable_key: "cam-1", camera_index: 0 },
        attempt: 0,
        next_attempt_at: null,
        last_error: null,
      });
    });

    it("is connecting while the helper starts or its status is not read yet", () => {
      const { tracker } = createTracker();

      tracker.observe(observation({ helper: "starting", camera: null }));
      expect(tracker.getState().phase).toBe("connecting");

      tracker.observe(observation({ helper: "running", camera: null }));
      expect(tracker.getState().phase).toBe("connecting");
    });

    it("is connecting with the reason while the helper reopens a camera that hangs", () => {
      const { tracker, clock } = createTracker();
      tracker.observe(observation());
      clock.now += 5000;

      tracker.observe(
        observation({
          camera: { running: true, stalled: true, lastError: "Camera stopped delivering frames." },
        }),
      );

      expect(tracker.getState()).toMatchObject({
        phase: "connecting",
        since: 1_005_000,
        last_error: {
          code: "camera_stalled",
          message: "Camera stopped delivering frames.",
          at: 1_005_000,
        },
      });
    });

    it("is waiting with the next attempt while the crashed helper is restarted", () => {
      const { tracker } = createTracker();
      tracker.observe(observation());

      tracker.observe(
        observation({
          helper: "error",
          helperError: "Meeting helper exited unexpectedly (code null)",
          restartAttempt: 2,
          restartDueAt: 1_002_000,
          camera: null,
        }),
      );

      expect(tracker.getState()).toMatchObject({
        desired: true,
        phase: "waiting",
        attempt: 2,
        next_attempt_at: 1_002_000,
        last_error: {
          code: "helper_crashed",
          message: "Meeting helper exited unexpectedly (code null)",
        },
      });
    });

    it("is connecting during the restart attempt itself", () => {
      const { tracker } = createTracker();

      tracker.observe(
        observation({ helper: "error", restartAttempt: 2, restartDueAt: null, camera: null }),
      );

      expect(tracker.getState()).toMatchObject({ phase: "connecting", attempt: 2 });
    });

    it("is waiting while the helper runs again but the camera could not be opened yet", () => {
      const { tracker } = createTracker();

      tracker.observe(
        observation({
          camera: { running: false, stalled: false, lastError: "Camera not found." },
          cameraRetryAttempt: 3,
          cameraRetryDueAt: 1_008_000,
        }),
      );

      expect(tracker.getState()).toMatchObject({
        phase: "waiting",
        attempt: 3,
        next_attempt_at: 1_008_000,
        last_error: { code: "camera_not_running", message: "Camera not found." },
      });
    });

    it("is connecting when the camera does not run and nothing is scheduled (an open is under way)", () => {
      const { tracker } = createTracker();

      tracker.observe(observation({ camera: { running: false, stalled: false, lastError: null } }));

      expect(tracker.getState()).toMatchObject({ phase: "connecting", next_attempt_at: null });
    });
  });

  describe("when the phase began", () => {
    it("moves only when the phase changes", () => {
      const { tracker, clock } = createTracker();
      tracker.observe(observation());
      const connectedSince = tracker.getState().since;

      clock.now += 2000;
      tracker.observe(observation());
      expect(tracker.getState().since).toBe(connectedSince);

      clock.now += 2000;
      tracker.observe(observation({ helper: "error", restartDueAt: clock.now + 1000, camera: null }));
      expect(tracker.getState().since).toBe(1_004_000);
    });

    it("keeps the time of an error while its text stays the same", () => {
      const { tracker, clock } = createTracker();
      const stalled = observation({
        camera: { running: true, stalled: true, lastError: "Camera stopped delivering frames." },
      });
      tracker.observe(stalled);
      clock.now += 2000;
      tracker.observe(stalled);

      expect(tracker.getState().last_error?.at).toBe(1_000_000);
    });
  });

  describe("listeners", () => {
    it("hear a change once and nothing for a repeated observation", () => {
      const { tracker } = createTracker();
      const listener = jest.fn();
      tracker.subscribe(listener);

      tracker.observe(observation());
      tracker.observe(observation());
      expect(listener).toHaveBeenCalledTimes(1);

      tracker.observe(observation({ helper: "error", restartDueAt: 1_001_000, camera: null }));
      expect(listener).toHaveBeenCalledTimes(2);
    });

    it("stop hearing after they unsubscribed", () => {
      const { tracker } = createTracker();
      const listener = jest.fn();
      const unsubscribe = tracker.subscribe(listener);
      unsubscribe();

      tracker.observe(observation());

      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe("counters", () => {
    it("count a loss and the return of the camera", () => {
      const { tracker, clock } = createTracker();
      tracker.observe(observation());
      clock.now += 10_000;
      tracker.observe(
        observation({ helper: "error", restartAttempt: 1, restartDueAt: clock.now + 1000, camera: null }),
      );
      clock.now += 3000;
      tracker.observe(observation());

      expect(tracker.getState().stats).toMatchObject({
        connects: 2,
        drops: 1,
        recoveries: 1,
        failed_attempts: 1,
        last_recovery_ms: 3000,
      });
    });

    it("do not count a camera the operator stopped as lost", () => {
      const { tracker } = createTracker();
      tracker.observe(observation());

      tracker.observe(observation({ wanted: false, target: null, camera: null }));

      expect(tracker.getState().stats).toMatchObject({ connects: 1, drops: 0 });
    });
  });
});

describe("createMeetingCameraConnection", () => {
  it("offers the tracker's state under the camera's id and cannot be switched from the list", async () => {
    const { tracker } = createTracker();
    tracker.observe(observation());
    const connection = createMeetingCameraConnection(tracker);

    expect(connection.id).toBe("meeting_camera");
    expect(connection.kind).toBe("meeting_camera");
    expect(connection.getState()).toEqual(tracker.getState());
    await expect(connection.setDesired(false)).rejects.toMatchObject({
      code: "connection_not_switchable",
    });
  });

  it("passes changes on to the list", () => {
    const { tracker } = createTracker();
    const connection = createMeetingCameraConnection(tracker);
    const listener = jest.fn();
    connection.subscribe(listener);

    tracker.observe(observation());

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
