import type {
  AppUpdaterActionResultT,
  AppUpdaterStatusT,
  AppLogClearResponseT,
  AppLogResponseT,
  BridgeLogClearResponseT,
  BridgeLogResponseT,
  BridgeOutputsT,
  BridgeStatus,
  EngineStateT,
  MacroT,
  NetworkBindingOptionT,
  NetworkConfigT,
  PortAvailability,
  StaticData,
  Statistics,
} from "@broadify/protocol";
import type { DesktopEngineTypeT } from "./services/engine-connect-contract.js";

export type {
  AppUpdaterActionResultT,
  AppUpdaterStateT,
  AppUpdaterStatusT,
  AppLogClearResponseT,
  AppLogResponseT,
  BridgeConfig,
  BridgeLogClearResponseT,
  BridgeLogResponseT,
  BridgeOutputsT,
  BridgeStatus,
  DeviceDescriptorT,
  DeviceStatusT,
  EngineStateT,
  EngineStatusT,
  InterfacePortConfigT,
  LogFetchOptionsT,
  MacroStatusT,
  MacroT,
  NetworkBindingConfigT,
  NetworkBindingOptionT,
  NetworkConfigT,
  OutputDeviceT,
  OutputDisplayModeT,
  PortAvailability,
  PortCapabilitiesT,
  PortConfigT,
  PortDescriptorT,
  PortStatusT,
  StaticData,
  Statistics,
  UnsubscribeFunction,
} from "@broadify/protocol";

export type EventPayloadMapping = {
  statistics: Statistics;
  getStaticData: StaticData;
  appGetVersion: string;
  bridgeGetProfile: {
    bridgeId: string;
    bridgeName: string | null;
    termsAcceptedAt: string | null;
  };
  bridgeAcceptTerms: { success: boolean; error?: string };
  bridgeGetLaunchAtLogin: { available: boolean; enabled: boolean };
  bridgeSetLaunchAtLogin: { success: boolean; enabled: boolean; error?: string };
  bridgeSetName: { success: boolean; error?: string };
  bridgeStart: {
    success: boolean;
    error?: string;
    actualPort?: number;
    webAppUrl?: string;
  };
  bridgeStop: { success: boolean; error?: string };
  bridgeGetStatus: BridgeStatus;
  bridgeStatus: BridgeStatus;
  checkPortAvailability: PortAvailability;
  checkPortsAvailability: PortAvailability[];
  getNetworkConfig: NetworkConfigT;
  detectNetworkInterfaces: NetworkBindingOptionT[];
  getNetworkBindingOptions: NetworkBindingOptionT[];
  bridgeGetOutputs: BridgeOutputsT;
  bridgeGetLogs: BridgeLogResponseT;
  appGetLogs: AppLogResponseT;
  bridgeClearLogs: BridgeLogClearResponseT;
  appClearLogs: AppLogClearResponseT;
  updaterGetStatus: AppUpdaterStatusT;
  updaterCheckForUpdates: AppUpdaterActionResultT;
  updaterDownloadUpdate: AppUpdaterActionResultT;
  updaterQuitAndInstall: AppUpdaterActionResultT;
  updaterStatus: AppUpdaterStatusT;
  engineConnect: { success: boolean; error?: string; state?: EngineStateT };
  engineDisconnect: { success: boolean; error?: string; state?: EngineStateT };
  engineGetStatus: { success: boolean; error?: string; state?: EngineStateT };
  engineGetMacros: { success: boolean; error?: string; macros?: MacroT[] };
  engineRunMacro: {
    success: boolean;
    error?: string;
    macroId?: number;
    state?: EngineStateT;
  };
  engineStopMacro: {
    success: boolean;
    error?: string;
    macroId?: number;
    state?: EngineStateT;
  };
  openExternal: void;
};

export type { DesktopEngineTypeT };
