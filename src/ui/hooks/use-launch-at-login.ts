import { useCallback, useEffect, useState } from "react";

export type LaunchAtLoginStateT = {
  /** False where the app cannot register itself (a development run). */
  available: boolean;
  enabled: boolean;
  /** True while a change is being applied. */
  pending: boolean;
  error: string | null;
};

/**
 * Whether the app starts with the operator's session, and a way to change
 * it. The main process owns the setting; this hook only mirrors it.
 */
export function useLaunchAtLogin(): LaunchAtLoginStateT & {
  setEnabled: (enabled: boolean) => Promise<void>;
} {
  const [state, setState] = useState<LaunchAtLoginStateT>({
    available: false,
    enabled: false,
    pending: false,
    error: null,
  });

  useEffect(() => {
    if (!window.electron?.bridgeGetLaunchAtLogin) {
      return;
    }
    let cancelled = false;
    window.electron
      .bridgeGetLaunchAtLogin()
      .then((result) => {
        if (!cancelled) {
          setState((current) => ({
            ...current,
            available: result.available,
            enabled: result.enabled,
          }));
        }
      })
      .catch(() => {
        // Not available: the switch stays hidden.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setEnabled = useCallback(async (enabled: boolean) => {
    if (!window.electron?.bridgeSetLaunchAtLogin) {
      return;
    }
    setState((current) => ({ ...current, pending: true, error: null }));
    try {
      const result = await window.electron.bridgeSetLaunchAtLogin(enabled);
      setState((current) => ({
        ...current,
        pending: false,
        // What the system reports is what the switch shows.
        enabled: result.success ? result.enabled : current.enabled,
        error: result.success ? null : result.error ?? "Could not change the setting.",
      }));
    } catch (error) {
      setState((current) => ({
        ...current,
        pending: false,
        error: error instanceof Error ? error.message : "Could not change the setting.",
      }));
    }
  }, []);

  return { ...state, setEnabled };
}
