import {
  createMeetingVirtualCameraConnection,
  MeetingVirtualCameraConnectionTracker,
  readVirtualCameraReadiness,
  VIRTUAL_CAMERA_CONNECTION_ID,
  type MeetingVirtualCameraObservationT,
} from "./meeting-virtual-camera-connection.js";

const READY = { ready: true, code: null, message: null };

const observation = (
  overrides: Partial<MeetingVirtualCameraObservationT> = {},
): MeetingVirtualCameraObservationT => ({
  wanted: true,
  helper: "running",
  helperError: null,
  restartAttempt: 0,
  restartDueAt: null,
  status: READY,
  ...overrides,
});

const createTracker = () => {
  const clock = { now: 1_000_000 };
  const tracker = new MeetingVirtualCameraConnectionTracker({ now: () => clock.now });
  return { tracker, clock };
};

describe("readVirtualCameraReadiness", () => {
  it("reads the macOS extension status", () => {
    expect(readVirtualCameraReadiness({ running: true, installed: true })).toEqual(READY);
    expect(
      readVirtualCameraReadiness({
        running: false,
        requiresUserApproval: true,
        code: "user_activation_required",
        message: "Allow the camera extension in System Settings.",
      }),
    ).toEqual({
      ready: false,
      code: "user_activation_required",
      message: "Allow the camera extension in System Settings.",
    });
  });

  it("names a macOS status without a code as not active", () => {
    expect(readVirtualCameraReadiness({ running: false })).toEqual({
      ready: false,
      code: "virtual_camera_not_active",
      message: null,
    });
  });

  it("reads the Windows helper status", () => {
    expect(readVirtualCameraReadiness({ active: true, supported: true })).toEqual(READY);
    expect(
      readVirtualCameraReadiness({
        active: false,
        supported: true,
        last_error: "Class not registered",
      }),
    ).toEqual({
      ready: false,
      code: "virtual_camera_not_active",
      message: "Class not registered",
    });
    expect(
      readVirtualCameraReadiness({ active: false, supported: false, last_error: null }),
    ).toEqual({ ready: false, code: "virtual_camera_unsupported", message: null });
  });

  it("returns null for anything that is no status", () => {
    expect(readVirtualCameraReadiness(undefined)).toBeNull();
    expect(readVirtualCameraReadiness(null)).toBeNull();
    expect(readVirtualCameraReadiness("running")).toBeNull();
    expect(readVirtualCameraReadiness([])).toBeNull();
    expect(readVirtualCameraReadiness({})).toBeNull();
  });
});

describe("MeetingVirtualCameraConnectionTracker", () => {
  it("is off before anyone switched the virtual camera on", () => {
    const { tracker } = createTracker();

    expect(tracker.getState()).toMatchObject({
      id: VIRTUAL_CAMERA_CONNECTION_ID,
      kind: "virtual_camera",
      desired: false,
      phase: "off",
      target: null,
      attempt: 0,
      next_attempt_at: null,
      last_error: null,
    });
  });

  it("is off while it is not wanted, also when the extension is active", () => {
    const { tracker } = createTracker();

    tracker.observe(observation({ wanted: false }));

    expect(tracker.getState()).toMatchObject({ desired: false, phase: "off", target: null });
  });

  it("is connected while it is switched on and the system offers it", () => {
    const { tracker } = createTracker();

    tracker.observe(observation());

    expect(tracker.getState()).toMatchObject({
      desired: true,
      phase: "connected",
      target: { kind: "virtual_camera" },
      last_error: null,
    });
  });

  it("is connecting until the first status read of a running helper", () => {
    const { tracker } = createTracker();

    tracker.observe(observation({ helper: "starting", status: null }));
    expect(tracker.getState().phase).toBe("connecting");

    tracker.observe(observation({ status: null }));
    expect(tracker.getState()).toMatchObject({ phase: "connecting", last_error: null });
  });

  it("is connecting with the helper's reason while the system does not offer it", () => {
    const { tracker, clock } = createTracker();
    tracker.observe(observation());
    clock.now += 4000;

    tracker.observe(
      observation({
        status: {
          ready: false,
          code: "user_activation_required",
          message: "Allow the camera extension in System Settings.",
        },
      }),
    );

    expect(tracker.getState()).toMatchObject({
      desired: true,
      phase: "connecting",
      since: 1_004_000,
      next_attempt_at: null,
      last_error: {
        code: "user_activation_required",
        message: "Allow the camera extension in System Settings.",
        at: 1_004_000,
      },
    });
  });

  it("gives a reason without a text a general one", () => {
    const { tracker } = createTracker();

    tracker.observe(observation({ status: { ready: false, code: null, message: null } }));

    expect(tracker.getState().last_error).toMatchObject({
      code: "virtual_camera_not_active",
      message: "The virtual camera is not active.",
    });
  });

  it("is waiting with the next attempt while the crashed helper is restarted", () => {
    const { tracker } = createTracker();
    tracker.observe(observation());

    tracker.observe(
      observation({
        helper: "error",
        helperError: "Meeting helper exited unexpectedly (code null)",
        restartAttempt: 1,
        restartDueAt: 1_001_000,
        status: null,
      }),
    );

    expect(tracker.getState()).toMatchObject({
      desired: true,
      phase: "waiting",
      attempt: 1,
      next_attempt_at: 1_001_000,
      last_error: { code: "helper_crashed" },
    });
  });

  it("counts a loss and the return, and no loss when it is switched off", () => {
    const { tracker, clock } = createTracker();
    tracker.observe(observation());
    clock.now += 10_000;
    tracker.observe(
      observation({ helper: "error", restartAttempt: 1, restartDueAt: clock.now + 1000, status: null }),
    );
    clock.now += 2000;
    tracker.observe(observation());
    tracker.observe(observation({ wanted: false }));

    expect(tracker.getState().stats).toMatchObject({
      connects: 2,
      drops: 1,
      recoveries: 1,
      last_recovery_ms: 2000,
    });
  });

  it("tells its listeners of a change once", () => {
    const { tracker } = createTracker();
    const listener = jest.fn();
    tracker.subscribe(listener);

    tracker.observe(observation());
    tracker.observe(observation());
    tracker.observe(observation({ wanted: false }));

    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("createMeetingVirtualCameraConnection", () => {
  it("offers the tracker's state under its id and cannot be switched from the list", async () => {
    const { tracker } = createTracker();
    tracker.observe(observation());
    const connection = createMeetingVirtualCameraConnection(tracker);

    expect(connection.id).toBe("virtual_camera");
    expect(connection.kind).toBe("virtual_camera");
    expect(connection.getState()).toEqual(tracker.getState());
    await expect(connection.setDesired(true)).rejects.toMatchObject({
      code: "connection_not_switchable",
    });
  });
});
