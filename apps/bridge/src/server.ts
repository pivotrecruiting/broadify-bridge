import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import pino from "pino";
import { registerStatusRoute } from "./routes/status.js";
import { registerOutputsRoute } from "./routes/outputs.js";
import { registerDevicesRoute } from "./routes/devices.js";
import { registerConfigRoute } from "./routes/config.js";
import { registerEngineRoute } from "./routes/engine.js";
import { registerVideoRoute } from "./routes/video.js";
import { registerGraphicsBrowserInputRoute } from "./routes/graphics-browser-input.js";
import { registerMeetingCameraRoute } from "./routes/meeting-camera.js";
import { registerMeetingMediaRoute } from "./routes/meeting-media.js";
import { registerWebSocketRoute } from "./routes/websocket.js";
import { registerRelayRoute } from "./routes/relay.js";
import { registerLogsRoute } from "./routes/logs.js";
import { initializeModules } from "./modules/index.js";
import { RelayClient } from "./services/relay-client.js";
import { deviceCache } from "./services/device-cache.js";
import { engineAdapter } from "./services/engine-adapter.js";
import { connectionRegistry } from "./services/connections/bridge-connections.js";
import {
  resolveUserDataDir,
  setBridgeContext,
} from "./services/bridge-context.js";
import { initializeSessionLog } from "./services/session-log/session-log-service.js";
import {
  initializeRecordingUpload,
  shutdownRecordingUpload,
} from "./services/postpro/recording-upload-service.js";
import { graphicsManager } from "./services/graphics/graphics-manager.js";
import { graphicsUsageRecorder } from "./services/intelligence/usage-event-recorder.js";
import { ciSessionCoordinator } from "./services/intelligence/ci-session-coordinator.js";
import {
  meetingBackGraphicsManager,
  meetingFrontGraphicsManager,
} from "./services/meeting/meeting-graphics-manager.js";
import { meetingHelperManager } from "./services/meeting/meeting-helper-manager.js";
import { pgmHelperManager } from "./services/pgm/pgm-helper-manager.js";
import { companionService } from "./services/companion/companion-service.js";
import { quitRunningVcamHelperApp } from "./modules/vcam/vcam-helper.js";
import {
  initCommandRouter,
  stopCommandRouter,
} from "./services/command-router.js";
import {
  createBridgeLogStream,
  ensureBridgeLogFile,
} from "./services/log-file.js";
import { endOrphanedHelpers } from "./services/helpers/orphaned-helpers.js";
import { requestShutdown, setShutdownHandler } from "./services/shared/shutdown-request.js";
import { resolveDecklinkHelperPath } from "./modules/decklink/decklink-helper.js";
import { resolveAtemUsbHelperPath } from "./services/engine/adapters/atem-usb-adapter.js";
import { bindConsoleToLogger } from "./services/console-to-pino.js";
import { logRuntimeDiagnostics } from "./services/runtime-diagnostics.js";
import type { BridgeConfigT } from "./config.js";
import {
  registerServerPlugins,
  registerServerRoutes,
} from "./server-registration.js";
import { normalizeLevel, clampMaxLevel } from "./services/log-level-utils.js";

const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Create and configure Fastify server instance.
 *
 * @param config Bridge startup config.
 * @returns Fastify server instance.
 */
