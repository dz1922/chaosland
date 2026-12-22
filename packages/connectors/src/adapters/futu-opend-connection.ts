import type { Socket } from "node:net";
import { OutboundBlockedError, type OutboundNetworkGuard, type OutboundRequestContext } from "../network-guard.js";
import type { OpenDError, OpenDErrorFactory } from "./futu-opend-errors.js";
import {
  decodeInitConnect,
  decodeResponse,
  encodeInitConnect,
  encodeKeepAlive,
  encodeOpenDFrame,
  OPEND_INBOUND_NOTIFY_PROTO_ID,
  OPEND_PROTO,
  OpenDFrameDecoder,
  OpenDProtocolError,
  type OpenDProtoId,
  type ProtoMessage,
} from "./futu-opend-protocol.js";

export type OpenDSessionOptions = {
  readonly guard: OutboundNetworkGuard;
  readonly host: string;
  readonly port: number;
  readonly context: OutboundRequestContext;
  readonly clientId: string;
  readonly token?: string;
  /** Applies to connecting and to every single request. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly fail: OpenDErrorFactory;
};

type Pending = {
  readonly protoId: OpenDProtoId;
  readonly resolve: (body: Buffer) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
};

/**
 * One short conversation with OpenD: connect, introduce ourselves, ask, hang up. Any failure of the connection itself
 * (including a timeout or an unreadable answer) ends the conversation for good; a request OpenD merely refuses does not.
 */
export class OpenDSession {
  readonly #o: OpenDSessionOptions;
  readonly #socket: Socket;
  readonly #decoder = new OpenDFrameDecoder();
  readonly #pending = new Map<number, Pending>();
  readonly #opened: Promise<void>;
  readonly #onAbort: () => void;
  #settleOpen: { readonly resolve: () => void; readonly reject: (error: Error) => void } | null = null;
  #ended: Error | null = null;
  #serial = 0;
  #keepAlive: NodeJS.Timeout | null = null;

  /** Runs `work` in a session that is always closed again, whatever happens. */
  static async run<T>(options: OpenDSessionOptions, work: (session: OpenDSession) => Promise<T>): Promise<T> {
    if (options.signal?.aborted) throw options.fail("aborted");
    const session = new OpenDSession(options);
    try {
      await session.#opened;
      await session.#introduce();
      return await work(session);
    } finally {
      session.#end(options.fail("closed"));
    }
  }

  private constructor(options: OpenDSessionOptions) {
    this.#o = options;
    // Refused by the network guard: nothing was opened, nothing to clean up.
    this.#socket = options.guard.openLocalTcp(options.host, options.port, options.context);
    this.#onAbort = () => this.#end(options.fail("aborted"));
    options.signal?.addEventListener("abort", this.#onAbort, { once: true });

    this.#opened = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.#end(options.fail("timeout")), options.timeoutMs);
      this.#settleOpen = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
    this.#socket.setNoDelay(true);
    this.#socket.on("connect", () => {
      this.#settleOpen?.resolve();
      this.#settleOpen = null;
    });
    this.#socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    this.#socket.on("error", (error) => {
      if (error instanceof OutboundBlockedError) this.#end(error);
      else this.#end(options.fail(this.#settleOpen ? "refused" : "closed"));
    });
    this.#socket.on("close", () => this.#end(options.fail("closed")));
  }

  /** Sends one read-only request; a refusal by OpenD rejects with `refusal` and leaves the session usable. */
  async request(
    protoId: OpenDProtoId,
    body: Buffer,
    refusal: "rejected" | "quotes-rejected" = "rejected",
  ): Promise<ProtoMessage> {
    const response = this.#decode(await this.#exchange(protoId, body), decodeResponse);
    if (!response.ok) throw this.#o.fail(refusal, response.retMsg.trim() || `代码 ${response.retType}`);
    return response.s2c;
  }

  /** Reads an answer; one that cannot be read is reported as such instead of as a programming error. */
  read<T>(message: ProtoMessage, decode: (message: ProtoMessage) => T): T {
    return this.#decode(message, decode);
  }

  #decode<I, T>(input: I, decode: (input: I) => T): T {
    try {
      return decode(input);
    } catch (error) {
      if (error instanceof OpenDProtocolError) throw this.#o.fail("bad-data");
      throw error;
    }
  }

  async #introduce(): Promise<void> {
    const { clientId, token } = this.#o;
    const s2c = await this.request(OPEND_PROTO.InitConnect, encodeInitConnect({ clientId, ...(token ? { token } : {}) }));
    const { keepAliveSeconds } = this.read(s2c, decodeInitConnect);
    if (keepAliveSeconds > 0 && this.#ended === null) {
      this.#keepAlive = setInterval(
        () => {
          this.request(OPEND_PROTO.KeepAlive, encodeKeepAlive(Date.now() / 1000)).catch(() => {});
        },
        Math.min(keepAliveSeconds * 800, 60_000),
      );
      this.#keepAlive.unref();
    }
  }

  #exchange(protoId: OpenDProtoId, body: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (this.#ended) {
        reject(this.#ended);
        return;
      }
      this.#serial += 1;
      const serial = this.#serial;
      const frame = encodeOpenDFrame(protoId, serial, body);
      // No answer to the very first request reads the same as no connection: probably not OpenD at that address.
      const kind = protoId === OPEND_PROTO.InitConnect ? "timeout" : "silent";
      const timer = setTimeout(() => this.#end(this.#o.fail(kind)), this.#o.timeoutMs);
      this.#pending.set(serial, { protoId, resolve, reject, timer });
      this.#socket.write(frame);
    });
  }

  #receive(chunk: Buffer): void {
    if (this.#ended) return;
    try {
      for (const frame of this.#decoder.push(chunk)) {
        // Safely ignore unsolicited server-initiated Notify (1003, serialNo === 0) frames without aborting the session.
        if (frame.protoId === OPEND_INBOUND_NOTIFY_PROTO_ID && frame.serialNo === 0) continue;
        const waiting = this.#pending.get(frame.serialNo);
        if (!waiting || waiting.protoId !== frame.protoId) throw new OpenDProtocolError("回应和请求对不上");
        this.#pending.delete(frame.serialNo);
        clearTimeout(waiting.timer);
        waiting.resolve(frame.body);
      }
    } catch {
      this.#end(this.#o.fail("bad-data"));
    }
  }

  #end(reason: OpenDError | OutboundBlockedError): void {
    if (this.#ended) return;
    this.#ended = reason;
    this.#o.signal?.removeEventListener("abort", this.#onAbort);
    if (this.#keepAlive) clearInterval(this.#keepAlive);
    this.#settleOpen?.reject(reason);
    this.#settleOpen = null;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.reject(reason);
    }
    this.#pending.clear();
    this.#socket.destroy();
  }
}
