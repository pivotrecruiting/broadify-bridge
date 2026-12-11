import { useLaunchAtLogin } from "../hooks/use-launch-at-login";

/**
 * Switch "start with the computer". Off by default. Hidden where the app
 * cannot register itself (a development run).
 */
export function LaunchAtLoginToggle() {
  const { available, enabled, pending, error, setEnabled } = useLaunchAtLogin();

  if (!available) {
    return null;
  }

  return (
    <div className="px-4 sm:px-5 md:px-6 pb-4 flex flex-col items-center gap-1">
      <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none">
        <input
          type="checkbox"
          className="h-4 w-4 accent-current"
          checked={enabled}
          disabled={pending}
          onChange={(event) => void setEnabled(event.target.checked)}
        />
        Start Broadify Bridge when I log in
      </label>
      {error ? (
        <span className="text-xs text-destructive" role="alert">
          {error}
        </span>
      ) : null}
    </div>
  );
}
