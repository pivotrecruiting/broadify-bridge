import { createConnection, type Socket } from "node:net";

import { CompanionError, toCompanionNetworkError } from "./companion-errors.js";
import {
  formatSatelliteMessage,
  isSatelliteTruthy,
  parseSatelliteLine,
  SatelliteLineBuffer,
  type SatelliteMessageT,
} from "./companion-satellite-codec.js";

/** What Companion said about itself at the start of a session. */
export type SatelliteHelloT = {
  companionVersion: string | null;
  apiVersion: string | null;
  /**
   * Whether button subscriptions are allowed (CAPS SUBSCRIPTIONS); null for
   * an API before 1.10, which has no subscriptions at all.
   */
  subscriptions: boolean | null;
};

export type SatelliteSessionOptionsT = {
  connectTimeoutMs?: number;
  /** From the connect to `BEGIN` (and `CAPS` from API 1.10). */
  handshakeTimeoutMs?: number;
  pingIntervalMs?: number;
  /** A session that hears nothing for this long is lost. */
  silenceTimeoutMs?: number;
  createSocket?: (options: { host: string; port: number }) => Socket;
  now?: () => number;
};

const DEFAULTS = {
  connectTimeoutMs: 3000,
  handshakeTimeoutMs: 3000,
  pingIntervalMs: 2000,
  silenceTimeoutMs: 6000,
};

/** True when `version` (semver `a.b.c`) is at least `minimum`. */
export function isSatelliteApiAtLeast(version: string | null, minimum: string): boolean {
  if (!version) {
    return false;
  }
  const parse = (value: string) => value.split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
  const [a, b] = [parse(version), parse(minimum)];
  for (let i = 0; i < 3; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) {
      return (a[i] ?? 0) > (b[i] ?? 0);
    }
  }
  return true;
}

type MessageListenerT = (message: SatelliteMessageT) => void;

/**
 * One session with Companion's Satellite API (TCP): connect, handshake,
 * keep alive, hand messages to listeners. It does not reconnect: a lost
 * session is reported once (`onLost`) and the owner opens a new one.
 */
export class CompanionSatelliteSession {
  private readonly listeners = new Set<MessageListenerT>();
  private lostListener: ((error: CompanionError) => void) | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeardAt: number;
  private closed = false;
  private pingCounter = 0;

  private constructor(
    private readonly socket: Socket,
    /** The handshake's buffer: it may already hold the start of the next line. */
    private readonly buffer: SatelliteLineBuffer,
    readonly hello: SatelliteHelloT,
    private readonly target: string,
    private readonly options: Required<Pick<SatelliteSessionOptionsT, "pingIntervalMs" | "silenceTimeoutMs" | "now">>
  ) {
    this.lastHeardAt = options.now();
  }

