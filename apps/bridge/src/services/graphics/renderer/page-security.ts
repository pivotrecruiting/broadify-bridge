/**
 * What a graphics page may load. Templates are checked before they get here;
 * this is the limit the browser itself enforces on the page.
 */

const LOOPBACK_MEDIA_PATH = "/meeting/media/";

/**
 * Content security policy of the offscreen renderer page.
 *
 * @param nonce Nonce of the page's own script, the only one that runs.
 * @param meetingPlane Whether the page draws a meeting plane: those also show
 *   the bridge's own videos and, in a frame, a browser source.
 * @returns Policy for a `Content-Security-Policy` meta tag.
 */
export function buildRendererPagePolicy(
  nonce: string,
  meetingPlane: boolean,
): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "img-src asset: data:",
    "font-src asset: data:",
    `media-src asset: data:${meetingPlane ? " http://127.0.0.1:*" : ""}`,
    ...(meetingPlane ? ["frame-src https:"] : []),
  ].join("; ");
}

/**
 * Content security policy of the browser-input page. Assets, state and the
 * WebSocket all come from the bridge that serves the page.
 *
 * @param nonce Nonce of the page's own script.
 * @returns Policy for a `Content-Security-Policy` meta tag.
 */
export function buildBrowserInputPagePolicy(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "media-src 'self' data:",
    // 'self' does not cover ws: in older Chromium versions (vMix ships its own).
    "connect-src 'self' ws:",
  ].join("; ");
}

/**
 * Whether the offscreen renderer may send a request. Also covers what the page
 * policy does not reach: the requests of a page inside a browser source frame.
 *
 * @param rawUrl Requested URL.
 * @param meetingPlane Whether the renderer draws a meeting plane.
 * @returns True when the request may go out.
 */
export function isRendererRequestAllowed(
  rawUrl: string,
  meetingPlane: boolean,
): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol === "asset:" || url.protocol === "data:") {
    return true;
  }
  if (!meetingPlane) {
    return false;
  }
  if (url.protocol === "https:" || url.protocol === "wss:" || url.protocol === "blob:") {
    return true;
  }
  return (
    url.protocol === "http:" &&
    url.hostname === "127.0.0.1" &&
    url.pathname.startsWith(LOOPBACK_MEDIA_PATH)
  );
}