export async function createServer(config: BridgeConfigT) {
  const userDataDir = resolveUserDataDir(config);
  const logPath = await ensureBridgeLogFile(userDataDir);

  const requestedLevel = normalizeLevel(
    process.env.BRIDGE_LOG_LEVEL,
    "info"
  );
  const enforceImportantLogs = process.env.NODE_ENV === "production";
  const baseLevel = enforceImportantLogs
    ? clampMaxLevel(requestedLevel, "info")
    : requestedLevel;
  const consoleLevel = normalizeLevel(
    process.env.BRIDGE_LOG_STDOUT_LEVEL,
    baseLevel
  );
  const fileLevelRaw = normalizeLevel(
    process.env.BRIDGE_LOG_FILE_LEVEL,
    baseLevel
  );
  const fileLevel = enforceImportantLogs
    ? clampMaxLevel(fileLevelRaw, "info")
    : fileLevelRaw;
  const logger = pino(
    { level: baseLevel },
    pino.multistream([
      { level: consoleLevel, stream: process.stdout },
      { level: fileLevel, stream: createBridgeLogStream(logPath) },
    ])
  );
  bindConsoleToLogger(logger);

  const server = Fastify({
    logger,
    disableRequestLogging: true,
    bodyLimit: MAX_HTTP_BODY_BYTES,
    connectionTimeout: REQUEST_TIMEOUT_MS,
  });

  server.server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.server.headersTimeout = REQUEST_TIMEOUT_MS + 2000;

  const baseContext = {
    userDataDir,
    logPath,
    logger: {
      debug: (msg: string) => server.log.debug(msg),
      info: (msg: string) => server.log.info(msg),
      warn: (msg: string) => server.log.warn(msg),
      error: (msg: string) => server.log.error(msg),
    },
    serverHost: config.host,
    serverPort: config.port,
    serverMode: config.mode,
    bridgeId: config.bridgeId,
    postproApiUrl: config.postproApiUrl,
    platformApiUrl: config.platformApiUrl,
    platformApiUrlGuarded: config.platformApiUrlGuarded,
    bridgeName: config.bridgeName,
    pairingCode: config.pairingCode,
    pairingExpiresAt: config.pairingExpiresAt,
  };
  setBridgeContext(baseContext);
  // Off unless a post-production URL is configured (ADR-0008); then: retention + upload of leftovers.
  initializeSessionLog();
  logRuntimeDiagnostics(baseContext.logger);

  // Before anything opens a device: a helper of a crashed bridge still holds it.
  const endedHelpers = await endOrphanedHelpers([
    resolveDecklinkHelperPath(),
    resolveAtemUsbHelperPath(),
  ]);
  if (endedHelpers.length > 0) {
    server.log.warn(
      `[Server] Ended ${endedHelpers.length} helper(s) left behind by an earlier run`,
    );
  }

  // Device modules FIRST: graphicsManager.initialize() loads the persisted
  // graphics output, and the deferred apply (graphicsManager.applyPersistedOutput(),
  // triggered by mode_activate) resolves its target port through the device
  // cache. With an empty module registry that lookup returns no devices, so a
  // display output was misread as DeckLink and the restore died on a helper
  // that does not exist on Windows.
  initializeModules();
  server.log.info("[Server] Device modules initialized");

  // Usage recorder before graphicsManager.initialize(): a restored output
  // config can render layers as soon as it is applied, and their on-air
  // intervals belong in the log from the first frame on.
  await graphicsUsageRecorder.initialize();

  await graphicsManager.initialize();

  // Register CORS + WebSocket plugins.
  await registerServerPlugins(server, {
    corsPlugin: cors,
    websocketPlugin: websocket,
  });
  server.log.info("[Server] CORS plugin registered");
  server.log.info("[Server] WebSocket plugin registered");

  // Device watchers (hotplug); the modules themselves are registered above.
  deviceCache.initializeWatchers();
  server.log.info("[Server] Device watchers initialized");

  // Initialize relay client only if explicitly enabled.
  // relayUrl defaults to wss://broadify-relay.fly.dev if not provided.
  let relayClient: RelayClient | undefined = undefined;
  if (config.relayEnabled && config.bridgeId) {
    const relayUrl = config.relayUrl || "wss://broadify-relay.fly.dev";
      relayClient = new RelayClient(
        config.bridgeId,
        relayUrl,
        {
          debug: (msg: string) => server.log.debug(`[Relay] ${msg}`),
          info: (msg: string) => server.log.info(`[Relay] ${msg}`),
          error: (msg: string) => server.log.error(`[Relay] ${msg}`),
          warn: (msg: string) => server.log.warn(`[Relay] ${msg}`),
        },
      config.bridgeName
    );
    server.log.info(
      `[Server] Relay client initialized (relayUrl: ${relayUrl})`
    );
  } else {
    server.log.info(
      "[Server] Relay client not initialized (bridgeId not configured)"
    );
  }

  setBridgeContext({
    ...baseContext,
    publishBridgeEvent: relayClient
      ? (payload) => relayClient?.sendBridgeEvent(payload)
      : undefined,
    isRelayConnected: relayClient ? () => relayClient?.isConnected() === true : undefined,
  });

  // Recording upload (ADR-0011): after the relay publisher is in the context
  // so its status events reach the web app. Settles recordings left over from
  // the last run and arms the queue; sends nothing until the web app pushed
  // the opt-in. No-op without a platform address or bridge id.
  await initializeRecordingUpload();

  // CI upload queue: load persisted tasks, then wire the relay transport so
  // finished calls drain their usage uploads (idempotent broker sequence).
  await ciSessionCoordinator.initialize();
  if (relayClient) {
    const transportClient = relayClient;
    ciSessionCoordinator.attachTransport({
      isConnected: () => transportClient.isConnected(),
      sendCiRequest: (request, timeoutMs) =>
        transportClient.sendCiRequest(request, timeoutMs),
    });
  }

  // Register routes.
  await registerServerRoutes(server, {
    config,
    relayClient,
    routes: {
      registerStatusRoute,
      registerDevicesRoute,
      registerOutputsRoute,
      registerConfigRoute,
      registerEngineRoute,
      registerVideoRoute,
      registerGraphicsBrowserInputRoute,
      registerMeetingCameraRoute,
      registerMeetingMediaRoute,
      registerWebSocketRoute,
      registerRelayRoute,
      registerLogsRoute,
    },
  });
  server.log.info("[Server] All routes registered");

  // Wire the command router into process-wide services (Stream Deck key
  // executor + USB hot-plug watch). Kept out of module import side effects so a
  // bare import does not start a background USB scan loop.
  initCommandRouter();
  server.log.info("[Server] Command router initialized");

  // Engine startup reconnect is owned by EngineAdapterService so manual
  // connects, persisted startup connects (triggered by mode_activate) and
  // shutdown cancellation share one supervisor.

  // Store relay client in server instance for later use
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).relayClient = relayClient;

  return server;
}

