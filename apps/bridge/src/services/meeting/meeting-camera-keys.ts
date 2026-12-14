/**
 * Cameras by device in the calls the bridge records for the replay after a
 * helper restart (capability `camera_keys`, camera cleanup plan rule R6).
 *
 * A camera call is recorded as it was sent. When it named its camera by list
 * index only (an older web app, a Stream Deck key bound before the
 * capability), the stable key the helper answered with is recorded beside the
 * index: a new helper may list the cameras in another order, and the replay
 * then still opens and cuts to the same devices. A helper that names no
 * device in its answer (an older helper, the Windows backend) leaves the
 * call as it was sent, so the replay goes by the index as before.
 */

type CameraCallPayloadT = Record<string, unknown>;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * A call that names one camera (`camera.start`, `camera.select`,
 * `camera.program_select`, `camera.pip_set`), with the stable key from the
 * helper's answer (`answerField`) when the call carried none.
 */
export function withAnsweredStableKey(
  options: CameraCallPayloadT,
  answer: unknown,
  answerField: "stable_key" | "pip_stable_key" = "stable_key",
): CameraCallPayloadT {
  if (isNonEmptyString(options.stable_key)) {
    return options;
  }
  const answered = asRecord(answer)[answerField];
  return isNonEmptyString(answered) ? { ...options, stable_key: answered } : options;
}

/**
 * `camera.open_set` with the stable keys the helper resolved its indices to
 * (`camera_stable_keys` of the answer, position-matched to the request) when
 * the call carried none.
 */
export function withAnsweredSetStableKeys(
  options: CameraCallPayloadT,
  answer: unknown,
): CameraCallPayloadT {
  const sent = options.camera_stable_keys;
  if (Array.isArray(sent) && sent.some(isNonEmptyString)) {
    return options;
  }
  const indices = options.camera_indices;
  const answered = asRecord(answer).camera_stable_keys;
  if (
    !Array.isArray(indices) ||
    !Array.isArray(answered) ||
    answered.length !== indices.length ||
    !answered.every((key) => typeof key === "string") ||
    !answered.some(isNonEmptyString)
  ) {
    return options;
  }
  return { ...options, camera_stable_keys: answered as string[] };
}

/**
 * The program camera after a `camera.open_set`, as a `camera.program_select`
 * call for the replay; null when the helper names no device. A set does not
 * move the program off a camera that stays open, so the camera on air is not
 * always the set's first camera, while a new helper (nothing on air) starts
 * on the first one: the replay cuts to the recorded camera after the set.
 */
export function programSelectAfterSet(answer: unknown): CameraCallPayloadT | null {
  const data = asRecord(answer);
  if (!isNonEmptyString(data.program_stable_key)) {
    return null;
  }
  return {
    ...(typeof data.program_index === "number" ? { camera_index: data.program_index } : {}),
    stable_key: data.program_stable_key,
  };
}
