import type {
  GraphicsFormatT,
  GraphicsBackgroundModeT,
  GraphicsCategoryT,
  GraphicsLayoutT,
  GraphicsOutputConfigT,
  GraphicsSendPayloadT,
} from "./graphics-schemas.js";
import type { TemplateBindingsT } from "./template-bindings.js";
import type { GraphicsRendererLifecycleStateT } from "./renderer/graphics-renderer.js";

export type GraphicsLayerStateT = {
  layerId: string;
  category: GraphicsCategoryT;
  layout: GraphicsLayoutT;
  zIndex: number;
  backgroundMode: GraphicsBackgroundModeT;
  values: Record<string, unknown>;
  bindings: TemplateBindingsT;
  schema: Record<string, unknown>;
  defaults: Record<string, unknown>;
  /** Assets the template refers to. */
  assetIds?: string[];
  presetId?: string;
  // Reporting-only preset id (see GraphicsSendSchema.reportPresetId): surfaces in
  // status/activePresets but never drives preset ownership.
  reportPresetId?: string;
};

export type GraphicsActivePresetT = {
  presetId: string;
  durationMs: number | null;
  layerIds: Set<string>;
  pendingStart: boolean;
  startedAt: number | null;
  expiresAt: number | null;
  timer: NodeJS.Timeout | null;
};

export type PreparedLayerT = GraphicsSendPayloadT & {
  backgroundMode: GraphicsBackgroundModeT;
  values: Record<string, unknown>;
  bindings: TemplateBindingsT;
  assetIds?: string[];
};

export type GraphicsOutputStatusT =
  | "unconfigured"
  | "configuring"
  | "ready"
  | "error";

export type GraphicsStatusSnapshotT = {
  // Which graphics plane this status belongs to: "studio" (default singleton)
  // or the meeting planes ("meeting-back"/"meeting-front"). Lets a client keep
  // meeting and studio active-preset state apart instead of one clobbering the
  // other. Optional so an older bridge (no source) defaults to "studio".
  source?: string;
  rendererLifecycleState: GraphicsRendererLifecycleStateT;
  outputsConfigured: boolean;
  outputStatus: GraphicsOutputStatusT;
  lastOutputError: {
    code: string;
    message: string;
    at: number;
  } | null;
  outputConfig: GraphicsOutputConfigT | null;
  pendingOutputConfig: GraphicsOutputConfigT | null;
  outputRecovery: {
    active: boolean;
    reason: "init_failed" | "helper_exit" | "device_changed" | null;
    attempt: number;
    nextRetryAt: number | null;
  } | null;
  browserInput: {
    mode: "browser_input";
    ready: boolean;
    stateStatus: "empty" | "ready" | "error";
    stateValid: boolean;
    browserInputUrl: string | null;
    browserInputWsUrl: string | null;
    recommendedInputName: string | null;
    transport: "websocket";
    browserClientCount: number;
    lastBrowserClientSeenAt: number | null;
    stateVersion: number;
    format: GraphicsFormatT | null;
    lastError: {
      code: "asset_missing" | "invalid_graphics_data" | "state_inconsistent";
      message: string;
      at: number;
    } | null;
  } | null;
  activePreset: {
    presetId: string;
    durationMs: number | null;
    startedAt: number | null;
    expiresAt: number | null;
    pendingStart: boolean;
    layerIds: string[];
    categories?: GraphicsCategoryT[];
  } | null;
  activePresets: Array<{
    presetId: string;
    durationMs: number | null;
    startedAt: number | null;
    expiresAt: number | null;
    pendingStart: boolean;
    layerIds: string[];
    categories?: GraphicsCategoryT[];
  }>;
};
