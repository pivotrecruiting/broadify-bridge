import type { ConnectionsStatusT } from "@broadify/protocol";
import { getBridgeContext } from "../bridge-context.js";
import { createCompanionConnection } from "../companion/companion-connection.js";
import { companionService } from "../companion/companion-service.js";
import { engineAdapter } from "../engine-adapter.js";
import { createEngineConnection } from "../engine/engine-connection.js";
import { graphicsManager } from "../graphics/graphics-manager.js";
import { createGraphicsOutputConnection } from "../graphics/graphics-output-connection.js";
import { createMeetingCameraConnection } from "../meeting/meeting-camera-connection.js";
import { createMeetingVirtualCameraConnection } from "../meeting/meeting-virtual-camera-connection.js";
import { meetingHelperManager } from "../meeting/meeting-helper-manager.js";
import { pgmHelperManager } from "../pgm/pgm-helper-manager.js";
import { createProgramSourceConnection } from "../pgm/program-source-connection.js";
import { ConnectionRegistry } from "./connection-registry.js";

/** Name of the bridge event that carries the connection list. */
export const CONNECTIONS_STATUS_EVENT = "connections_status";

function publishConnectionsStatus(status: ConnectionsStatusT, reason: string): void {
  let publish: ReturnType<typeof getBridgeContext>["publishBridgeEvent"];
  try {
    publish = getBridgeContext().publishBridgeEvent;
  } catch {
    // No bridge context yet (early start): nobody is listening either.
    return;
  }
  publish?.({ event: CONNECTIONS_STATUS_EVENT, data: { ...status, reason } });
}

/**
 * The connections this bridge owns (ADR-0014). Every connection kind is
 * registered here, once, at import time.
 */
export const connectionRegistry = new ConnectionRegistry({
  publish: publishConnectionsStatus,
});

connectionRegistry.register(createEngineConnection(engineAdapter));
connectionRegistry.register(createGraphicsOutputConnection(graphicsManager));
connectionRegistry.register(createProgramSourceConnection(pgmHelperManager));
connectionRegistry.register(
  createMeetingCameraConnection(meetingHelperManager.cameraConnection)
);
connectionRegistry.register(
  createMeetingVirtualCameraConnection(
    meetingHelperManager.virtualCameraConnection
  )
);
connectionRegistry.register(createCompanionConnection(companionService));
