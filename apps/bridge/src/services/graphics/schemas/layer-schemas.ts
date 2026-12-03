import { z } from "zod";

const MAX_DURATION_MS = 60 * 60 * 1000;

/**
 * Layout parameters for a layer.
 */
export const GraphicsLayoutSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    scale: z.number().finite().positive(),
    scaleX: z.number().finite().positive().optional(),
    scaleY: z.number().finite().positive().optional(),
    rotationX: z.number().finite().optional(),
    rotationY: z.number().finite().optional(),
    rotationZ: z.number().finite().optional(),
  })
  .strict();

/**
 * Box of a layer before the layout transform: the size of the layer host and
 * of its `#graphic-root` container, in plane pixels at render scale 1. The
 * layout positions that box on the plane. A layer without a canvas keeps the
 * 1920x1080 design baseline.
 */
export const GraphicsLayerCanvasSchema = z
  .object({
    width: z.number().int().min(16).max(7680),
    height: z.number().int().min(16).max(7680),
  })
  .strict();

/**
 * Asset descriptor (data is optional for updates).
 */
export const GraphicsAssetSchema = z
  .object({
    assetId: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    name: z.string().min(1),
    mime: z.string().min(1),
    data: z.string().optional(),
  })
  .strict();

/**
 * Bundle containing HTML/CSS and schema/defaults metadata.
 */
export const GraphicsBundleSchema = z
  .object({
    manifest: z.record(z.unknown()),
    html: z.string().min(1),
    css: z.string().optional().default(""),
    schema: z.record(z.unknown()).optional().default({}),
    defaults: z.record(z.unknown()).optional().default({}),
    assets: z.array(GraphicsAssetSchema).optional().default([]),
  })
  .strict();

/**
 * Supported background modes when alpha is not available.
 */
export const GraphicsBackgroundModeSchema = z.enum([
  "transparent",
  "green",
  "black",
  "white",
]);

/**
 * Layer categories (one active layer per category).
 */
export const GraphicsCategorySchema = z.enum([
  "backgrounds",
  "lower-thirds",
  "overlays",
  "slides",
]);

/**
 * Meeting compositor plane for layers routed through the meeting FrameBus path.
 */
export const MeetingGraphicsPlaneSchema = z.enum(["back", "front"]);

/**
 * Payload for creating/updating a graphics layer.
 */
export const GraphicsSendSchema = z
  .object({
    layerId: z.string().min(1),
    category: GraphicsCategorySchema,
    backgroundMode: GraphicsBackgroundModeSchema,
    layout: GraphicsLayoutSchema,
    // Optional per-layer box (see GraphicsLayerCanvasSchema). A later send for
    // the same layerId with another canvas resizes the box; without the field
    // it is 1920x1080 again.
    canvas: GraphicsLayerCanvasSchema.optional(),
    zIndex: z.number().int(),
    bundle: GraphicsBundleSchema,
    values: z.record(z.unknown()).optional().default({}),
    presetId: z.string().min(1).optional(),
    // Reporting-only preset id. Unlike `presetId`, this NEVER takes part in the
    // exclusive preset-ownership path (prepareBeforeRender / removeLayersNotInPreset):
    // it only lets a layer surface under graphics_status.activePresets so control
    // clients can mirror which preset is active. Meeting graphics use this instead
    // of `presetId` because their preset layers are additive and coexist with the
    // content layer and with each other across categories.
    reportPresetId: z.string().min(1).optional(),
    durationMs: z.number().int().nonnegative().max(MAX_DURATION_MS).optional(),
    meetingPlane: MeetingGraphicsPlaneSchema.optional(),
    // Meeting layers only (capability `graphics_format_guard`): refuse the
    // layer with `graphics_program_format_mismatch` instead of drawing it when
    // `bundle.manifest.render` does not match the running meeting program.
    // Checked by the command router before the layer reaches a manager.
    rejectFormatMismatch: z.boolean().optional(),
  })
  // Forward-tolerant at the top level: strip unknown keys instead of rejecting,
  // so a newer webapp graphics field never 400s an older bridge (the nested
  // layout/bundle schemas stay strict — only structural, stable shapes). Known
  // fields stay fully validated.
  .strip();

/**
 * Payload for updating layer values.
 */
export const GraphicsUpdateValuesSchema = z
  .object({
    layerId: z.string().min(1),
    values: z.record(z.unknown()),
  })
  .strict();

/**
 * Payload for updating layer layout.
 */
export const GraphicsUpdateLayoutSchema = z
  .object({
    layerId: z.string().min(1),
    layout: GraphicsLayoutSchema,
    zIndex: z.number().int().optional(),
  })
  .strict();

/**
 * Payload for removing a layer.
 */
export const GraphicsRemoveSchema = z
  .object({
    layerId: z.string().min(1),
  })
  .strict();

/**
 * Payload for removing a preset.
 */
export const GraphicsRemovePresetSchema = z
  .object({
    presetId: z.string().min(1),
  })
  .strict();

export type GraphicsLayoutT = z.infer<typeof GraphicsLayoutSchema>;
export type GraphicsLayerCanvasT = z.infer<typeof GraphicsLayerCanvasSchema>;
export type GraphicsAssetT = z.infer<typeof GraphicsAssetSchema>;
export type GraphicsBundleT = z.infer<typeof GraphicsBundleSchema>;
export type GraphicsBackgroundModeT = z.infer<typeof GraphicsBackgroundModeSchema>;
export type GraphicsCategoryT = z.infer<typeof GraphicsCategorySchema>;
export type MeetingGraphicsPlaneT = z.infer<typeof MeetingGraphicsPlaneSchema>;
export type GraphicsSendPayloadT = z.infer<typeof GraphicsSendSchema>;
export type GraphicsUpdateValuesPayloadT = z.infer<
  typeof GraphicsUpdateValuesSchema
>;
export type GraphicsUpdateLayoutPayloadT = z.infer<
  typeof GraphicsUpdateLayoutSchema
>;
export type GraphicsRemovePayloadT = z.infer<typeof GraphicsRemoveSchema>;
export type GraphicsRemovePresetPayloadT = z.infer<
  typeof GraphicsRemovePresetSchema
>;
