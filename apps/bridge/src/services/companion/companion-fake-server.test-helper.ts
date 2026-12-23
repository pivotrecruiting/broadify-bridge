import { createServer, type AddressInfo, type Server, type Socket } from "node:net";

import { formatSatelliteMessage, parseSatelliteLine, SatelliteLineBuffer } from "./companion-satellite-codec.js";

export type FakeButtonT = { text: string; color?: string; textColor?: string; type?: string };

export type FakeCompanionOptionsT = {
  apiVersion?: string;
  subscriptions?: boolean;
  /** Buttons by `page/row/column`. */
  buttons?: Record<string, FakeButtonT>;
  /** Answer nothing at all after the handshake (no PONG either). */
  silent?: boolean;
  /** Send no handshake. */
  mute?: boolean;
};

/**
 * A stand-in for Companion's Satellite API on 127.0.0.1, answering as
 * Companion 5.1 does (`companion/lib/Service/Satellite/SatelliteApi.ts`):
 * `BEGIN`, `CAPS`, `PONG`, `ADD-SUB`/`SUB-STATE`, `REMOVE-SUB`.
 */
export class FakeCompanionServer {
  private server: Server | null = null;
  readonly sockets: Socket[] = [];
  readonly received: string[] = [];
  private readonly subscriptions = new Map<Socket, Set<string>>();

  constructor(private readonly options: FakeCompanionOptionsT = {}) {}

  async start(): Promise<number> {
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    return (this.server!.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Drop every client, as a Companion that quits would. */
  dropClients(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  activeSubscriptions(): number {
    return [...this.subscriptions.values()].reduce((sum, set) => sum + set.size, 0);
  }

  async waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timed out; received: ${JSON.stringify(this.received.slice(-10))}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private accept(socket: Socket): void {
    this.sockets.push(socket);
    this.subscriptions.set(socket, new Set());
    socket.on("error", () => {
      // Teardown races do not matter for the assertions.
    });
    if (!this.options.mute) {
      socket.write(
        formatSatelliteMessage("BEGIN", {
          CompanionVersion: "5.1.5",
          ApiVersion: this.options.apiVersion ?? "1.17.0",
        })
      );
      if (!this.options.apiVersion || this.options.apiVersion >= "1.10") {
        socket.write(formatSatelliteMessage("CAPS", { SUBSCRIPTIONS: this.options.subscriptions ?? true, NONSQUARE: true }));
      }
    }
    const buffer = new SatelliteLineBuffer();
    socket.on("data", (chunk) => {
      for (const line of buffer.push(chunk.toString("utf8")).lines) {
        this.received.push(line);
        if (!this.options.silent) {
          this.handle(socket, line);
        }
      }
    });
  }

  private handle(socket: Socket, line: string): void {
    const message = parseSatelliteLine(line);
    const subs = this.subscriptions.get(socket)!;
    switch (message.command) {
      case "PING":
        socket.write(`PONG ${line.slice(5)}\n`);
        return;
      case "QUIT":
        socket.destroy();
        return;
      case "ADD-SUB": {
        if (this.options.subscriptions === false) {
          socket.write(formatSatelliteMessage("ADD-SUB ERROR", { MESSAGE: "Subscriptions not enabled" }));
          return;
        }
        const id = String(message.params.SUBID);
        const location = String(message.params.LOCATION);
        subs.add(id);
        socket.write(formatSatelliteMessage("ADD-SUB OK", { SUBID: id }));
        const button = this.options.buttons?.[location];
        socket.write(
          formatSatelliteMessage("SUB-STATE", {
            SUBID: id,
            PRESSED: false,
            TYPE: button?.type ?? "BUTTON",
            COLOR: button?.color ?? "#000000",
            TEXTCOLOR: button?.textColor ?? "#ffffff",
            TEXT: Buffer.from(button?.text ?? "").toString("base64"),
          })
        );
        return;
      }
      case "REMOVE-SUB": {
        const id = String(message.params.SUBID);
        if (subs.delete(id)) {
          socket.write(formatSatelliteMessage("REMOVE-SUB OK", { SUBID: id }));
        } else {
          socket.write(formatSatelliteMessage("REMOVE-SUB ERROR", { MESSAGE: "Unknown SUBID" }));
        }
        return;
      }
      default:
        socket.write(formatSatelliteMessage("ERROR", { MESSAGE: `Unknown command: ${message.command}` }));
    }
  }
}