  /**
   * Connects and waits for the handshake. Rejects with a `CompanionError`
   * when Companion is not reachable or does not speak the Satellite API.
   */
  static open(host: string, port: number, options: SatelliteSessionOptionsT = {}): Promise<CompanionSatelliteSession> {
    const settings = { ...DEFAULTS, ...options };
    const now = options.now ?? Date.now;
    const target = `${host}:${port}`;
    const create = options.createSocket ?? ((address: { host: string; port: number }) => createConnection(address));

    return new Promise((resolve, reject) => {
      const socket = create({ host, port });
      const buffer = new SatelliteLineBuffer();
      const hello: SatelliteHelloT = { companionVersion: null, apiVersion: null, subscriptions: null };
      let settled = false;
      let began = false;

      const fail = (error: CompanionError) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(handshakeTimer);
        socket.removeAllListeners("data");
        socket.destroy();
        reject(error);
      };

      /** @param pending Lines that came in the same chunk after the handshake. */
      const ready = (pending: string[]) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(handshakeTimer);
        socket.removeListener("data", onHandshakeData);
        socket.removeListener("error", onHandshakeError);
        socket.removeListener("close", onHandshakeClose);
        const session = new CompanionSatelliteSession(socket, buffer, hello, target, {
          pingIntervalMs: settings.pingIntervalMs,
          silenceTimeoutMs: settings.silenceTimeoutMs,
          now,
        });
        session.attach(pending);
        resolve(session);
      };

      const connectTimer = setTimeout(
        () => fail(new CompanionError("companion_timeout", `Companion at ${target} did not answer in time`)),
        settings.connectTimeoutMs
      );
      let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

      const onHandshakeData = (chunk: Buffer) => {
        const { lines, overflow } = buffer.push(chunk.toString("utf8"));
        if (overflow) {
          fail(new CompanionError("companion_protocol_error", `Companion at ${target} sent an overlong line`));
          return;
        }
        for (let index = 0; index < lines.length; index += 1) {
          const message = parseSatelliteLine(lines[index]);
          if (message.command === "BEGIN") {
            began = true;
            hello.companionVersion = typeof message.params.CompanionVersion === "string" ? message.params.CompanionVersion : null;
            hello.apiVersion = typeof message.params.ApiVersion === "string" ? message.params.ApiVersion : null;
            if (!isSatelliteApiAtLeast(hello.apiVersion, "1.10.0")) {
              ready(lines.slice(index + 1));
              return;
            }
          } else if (message.command === "CAPS" && began) {
            hello.subscriptions = isSatelliteTruthy(message.params.SUBSCRIPTIONS);
            ready(lines.slice(index + 1));
            return;
          }
        }
      };
      const onHandshakeError = (error: Error) => fail(toCompanionNetworkError(error, target));
      const onHandshakeClose = () =>
        fail(new CompanionError("companion_unreachable", `Companion at ${target} closed the connection`));

      socket.once("connect", () => {
        clearTimeout(connectTimer);
        socket.setKeepAlive?.(true, 10_000);
        socket.setNoDelay?.(true);
        handshakeTimer = setTimeout(
          () =>
            fail(
              new CompanionError(
                began ? "companion_protocol_error" : "companion_timeout",
                `Companion at ${target} did not finish the Satellite handshake`
              )
            ),
          settings.handshakeTimeoutMs
        );
      });
      socket.on("data", onHandshakeData);
      socket.on("error", onHandshakeError);
      socket.on("close", onHandshakeClose);
    });
  }

  /** Wire the session's own handlers once the handshake is done. */
  private attach(pending: string[]): void {
    this.socket.on("data", (chunk: Buffer) => this.handleData(chunk.toString("utf8")));
    this.socket.on("error", (error: Error) => this.lose(toCompanionNetworkError(error, this.target)));
    this.socket.on("close", () =>
      this.lose(new CompanionError("companion_unreachable", `Companion at ${this.target} closed the connection`))
    );
    for (const line of pending) {
      this.handleLine(line);
    }
    this.pingTimer = setInterval(() => this.tick(), this.options.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  /** Called once, when the session is lost without `close()`. */
  onLost(listener: (error: CompanionError) => void): void {
    this.lostListener = listener;
  }

  onMessage(listener: MessageListenerT): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isOpen(): boolean {
    return !this.closed;
  }

  send(command: string, args: Record<string, string | number | boolean> = {}): void {
    if (this.closed) {
      throw new CompanionError("companion_not_connected", "The Satellite session with Companion is closed");
    }
    this.socket.write(formatSatelliteMessage(command, args));
  }

  /** End the session on purpose: says QUIT, reports no loss. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopTimers();
    try {
      this.socket.end("QUIT\n");
    } catch {
      // The socket may already be gone; closing is all that is left to do.
    }
    this.socket.destroy();
  }

  private tick(): void {
    if (this.closed) {
      return;
    }
    if (this.options.now() - this.lastHeardAt > this.options.silenceTimeoutMs) {
      this.lose(new CompanionError("companion_timeout", `Companion at ${this.target} stopped answering`));
      return;
    }
    this.pingCounter += 1;
    this.socket.write(`PING ${this.pingCounter}\n`);
  }

  private handleData(data: string): void {
    const { lines, overflow } = this.buffer.push(data);
    for (const line of lines) {
      this.handleLine(line);
    }
    if (overflow) {
      this.lose(new CompanionError("companion_protocol_error", `Companion at ${this.target} sent an overlong line`));
    }
  }

  private handleLine(line: string): void {
    if (this.closed) {
      return;
    }
    this.lastHeardAt = this.options.now();
    const message = parseSatelliteLine(line);
    if (message.command === "PING") {
      const space = line.indexOf(" ");
      this.socket.write(`PONG${space === -1 ? "" : line.slice(space)}\n`);
      return;
    }
    if (message.command === "PONG") {
      return;
    }
    for (const listener of [...this.listeners]) {
      listener(message);
    }
  }

  private lose(error: CompanionError): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.stopTimers();
    this.socket.destroy();
    this.lostListener?.(error);
  }

  private stopTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}
