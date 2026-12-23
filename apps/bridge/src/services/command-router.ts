import type { ConnectionsCapabilitiesT } from "@broadify/protocol";
import { engineAdapter } from "./engine-adapter.js";
import { connectionRegistry } from "./connections/bridge-connections.js";
import { deviceCache } from "./device-cache.js";
import { runtimeConfig } from "./runtime-config.js";
import { graphicsManager } from "./graphics/graphics-manager.js";
import {
  ConnectionSetDesiredSchema,
  EmptyPayloadSchema,
  CanonXCDeviceIdSchema,
  CanonXCDeviceSchema,
  CanonXCPresetRecallSchema,
  EngineConnectSchema,
  ListOutputsSchema,
  MacroIdSchema,
  ModeActivateSchema,
  PairingCodeSchema,
  StreamDeckActionClaimSchema,
  StreamDeckActionResultSchema,
  VmixActionSchema,
  parseRelayPayload,
} from "./relay-command-schemas.js";
import { normalizeEngineConnectPayload } from "./engine/engine-connect-schema.js";
import { getBridgeContext } from "./bridge-context.js";
import { getErrorCode } from "./shared/error-code.js";
import {
  handleMeetingCommand,
  isMeetingCommand,
} from "./meeting/meeting-command-handler.js";
import { isMeetingLayerId } from "./graphics/meeting-layer-id.js";
import {
  forgetMeetingGraphicsPlane,
  meetingBackGraphicsManager,
  meetingFrontGraphicsManager,
  rememberMeetingGraphicsPlane,
  resolveMeetingGraphicsManager,
  resolveMeetingGraphicsPlane,
} from "./meeting/meeting-graphics-manager.js";
import {
  GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE,
  describeMeetingGraphicsFormatMismatch,
  findMeetingGraphicsFormatMismatch,
} from "./meeting/meeting-graphics-format-guard.js";
import { getRelayBridgeEnrollmentPublicKey } from "./relay-bridge-identity.js";
import { getRuntimeAppVersion } from "./runtime-app-version.js";
import { buildBridgeOutputsView } from "./outputs-view.js";
import { type RelayCommand } from "./relay-command-allowlist.js";
import { canonXCService } from "./canon-xc/canon-xc-service.js";
import { canonResponseToCommandResult } from "./canon-xc/canon-xc-command-result.js";
import { getLiveProgramCapabilities, handlePgmCommand, isPgmCommand } from "./pgm/pgm-command-handler.js";
import {
  getCompanionCapabilities,
  handleCompanionCommand,
  isCompanionCommand,
} from "./companion/companion-command-handler.js";
import { getMeetingCapabilities } from "./meeting/meeting-capabilities.js";
import { isRecordingUploadAvailable } from "./postpro/recording-upload-service.js";
import { meetingHelperManager } from "./meeting/meeting-helper-manager.js";
import { modeActivationService } from "./mode/mode-activation-service.js";
import { OUTPUT_DEVICE_MODULE_NAMES } from "./output-device-modules.js";
import { powerSocketService } from "./power/power-socket-service.js";
import {
  streamDeckManager,
  parseStreamDeckConfig,
} from "./streamdeck/stream-deck-manager.js";
import {
  startStreamDeckHardwareWatch,
  type StreamDeckHardwareWatch,
} from "./streamdeck/hid-stream-deck.js";

/**
 * Relay command payload.
 */
export interface RelayCommandPayload {
  command: RelayCommand;
  payload?: Record<string, unknown>;
}

/**
 * Relay command result.
 */
export interface RelayCommandResult {
  success: boolean;
  data?: unknown;
  error?: string;
  errorCode?: string;
}

/**
 * Command Router Service.
 *
 * Central command processing logic used by both HTTP routes and Relay Client.
 * Uses direct function calls to services (no HTTP calls to self).
 */

/**
 * `get_status.capabilities.connections`. The engine, the graphics output and
 * the program source are restored at the bridge's own start and kept up from
 * then on; `mode_activate` is no longer needed for any of them.
 */
