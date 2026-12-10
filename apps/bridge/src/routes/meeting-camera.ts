import type { FastifyInstance, FastifyPluginOptions } from "fastify";

import { meetingHelperManager } from "../services/meeting/meeting-helper-manager.js";
import { enforceLocalOrToken } from "./route-guards.js";

type MeetingCameraRouteDepsT = {
  enforceLocalOrToken: typeof enforceLocalOrToken;
  manager: Pick<
    typeof meetingHelperManager,
    "getClient" | "isRunning" | "getContinuityDiagnostics"
  >;
};

type MeetingCameraRouteOptionsT =
  FastifyPluginOptions & Partial<MeetingCameraRouteDepsT>;

/**
 * Registers the local-only meeting camera routes: the wake notice of the
 * desktop app's resume/unlock hook (it reopens no camera, the helper only
 * pauses its stall watch) and the continuity diagnostics (helper starts and
 * exits, camera sessions, camera picture age, virtual-camera connects).
 */
export async function registerMeetingCameraRoute(
  fastify: FastifyInstance,
  options: MeetingCameraRouteOptionsT,
): Promise<void> {
  const deps: MeetingCameraRouteDepsT = {
    enforceLocalOrToken,
    manager: meetingHelperManager,
    ...options,
  };

  fastify.post("/meeting/camera/wake", async (request, reply) => {
    if (!deps.enforceLocalOrToken(request, reply)) {
      return;
    }
    const client = deps.manager.isRunning() ? deps.manager.getClient() : null;
    if (!client) {
      return { ok: true, grace_ms: 0 };
    }
    const result = await client.cameraWake();
    return {
      ok: result.ok !== false,
      grace_ms: typeof result.grace_ms === "number" ? result.grace_ms : 0,
    };
  });

  fastify.get("/meeting/continuity", async (request, reply) => {
    if (!deps.enforceLocalOrToken(request, reply)) {
      return;
    }
    return deps.manager.getContinuityDiagnostics();
  });
}
