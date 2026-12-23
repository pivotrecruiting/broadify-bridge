import type { CompanionCapabilitiesT } from "@broadify/protocol";
import type { z } from "zod";

import type { RelayCommandResult } from "../command-router.js";
import { CompanionError, isCompanionError } from "./companion-errors.js";
import { companionService, type CompanionService } from "./companion-service.js";
import {
  COMPANION_COMMAND_PREFIX,
  CompanionConfigureSchema,
  CompanionEmptyPayloadSchema,
  CompanionListButtonsSchema,
  CompanionLocationSchema,
} from "./companion-schemas.js";

/** `companion_*` is the Bitfocus Companion namespace. */
export function isCompanionCommand(command: string): boolean {
  return command.startsWith(COMPANION_COMMAND_PREFIX);
}

/** Advertised in `get_status.capabilities.companion`. */
export function getCompanionCapabilities(): CompanionCapabilitiesT {
  return { version: 1 };
}

export type CompanionCommandDepsT = {
  service: () => Pick<CompanionService, "configure" | "disconnect" | "getStatus" | "listButtons" | "press">;
};

const defaultDeps: CompanionCommandDepsT = { service: () => companionService };

function parsePayload<S extends z.ZodTypeAny>(schema: S, payload: unknown, command: string): z.infer<S> {
  const parsed = schema.safeParse(payload ?? {});
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
      .join("; ");
    throw new CompanionError("companion_invalid_payload", `Invalid payload for ${command}: ${detail}`);
  }
  return parsed.data;
}

/**
 * Runs a `companion_*` command. A Companion failure answers with its stable
 * code; anything else is left to the router, which maps it like every other
 * command.
 */
export async function handleCompanionCommand(
  command: string,
  payload: unknown,
  deps: CompanionCommandDepsT = defaultDeps
): Promise<RelayCommandResult> {
  try {
    switch (command) {
      case "companion_configure": {
        const config = parsePayload(CompanionConfigureSchema, payload, command);
        return { success: true, data: await deps.service().configure(config) };
      }
      case "companion_disconnect": {
        parsePayload(CompanionEmptyPayloadSchema, payload, command);
        return { success: true, data: await deps.service().disconnect() };
      }
      case "companion_get_status": {
        parsePayload(CompanionEmptyPayloadSchema, payload, command);
        return { success: true, data: await deps.service().getStatus() };
      }
      case "companion_list_buttons": {
        const options = parsePayload(CompanionListButtonsSchema, payload, command);
        return { success: true, data: await deps.service().listButtons(options) };
      }
      case "companion_press": {
        const location = parsePayload(CompanionLocationSchema, payload, command);
        await deps.service().press(location);
        return { success: true, data: { pressed: true } };
      }
      default:
        return { success: false, error: `Unknown command: ${command}` };
    }
  } catch (error: unknown) {
    if (isCompanionError(error)) {
      return { success: false, error: error.message, errorCode: error.code };
    }
    throw error;
  }
}
