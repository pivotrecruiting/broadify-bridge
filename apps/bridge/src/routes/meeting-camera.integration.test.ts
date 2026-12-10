import Fastify from "fastify";

import { registerMeetingCameraRoute } from "./meeting-camera.js";

describe("registerMeetingCameraRoute integration", () => {
  it("returns reopened false when the meeting engine is not running", async () => {
    const app = Fastify();
    const cameraReopen = jest.fn();
    await app.register(registerMeetingCameraRoute, {
      enforceLocalOrToken: () => true,
      manager: {
        getClient: () => ({ cameraReopen }),
        isRunning: () => false,
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/meeting/camera/reopen",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, reopened: false });
    expect(cameraReopen).not.toHaveBeenCalled();
  });

  it("calls cameraReopen when the meeting engine is running", async () => {
    const app = Fastify();
    const cameraReopen = jest.fn().mockResolvedValue({ ok: true, reopened: true });
    await app.register(registerMeetingCameraRoute, {
      enforceLocalOrToken: () => true,
      manager: {
        getClient: () => ({ cameraReopen }),
        isRunning: () => true,
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/meeting/camera/reopen",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, reopened: true });
    expect(cameraReopen).toHaveBeenCalledTimes(1);
  });

  it("does not run when local/token auth fails", async () => {
    const app = Fastify();
    const cameraReopen = jest.fn();
    await app.register(registerMeetingCameraRoute, {
      enforceLocalOrToken: (_request, reply) => {
        reply.code(403).send({ error: "forbidden" });
        return false;
      },
      manager: {
        getClient: () => ({ cameraReopen }),
        isRunning: () => true,
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/meeting/camera/reopen",
    });

    expect(response.statusCode).toBe(403);
    expect(cameraReopen).not.toHaveBeenCalled();
  });

  it("answers GET /meeting/continuity with the manager's diagnostics", async () => {
    const app = Fastify();
    const diagnostics = {
      helper_process: {
        starts: 2,
        exits: {
          stopped: 0,
          crashed: 1,
          control_channel_lost: 0,
          start_failed: 0,
        },
      },
      helper: null,
    };
    const getContinuityDiagnostics = jest.fn().mockResolvedValue(diagnostics);
    await app.register(registerMeetingCameraRoute, {
      enforceLocalOrToken: () => true,
      manager: {
        getClient: () => null,
        isRunning: () => false,
        getContinuityDiagnostics,
      },
    });

    const response = await app.inject({
      method: "GET",
      url: "/meeting/continuity",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(diagnostics);
    expect(getContinuityDiagnostics).toHaveBeenCalledTimes(1);
  });

  it("keeps GET /meeting/continuity local", async () => {
    const app = Fastify();
    const getContinuityDiagnostics = jest.fn();
    await app.register(registerMeetingCameraRoute, {
      enforceLocalOrToken: (_request, reply) => {
        reply.code(403).send({ error: "forbidden" });
        return false;
      },
      manager: {
        getClient: () => null,
        isRunning: () => true,
        getContinuityDiagnostics,
      },
    });

    const response = await app.inject({
      method: "GET",
      url: "/meeting/continuity",
    });

    expect(response.statusCode).toBe(403);
    expect(getContinuityDiagnostics).not.toHaveBeenCalled();
  });
});
