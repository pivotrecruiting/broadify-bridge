/**
 * Viewer sessions as the bridge sees them: session id ↔ viewer, creation
 * time, cap. The native helper owns the PeerConnections; this map binds a
 * session to the user who opened it so `pgm_webrtc_close` cannot close
 * someone else's view, and enforces the viewer cap before the helper is asked.
 */
export type PgmSessionT = {
  sessionId: string;
  viewerUserId: string;
  label: string | null;
  createdAt: number;
};

export class PgmSessionManager {
  private readonly sessions = new Map<string, PgmSessionT>();

  constructor(private readonly maxViewers: number, private readonly now: () => number = Date.now) {}

  count(): number {
    return this.sessions.size;
  }

  list(): PgmSessionT[] {
    return [...this.sessions.values()];
  }

  /** Reserves a slot; returns false when the cap is reached (an existing session id is replaced, not counted twice). */
  reserve(sessionId: string, viewerUserId: string, label: string | null): boolean {
    if (!this.sessions.has(sessionId) && this.sessions.size >= this.maxViewers) {
      return false;
    }
    this.sessions.set(sessionId, { sessionId, viewerUserId, label, createdAt: this.now() });
    return true;
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  release(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** Session owned by this viewer, or null (unknown id or someone else's session). */
  owned(sessionId: string, viewerUserId: string): PgmSessionT | null {
    const session = this.sessions.get(sessionId);
    return session && session.viewerUserId === viewerUserId ? session : null;
  }

  /** Drops sessions the helper no longer reports; returns the dropped ids. */
  reconcile(liveSessionIds: Set<string>): string[] {
    const dropped: string[] = [];
    for (const id of this.sessions.keys()) {
      if (!liveSessionIds.has(id)) {
        this.sessions.delete(id);
        dropped.push(id);
      }
    }
    return dropped;
  }

  /**
   * At the cap, the oldest session whose viewer the helper reports as
   * `disconnected` gives up its slot to a new offer and is returned for the
   * caller to close in the helper (null: below the cap or none disconnected).
   * An offer carries no tab identity (a fresh session id per attempt, the
   * user's id for every tab), so a tab's old viewer cannot be matched; a
   * disconnected one is the one to replace rather than wait out its grace.
   */
  releaseOldestDisconnected(
    helperSessions: ReadonlyArray<{ viewer_id: string; state: string }>,
  ): string | null {
    if (this.sessions.size < this.maxViewers) {
      return null;
    }
    const disconnected = new Set(
      helperSessions
        .filter((s) => s.state === "disconnected")
        .map((s) => s.viewer_id),
    );
    let oldest: PgmSessionT | null = null;
    for (const session of this.sessions.values()) {
      if (
        disconnected.has(session.sessionId) &&
        (!oldest || session.createdAt < oldest.createdAt)
      ) {
        oldest = session;
      }
    }
    if (!oldest) {
      return null;
    }
    this.sessions.delete(oldest.sessionId);
    return oldest.sessionId;
  }

  clear(): void {
    this.sessions.clear();
  }
}
