import { z } from "zod";
import { EngineConnectPayloadSchemaStrict } from "./engine/engine-connect-schema.js";

/**
 * Zod schemas for relay command payloads (non-graphics commands).
 */
export const EmptyPayloadSchema = z.object({}).strict();

export const PairingCodeSchema = z
  .object({
    pairingCode: z.string().trim().min(4).max(32),
  })
  .strict();

export const ListOutputsSchema = z
  .object({
    refresh: z.boolean().optional(),
  })
  .strict();

// Shared with the HTTP route contract; strict so relay payloads with
// unknown keys keep being rejected. USB transport (ATEM-only) needs no
// ip/port — see engine-connect-schema.ts for the rules.
export const EngineConnectSchema = EngineConnectPayloadSchemaStrict;

// Mode-driven Studio restoration: the web app announces the mode it is in,
// the bridge restores Studio connections only for studio/conference. Strict so
// a future flag has to be added here on purpose. `conference` stays accepted
// for older web apps although the Conference product itself was removed.
export const ModeActivateSchema = z
  .object({
    mode: z.enum(["studio", "meeting", "conference"]),
  })
  .strict();

// Turn a connection of the bridge's connection list on or off by its id
// (ADR-0014). Strict: the target is not part of this command.
export const ConnectionSetDesiredSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    desired: z.boolean(),
  })
  .strict();

export const MacroIdSchema = z
  .object({
    macroId: z.number().int(),
  })
  .strict();

export const VmixActionSchema = z
  .discriminatedUnion("actionType", [
    z.object({
      actionType: z.literal("script_start"),
      scriptName: z.string().trim().min(1).max(256),
    }).strict(),
    z.object({
      actionType: z.literal("script_stop"),
      scriptName: z.string().trim().min(1).max(256),
    }).strict(),
  ]);

export const CanonXCDeviceSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(128),
    host: z.string().trim().min(1).max(255),
    port: z.number().int().min(1).max(65535).optional(),
    protocol: z.enum(["http", "https"]).optional(),
    type: z.enum(["camera", "rc-ip1000"]).optional(),
    username: z.string().trim().max(128).nullable().optional(),
    password: z.string().max(256).nullable().optional(),
    cameraNo: z.number().int().min(1).max(999).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const CanonXCDeviceIdSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128),
  })
  .strict();

export const CanonXCPresetRecallSchema = z
  .object({
    deviceId: z.string().trim().min(1).max(128),
    preset: z.number().int().min(1).max(100),
    options: z
      .object({
        ptztime: z.number().int().min(2000).max(99000).optional(),
        ptzspeed: z.number().int().min(1).max(100).optional(),
        useSavedSpeed: z.boolean().optional(),
        freeze: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const StreamDeckActionClaimSchema = z
  .object({
    action_id: z.string().trim().min(1).max(64),
  })
  .strict();

export const StreamDeckActionResultSchema = z
  .object({
    action_id: z.string().trim().min(1).max(64),
    ok: z.boolean(),
    error: z.string().max(300).optional(),
  })
  .strict();

/**
 * Parse a relay payload with a schema and normalize errors.
 */
export const parseRelayPayload = <S extends z.ZodTypeAny>(
  schema: S,
  payload: unknown,
  errorMessage: string
): z.output<S> => {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    throw new Error(errorMessage);
  }
  // Typed via z.output so schemas with .default() fields (input optional,
  // output required) infer their parsed shape correctly.
  return parsed.data as z.output<S>;
};