/**
 * Start the server and handle graceful shutdown
 */
export async function startServer(
  server: Awaited<ReturnType<typeof createServer>>,
  config: BridgeConfigT
): Promise<void> {
  try {
    await server.listen({ host: config.host, port: config.port });
    // Live program: restore a persisted source (helper starts lazily, gate permitting).
    void pgmHelperManager.restoreOnBoot();
    // The bridge owns its connections (ADR-0014): the engine the operator
    // left connected is restored here, without a web app. The restore is
    // quiet: its attempts change the connection state and publish no error.
    // An engine the operator disconnected is not restored.
    engineAdapter.startPersistedAutoConnect();
    // The same for the Studio graphics output. With its device connected it
    // is applied now; without it nothing is attempted and nothing published
    // until the device appears, so a bridge whose operator is in a meeting
    // stays quiet.
    void graphicsManager.restoreOutputOnStart().catch((error: unknown) => {
      server.log.warn(
        `[Server] Restoring the graphics output failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
    // The meeting camera: a session that had a camera on air when the bridge
    // last ended comes back, also without a web app (decision 2026-12-12). A
    // session the operator stopped left nothing to restore.
    void meetingHelperManager.restoreOnBoot().catch((error: unknown) => {
      server.log.warn(
        `[Server] Restoring the meeting session failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
    // Bitfocus Companion: a Satellite session the operator left connected
    // comes back by itself, without a web app.
    void companionService.restoreOnBoot().catch((error: unknown) => {
      server.log.warn(
        `[Server] Restoring the Companion connection failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    });
    // Bring what the connections keep on disk into memory once, so the
    // connection list in `get_status` shows the target of a connection that
    // is off from the first poll on.
    void connectionRegistry.loadStatus();
    server.log.info(
      `Bridge server listening on http://${config.host}:${config.port}`
    );

    // Start relay client after server is listening
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const relayClient = (server as any).relayClient as RelayClient | undefined;
    if (relayClient) {
      server.log.info("[Server] Starting relay client connection...");
      await relayClient.connect();
    }

  } catch (err: unknown) {
    // Check for port already in use
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const error = err as any;
    if (error?.code === "EADDRINUSE") {
      server.log.error(
        `Port ${config.port} is already in use. Please choose a different port.`
      );
      process.exit(1);
    }

    // If the configured address is unavailable, fall back to loopback only.
    // Never widen to 0.0.0.0 on our own: binding all interfaces because a
    // NIC was briefly missing silently exposes the API beyond what the user
    // chose (fail-closed, not fail-open).
    if (
      error?.code === "EADDRNOTAVAIL" &&
      config.host !== "0.0.0.0" &&
      config.host !== "127.0.0.1"
    ) {
      server.log.warn(
        `Address ${config.host} not available, falling back to 127.0.0.1 (loopback only)`
      );
      try {
        await server.listen({ host: "127.0.0.1", port: config.port });
        server.log.info(
          `Bridge server listening on http://127.0.0.1:${config.port} (fallback)`
        );
      } catch (fallbackErr: unknown) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const fallbackError = fallbackErr as any;
        if (fallbackError?.code === "EADDRINUSE") {
          server.log.error(
            `Port ${config.port} is already in use. Please choose a different port.`
          );
        } else {
          server.log.error("Fallback to 127.0.0.1 also failed:", fallbackError);
        }
        process.exit(1);
      }
    } else {
      server.log.error(err);
      process.exit(1);
    }
  }

  // Graceful shutdown. Every step is time-boxed and the process exit is
  // guaranteed by a hard safety timer: a hanging step (open WebSockets, a
  // stuck helper) must never keep the bridge alive after the app quit it —
  // that orphans the whole child-process tree.
  const withTimeout = (step: string, work: Promise<unknown>, timeoutMs: number) =>
    Promise.race([
      work,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          server.log.warn(`[Shutdown] ${step} timed out after ${timeoutMs}ms; continuing`);
          resolve();
        }, timeoutMs),
      ),
    ]);

  const shutdown = async (reason: string) => {
    // FIRST: the process-group SIGTERM may kill the meeting helper before the
    // meeting stop step below runs; without this its exit would be classified
    // as a crash and a restart would be armed mid-shutdown.
    engineAdapter.beginShutdown();
    meetingHelperManager.beginShutdown();
    pgmHelperManager.beginShutdown();
    // Closes the Satellite session; what is desired stays for the next start.
    companionService.shutdown();
    server.log.info(`Shutting down gracefully (${reason})...`);
    // Budget must cover MP4 finalization on quit-while-recording: the meeting
    // stop step below waits up to ~20s for recording.stop + control.shutdown.
    const failSafe = setTimeout(() => {
      server.log.warn("[Shutdown] Fail-safe exit");
      process.exit(0);
    }, 30000);
    failSafe.unref();
    try {
      // Stop the Stream Deck USB hot-plug watch.
      stopCommandRouter();
      // Ends the DeckLink watch helper. Nobody else does when the desktop app
      // is gone: only the app signals the whole process group.
      deviceCache.clear();

      await withTimeout("engine disconnect", engineAdapter.disconnect("shutdown"), 7000);

      // Disconnect relay client
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const relayClient = (server as any).relayClient as
        | RelayClient
        | undefined;
      if (relayClient) {
        server.log.info("[Server] Disconnecting relay client...");
        await withTimeout("relay disconnect", relayClient.disconnect(), 2000);
      }

      server.log.info("[Graphics] Shutting down renderer...");
      try {
        await withTimeout("graphics shutdown", graphicsManager.shutdown(), 3000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(
          `[Graphics] Shutdown encountered an error: ${message}`
        );
      }

      server.log.info("[Meeting] Shutting down meeting engine...");
      try {
        // Long budget on purpose: stop() finalizes an in-flight recording
        // (recording.stop can take ~15s on long files) before killing the
        // helper. Without a recording this completes in well under a second.
        await withTimeout("meeting shutdown", meetingHelperManager.stop(), 22000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(
          `[Meeting] Shutdown encountered an error: ${message}`
        );
      }

      // The renderers of the meeting planes, once nothing reads them any more.
      // Left alone they end themselves up to 2 s after the bridge, and the
      // graphics on air never get their closing entry.
      const meetingGraphics = await Promise.allSettled(
        [meetingBackGraphicsManager, meetingFrontGraphicsManager].map((manager) =>
          withTimeout("meeting graphics shutdown", manager.shutdown(), 3000),
        ),
      );
      for (const result of meetingGraphics) {
        if (result.status === "rejected") {
          const cause: unknown = result.reason;
          const message = cause instanceof Error ? cause.message : String(cause);
          server.log.warn(`[Graphics] Meeting plane shutdown encountered an error: ${message}`);
        }
      }

      server.log.info("[PGM] Shutting down live program helper...");
      try {
        await withTimeout("pgm shutdown", pgmHelperManager.stop(), 5000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(`[PGM] Shutdown encountered an error: ${message}`);
      }

      // The standalone virtual-camera app must not outlive the bridge.
      try {
        quitRunningVcamHelperApp();
      } catch {
        // Best effort; the app may not be running.
      }

      // After graphics + meeting shutdown so their final hidden/call-ended
      // events are part of the flush.
      try {
        await withTimeout(
          "usage recorder flush",
          graphicsUsageRecorder.shutdown(),
          2000,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(
          `[Intelligence] Usage recorder flush failed: ${message}`
        );
      }

      try {
        await withTimeout(
          "ci coordinator shutdown",
          ciSessionCoordinator.shutdown(),
          2000,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(
          `[Intelligence] CI coordinator shutdown failed: ${message}`
        );
      }

      // After the meeting shutdown: its final status enqueues a recording
      // that was finalized on quit. The upload itself resumes at the next start.
      try {
        await withTimeout("recording upload shutdown", shutdownRecordingUpload(), 2000);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        server.log.warn(`[RecordingUpload] Shutdown failed: ${message}`);
      }

      await withTimeout("server close", server.close(), 2000);
      server.log.info("Server closed");
      // Disarm the fail-safe before exiting: in production this is moot, but
      // under jest process.exit is mocked and returns - the armed timer then
      // fires minutes later inside an unrelated test and kills the whole run
      // with a silent exit(0).
      clearTimeout(failSafe);
      process.exit(0);
    } catch (err) {
      server.log.error(err);
      clearTimeout(failSafe);
      process.exit(1);
    }
  };

  setShutdownHandler(shutdown);
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));
  process.on("SIGINT", () => requestShutdown("SIGINT"));
}