const CONNECTIONS_CAPABILITIES: ConnectionsCapabilitiesT = {
  state_model: 1,
  connects_on_start: [
    "engine",
    "graphics_output",
    "program_source",
    "meeting_camera",
    "virtual_camera",
    "companion",
  ],
};
export class CommandRouter {
  /**
   * Handle relay command.
   *
   * @param command Command name from relay or HTTP route.
   * @param payload Untrusted payload (validated by downstream services).
   * @returns Command execution result.
   */
  async handleCommand(
    command: RelayCommand,
    payload?: Record<string, unknown>,
  ): Promise<RelayCommandResult> {
    try {
      if (isMeetingCommand(command)) {
        return await handleMeetingCommand(command, payload);
      }
      if (isPgmCommand(command)) {
        return await handlePgmCommand(command, payload);
      }
      if (isCompanionCommand(command)) {
        return await handleCompanionCommand(command, payload);
      }

      switch (command) {
        case "get_status": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for get_status",
          );
          // The recording capability needs the helper's encoder probe: waited
          // for once per bridge run (bounded by its own timeout), cached
          // afterwards; a retry runs in the background and is reported as
          // pending. Awaited before any state is read, so the reply is not
          // older than this wait.
          await meetingHelperManager.probeRecordingEncoders();
          const engineState = engineAdapter.getState();
          const runtimeConfigData = runtimeConfig.getConfig();
          const context = getBridgeContext();
          const graphicsStatus = graphicsManager.getStatus();

          return {
            success: true,
            data: {
              running: true,
              version: getRuntimeAppVersion(),
              bridgeName: context.bridgeName || null,
              state: runtimeConfig.getState(),
              outputsConfigured: graphicsStatus.outputsConfigured,
              outputStatus: graphicsStatus.outputStatus,
              lastOutputError: graphicsStatus.lastOutputError,
              platform: process.platform,
              outputCapabilities: {
                decklink: process.platform === "darwin",
              },
              // The connection list (ADR-0014) rides on the status the web app
              // polls anyway: it is right there within one poll even when a
              // `connections_status` event did not arrive.
              // Same payload as the event, with its time: a reader can tell
              // which of a poll answer and an event is newer.
              connections_status: connectionRegistry.getStatus(),
              engine: {
                configured: !!runtimeConfigData?.engine,
                status: engineState.status,
                type: engineState.type,
                connected: engineState.status === "connected",
                macrosCount: engineState.macros.length,
              },
              capabilities: {
                canonXC: {
                  testConnection: true,
                  presetDiscovery: true,
                  presetRecall: true,
                },
                live_program: getLiveProgramCapabilities(),
                // Absent on older bridges; the web app then hides the
                // program-format switch (portrait meeting program, ADR-0007).
                meeting: getMeetingCapabilities({
                  recordingProbe: meetingHelperManager.getRecordingProbe(),
                  recordingProbeState:
                    meetingHelperManager.getRecordingProbeState(),
                  recordingUpload: isRecordingUploadAvailable(),
                }),
                // The web app sends mode_activate only when this is present;
                // older bridges restored Studio state at startup on their own.
                mode_activation: true,
                // The connection list and its state model (ADR-0014). Absent
                // on older bridges: the web app then reads the engine status.
                connections: CONNECTIONS_CAPABILITIES,
                // Bitfocus Companion (`companion_*`). Absent on older bridges,
                // which answer those commands as unknown.
                companion: getCompanionCapabilities(),
              },
            },
          };
        }

        case "bridge_pair_validate": {
          const context = getBridgeContext();
          const pairingCode = context.pairingCode;
          const pairingExpiresAt = context.pairingExpiresAt;

          if (!pairingCode) {
            return {
              success: false,
              error: "Pairing is not enabled on this bridge",
            };
          }

          const { pairingCode: providedCode } = parseRelayPayload(
            PairingCodeSchema,
            payload ?? {},
            "Invalid pairing code format",
          );

          if (pairingExpiresAt && Date.now() > pairingExpiresAt) {
            return {
              success: false,
              error: "Pairing code has expired",
            };
          }

          if (providedCode !== pairingCode) {
            return {
              success: false,
              error: "Invalid pairing code",
            };
          }

          const relayEnrollment = await getRelayBridgeEnrollmentPublicKey();

          return {
            success: true,
            data: {
              bridgeId: context.bridgeId || null,
              bridgeName: context.bridgeName || null,
              version: getRuntimeAppVersion(),
              relayEnrollment,
            },
          };
        }

        case "list_outputs": {
          const { refresh = false } = parseRelayPayload(
            ListOutputsSchema,
            payload ?? {},
            "Invalid payload for list_outputs",
          );
          if (refresh) {
            getBridgeContext().logger.debug?.(
              "[CommandRouter] list_outputs refresh requested",
            );
          }
          const devices = refresh
            ? await deviceCache.getDevices(true, OUTPUT_DEVICE_MODULE_NAMES)
            : deviceCache.getCachedDevices(OUTPUT_DEVICE_MODULE_NAMES);
          const outputs = buildBridgeOutputsView(devices);

          return {
            success: true,
            data: outputs,
          };
        }

        case "mode_activate": {
          const { mode } = parseRelayPayload(
            ModeActivateSchema,
            payload ?? {},
            "Invalid payload for mode_activate",
          );
          const result = await modeActivationService.activate(mode);

          return {
            success: true,
            data: result,
          };
        }

        case "connections_get": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for connections_get",
          );

