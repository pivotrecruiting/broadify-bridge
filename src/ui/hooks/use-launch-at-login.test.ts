/**
 * @jest-environment jsdom
 */
import { renderHook, act, waitFor } from "@testing-library/react";
import { useLaunchAtLogin } from "./use-launch-at-login.js";

describe("useLaunchAtLogin", () => {
  const originalElectron = globalThis.window?.electron;
  const setElectron = (value: unknown) => {
    (globalThis.window as unknown as { electron?: unknown }).electron = value;
  };

  afterEach(() => {
    setElectron(originalElectron);
    jest.clearAllMocks();
  });

  it("mirrors the setting of the main process", async () => {
    setElectron({
      bridgeGetLaunchAtLogin: jest.fn().mockResolvedValue({ available: true, enabled: true }),
      bridgeSetLaunchAtLogin: jest.fn(),
    });

    const { result } = renderHook(() => useLaunchAtLogin());

    await waitFor(() => {
      expect(result.current).toMatchObject({ available: true, enabled: true, pending: false });
    });
  });

  it("stays unavailable without the electron API", async () => {
    setElectron(undefined);

    const { result } = renderHook(() => useLaunchAtLogin());

    expect(result.current).toMatchObject({ available: false, enabled: false });
  });

  it("shows what the system reports after a change", async () => {
    const bridgeSetLaunchAtLogin = jest.fn().mockResolvedValue({ success: true, enabled: true });
    setElectron({
      bridgeGetLaunchAtLogin: jest.fn().mockResolvedValue({ available: true, enabled: false }),
      bridgeSetLaunchAtLogin,
    });
    const { result } = renderHook(() => useLaunchAtLogin());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.setEnabled(true);
    });

    expect(bridgeSetLaunchAtLogin).toHaveBeenCalledWith(true);
    expect(result.current).toMatchObject({ enabled: true, pending: false, error: null });
  });

  it("keeps the old value and shows the error when the change fails", async () => {
    setElectron({
      bridgeGetLaunchAtLogin: jest.fn().mockResolvedValue({ available: true, enabled: false }),
      bridgeSetLaunchAtLogin: jest
        .fn()
        .mockResolvedValue({ success: false, enabled: false, error: "Not allowed." }),
    });
    const { result } = renderHook(() => useLaunchAtLogin());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.setEnabled(true);
    });

    expect(result.current).toMatchObject({ enabled: false, pending: false, error: "Not allowed." });
  });

  it("shows the error when the call itself fails", async () => {
    setElectron({
      bridgeGetLaunchAtLogin: jest.fn().mockResolvedValue({ available: true, enabled: false }),
      bridgeSetLaunchAtLogin: jest.fn().mockRejectedValue(new Error("ipc broke")),
    });
    const { result } = renderHook(() => useLaunchAtLogin());
    await waitFor(() => expect(result.current.available).toBe(true));

    await act(async () => {
      await result.current.setEnabled(true);
    });

    expect(result.current).toMatchObject({ enabled: false, pending: false, error: "ipc broke" });
  });
});