          return {
            success: true,
            data: await connectionRegistry.loadStatus(),
          };
        }

        case "connection_set_desired": {
          const { id, desired } = parseRelayPayload(
            ConnectionSetDesiredSchema,
            payload ?? {},
            "Invalid payload for connection_set_desired",
          );
          const connection = await connectionRegistry.setDesired(id, desired);

          return {
            success: true,
            data: { connection },
          };
        }

        case "engine_connect": {
          const parsedPayload = parseRelayPayload(
            EngineConnectSchema,
            payload ?? {},
            "Invalid payload for engine_connect",
          );

          const connectConfig = normalizeEngineConnectPayload(parsedPayload);
          await engineAdapter.connect(connectConfig);

          return {
            success: true,
            data: {
              state: engineAdapter.getState(),
            },
          };
        }

        case "engine_disconnect": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for engine_disconnect",
          );
          await engineAdapter.disconnect();

          return {
            success: true,
            data: {
              state: engineAdapter.getState(),
            },
          };
        }

        case "engine_get_status": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for engine_get_status",
          );
          const state = engineAdapter.getState();
          const connectedSince = engineAdapter.getConnectedSince();
          const lastError = engineAdapter.getLastError();

          return {
            success: true,
            data: {
              state: {
                ...state,
                connectedSince: connectedSince || undefined,
                lastError: lastError || undefined,
              },
              stats: engineAdapter.getConnectionStats(),
            },
          };
        }

        case "engine_get_macros": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for engine_get_macros",
          );
          const macros = engineAdapter.getMacros();
          const status = engineAdapter.getStatus();

          if (status !== "connected") {
            return {
              success: false,
              error: `Engine not connected. Status: ${status}`,
              data: {
                macros: [],
              },
            };
          }

          return {
            success: true,
            data: {
              macros,
            },
          };
        }

        case "engine_run_macro": {
          const { macroId } = parseRelayPayload(
            MacroIdSchema,
            payload ?? {},
            "Macro ID is required and must be a number",
          );
          await engineAdapter.runMacro(macroId);

          return {
            success: true,
            data: {
              macroId,
              state: engineAdapter.getState(),
            },
          };
        }

        case "engine_stop_macro": {
          const { macroId } = parseRelayPayload(
            MacroIdSchema,
            payload ?? {},
            "Macro ID is required and must be a number",
          );
          await engineAdapter.stopMacro(macroId);

          return {
            success: true,
            data: {
              macroId,
              state: engineAdapter.getState(),
            },
          };
        }

        case "engine_vmix_run_action": {
          const action = parseRelayPayload(
            VmixActionSchema,
            payload ?? {},
            "Invalid payload for engine_vmix_run_action",
          );
          const result = await engineAdapter.runVmixAction(action);

          return {
            success: true,
            data: {
              ...result,
              state: engineAdapter.getState(),
            },
          };
        }

        case "engine_vmix_ensure_browser_input": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for engine_vmix_ensure_browser_input",
          );

          await graphicsManager.initialize();
          const graphicsStatus = graphicsManager.getStatus();
          const browserInputStatus = graphicsStatus.browserInput;

          if (graphicsStatus.outputConfig?.outputKey !== "browser_input") {
            return {
              success: false,
              error:
                "Graphics output mode browser_input is not configured on this bridge",
            };
          }

          const browserInputUrl = browserInputStatus?.browserInputUrl?.trim();
          const recommendedInputName =
            browserInputStatus?.recommendedInputName?.trim();

          if (!browserInputUrl || !recommendedInputName) {
            return {
              success: false,
              error:
                "Bridge browser-input metadata is incomplete. Save the browser_input output config first.",
            };
          }

          const result = await engineAdapter.ensureVmixBrowserInput({
            url: browserInputUrl,
            inputName: recommendedInputName,
          });

          return {
            success: true,
            data: result,
          };
        }

        case "graphics_configure_outputs": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_configure_outputs",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          await graphicsManager.configureOutputs(payload);
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_send": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_send",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          const isMeetingLayer = isMeetingLayerId(payload.layerId);
          if (isMeetingLayer) {
            // Format guard (ADR-0010, addendum 2026-11-26): a client with a
            // stale program format (second tab or device) lays the layer out
            // for the previous canvas. Asked for, it is refused before any
            // manager, plane mapping or usage count sees it. While a start is
            // in flight (the restart of a format switch, a crash recovery)
            // the layer is held to the format being started: drawn now, it
            // would stand on the new program laid out for the old one.
            const mismatch = findMeetingGraphicsFormatMismatch(
              payload,
              meetingHelperManager.getProgramFormat() ??
                meetingHelperManager.getPendingStart()?.format ??
                null,
              resolveMeetingGraphicsPlane(payload),
            );
            if (mismatch) {
              getBridgeContext().logger.warn(
                `[Graphics] Meeting layer refused: laid out for another program format ${JSON.stringify(
                  {
                    expected: mismatch.expected,
                    got: mismatch.got,
                    plane: mismatch.plane,
                    layerId: payload.layerId,
                    category: payload.category ?? null,
                  },
                )}`,
              );
              return {
                success: false,
                error: describeMeetingGraphicsFormatMismatch(mismatch),
                errorCode: GRAPHICS_PROGRAM_FORMAT_MISMATCH_CODE,
                data: mismatch,
              };
            }
          }
          const targetGraphicsManager = isMeetingLayer
            ? resolveMeetingGraphicsManager(payload)
            : graphicsManager;
          await targetGraphicsManager.sendLayer(payload);
          if (isMeetingLayer) {
            rememberMeetingGraphicsPlane(payload);
          }
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_test_pattern": {
          await graphicsManager.sendTestPattern();
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_update_values": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_update_values",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          const targetGraphicsManager = isMeetingLayerId(payload.layerId)
            ? resolveMeetingGraphicsManager(payload)
            : graphicsManager;
          await targetGraphicsManager.updateValues(payload);
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_update_layout": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_update_layout",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          const targetGraphicsManager = isMeetingLayerId(payload.layerId)
            ? resolveMeetingGraphicsManager(payload)
            : graphicsManager;
          await targetGraphicsManager.updateLayout(payload);
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_remove": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_remove",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          const isMeetingLayer = isMeetingLayerId(payload.layerId);
          const targetGraphicsManager = isMeetingLayer
            ? resolveMeetingGraphicsManager(payload)
            : graphicsManager;
          await targetGraphicsManager.removeLayer(payload);
          if (isMeetingLayer) {
            forgetMeetingGraphicsPlane(payload);
          }
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_remove_preset": {
          if (!payload) {
            return {
              success: false,
              error: "Missing payload for graphics_remove_preset",
            };
          }

          // Graphics payloads are validated inside GraphicsManager via Zod schemas.
          await graphicsManager.removePreset(payload);
          return {
            success: true,
            data: {},
          };
        }

        case "graphics_list": {
          await graphicsManager.initialize();
          return {
            success: true,
            data: graphicsManager.getStatus(),
          };
        }

        case "graphics_list_meeting": {
          // Read-only status of the two meeting graphics planes (back/front),
          // each getStatus() carries its own `source`. Deliberately does NOT
          // initialize the managers: it must be safe to call when no meeting is
          // running (returns empty planes), and it feeds the reconnect resync so
          // preset badges stay authoritative after a relay reconnect (the studio
          // graphics_list only covers the studio plane).
          return {
            success: true,
            data: {
              planes: [
                meetingBackGraphicsManager.getStatus(),
                meetingFrontGraphicsManager.getStatus(),
              ],
            },
          };
        }

        case "canon_xc_list_devices": {
          parseRelayPayload(
            EmptyPayloadSchema,
            payload ?? {},
            "Invalid payload for canon_xc_list_devices",
          );
          return {
            success: true,
            data: await canonXCService.listDevices(),
          };
        }

        case "canon_xc_save_device": {
          const input = parseRelayPayload(
            CanonXCDeviceSchema,
            payload ?? {},
            "Invalid payload for canon_xc_save_device",
          );
          return {
            success: true,
            data: {
              device: await canonXCService.saveDevice(input),
            },
          };
        }

        case "canon_xc_test_connection": {
          const input = parseRelayPayload(
            CanonXCDeviceSchema,
            payload ?? {},
            "Invalid payload for canon_xc_test_connection",
          );
          return canonResponseToCommandResult(
            await canonXCService.testConnection(input),
          );
        }

        case "canon_xc_delete_device": {
          const { deviceId } = parseRelayPayload(
            CanonXCDeviceIdSchema,
            payload ?? {},
            "Invalid payload for canon_xc_delete_device",
          );
          return {
            success: true,
            data: await canonXCService.deleteDevice(deviceId),
          };
        }

        case "canon_xc_test_device": {
          const { deviceId } = parseRelayPayload(
            CanonXCDeviceIdSchema,
            payload ?? {},
            "Invalid payload for canon_xc_test_device",
          );
          return canonResponseToCommandResult(
            await canonXCService.testDevice(deviceId),
          );
        }

        case "canon_xc_list_presets": {
          const { deviceId } = parseRelayPayload(
            CanonXCDeviceIdSchema,
            payload ?? {},
            "Invalid payload for canon_xc_list_presets",
          );
          return canonResponseToCommandResult(
            await canonXCService.listPresets(deviceId),
          );
        }

        case "canon_xc_recall_preset": {
          const input = parseRelayPayload(
            CanonXCPresetRecallSchema,
            payload ?? {},
            "Invalid payload for canon_xc_recall_preset",
          );
          return canonResponseToCommandResult(
            await canonXCService.recallPreset(
              input.deviceId,
              input.preset,
              input.options,
            ),
          );
        }

        case "streamdeck_status": {
          await streamDeckManager.ensureStarted();
          return { success: true, data: streamDeckManager.status() };
        }

        case "streamdeck_configure": {
          await streamDeckManager.ensureStarted();
          await streamDeckManager.configure(parseStreamDeckConfig(payload ?? {}));
          return { success: true, data: streamDeckManager.status() };
        }

        case "streamdeck_set_page": {
          await streamDeckManager.ensureStarted();
          const page = typeof payload?.page === "number" ? payload.page : 0;
          await streamDeckManager.setPage(page);
          return { success: true, data: streamDeckManager.status() };
        }

        case "streamdeck_press": {
          await streamDeckManager.ensureStarted();
          const keyIndex =
            typeof payload?.key_index === "number" ? payload.key_index : -1;
          if (keyIndex >= 0) {
            streamDeckManager.press(keyIndex);
          }
          return { success: true, data: streamDeckManager.status() };
        }

        case "streamdeck_action_claim": {
          const { action_id: actionId } = parseRelayPayload(
            StreamDeckActionClaimSchema,
            payload ?? {},
            "Invalid payload for streamdeck_action_claim",
          );
          // A denied claim is a normal outcome (another device was first),
          // not an error - it must never trigger error toasts or retries.
          return {
            success: true,
            data: { granted: streamDeckManager.claimWebappAction(actionId) },
          };
        }

        case "streamdeck_action_result": {
          const input = parseRelayPayload(
            StreamDeckActionResultSchema,
            payload ?? {},
            "Invalid payload for streamdeck_action_result",
          );
          return {
            success: true,
            data: streamDeckManager.resolveWebappAction(
              input.action_id,
              input.ok,
              input.error,
            ),
          };
        }

        case "power_socket_list": {
          return {
            success: true,
            data: { sockets: await powerSocketService.list() },
          };
        }

        case "power_socket_save": {
          const socket = await powerSocketService.save({
            id: typeof payload?.id === "string" ? payload.id : undefined,
            name: typeof payload?.name === "string" ? payload.name : undefined,
            preset:
              typeof payload?.preset === "string"
                ? (payload.preset as never)
                : undefined,
            host: typeof payload?.host === "string" ? payload.host : undefined,
            onUrl: typeof payload?.on_url === "string" ? payload.on_url : undefined,
            offUrl:
              typeof payload?.off_url === "string" ? payload.off_url : undefined,
            method:
              payload?.method === "POST" || payload?.method === "GET"
                ? payload.method
                : undefined,
            autostart:
              typeof payload?.autostart === "boolean"
                ? payload.autostart
                : undefined,
          });
          return { success: true, data: { socket } };
        }

        case "power_socket_delete": {
          const id = typeof payload?.id === "string" ? payload.id : "";
          if (!id) {
            return { success: false, error: "A socket id is required." };
          }
          return { success: true, data: await powerSocketService.remove(id) };
        }

        case "power_socket_set": {
          const id = typeof payload?.id === "string" ? payload.id : "";
          if (!id) {
            return { success: false, error: "A socket id is required." };
          }
          const on = payload?.on !== false;
          return {
            success: true,
            data: await powerSocketService.setState(id, on),
          };
        }

        case "power_socket_test": {
          const id = typeof payload?.id === "string" ? payload.id : "";
          if (!id) {
            return { success: false, error: "A socket id is required." };
          }
          return { success: true, data: await powerSocketService.test(id) };
        }


        default:
          return {
            success: false,
            error: `Unknown command: ${command}`,
          };
      }
    } catch (error: unknown) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      const errorCode = getErrorCode(error);
      // Without this log line a handler crash is invisible on the bridge: the
      // caller gets a generic failure message while the server log shows
      // nothing - support cannot reconstruct the incident.
      try {
        const stack = error instanceof Error && error.stack ? `\n${error.stack}` : "";
        getBridgeContext().logger.error(
          `[CommandRouter] Unhandled error in '${command}': ${errorMessage}${stack}`,
        );
      } catch {
        // Context not initialized (standalone tests).
      }
      return {
        success: false,
        error: errorMessage,
        errorCode,
      };
    }
  }
}

// Singleton instance
export const commandRouter = new CommandRouter();

let streamDeckWatch: StreamDeckHardwareWatch | null = null;

/**
 * Wires the command router into process-wide services that must not start on
 * mere module import:
 *  - the Stream Deck key executor, so a key-down runs its bound relay command
 *    through the same path a webapp button uses (commandRouter.handleCommand);
 *  - the USB hot-plug watch that attaches a physical Stream Deck when present
 *    and hot-swaps on plug/unplug (falling back to the virtual device). Any
 *    model works — geometry is read from the device.
 *
 * Idempotent; called once from the server bootstrap after the bridge context
 * (and thus the logger) is set.
 */
export function initCommandRouter(): void {
  if (streamDeckWatch) {
    return;
  }
  streamDeckManager.setExecutor((command, payload) =>
    commandRouter.handleCommand(command as RelayCommand, payload),
  );
  streamDeckWatch = startStreamDeckHardwareWatch(streamDeckManager, (message) => {
    getBridgeContext().logger.info(`[streamdeck] ${message}`);
  });
}

/** Stops the Stream Deck hot-plug watch (bridge shutdown). */
export function stopCommandRouter(): void {
  streamDeckWatch?.stop();
  streamDeckWatch = null;
}
