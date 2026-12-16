import { randomBytes, randomUUID } from "node:crypto";
import type { McpSession } from "./protocol.js";

/** Messages on the MessagePort that main wires between host and mcp. */
export type HostToMcp =
  | { readonly type: "session.add"; readonly sessionId: string; readonly token: string; readonly ttlMs?: number }
  | { readonly type: "session.remove"; readonly sessionId: string };

export type McpToHost =
  | { readonly type: "session.added"; readonly sessionId: string; readonly expiresAt: number }
  | { readonly type: "session.add_failed"; readonly sessionId: string; readonly message: string }
  | { readonly type: "session.removed"; readonly sessionId: string };

/** Control messages between Electron main and the host utilityProcess over parentPort. */
export type MainToHost =
  | { readonly type: "mcp.attach"; readonly url: string }
  | { readonly type: "session.open"; readonly requestId: string; readonly ttlMs?: number }
  | { readonly type: "session.cancel"; readonly requestId: string }
  | { readonly type: "session.close"; readonly requestId: string; readonly sessionId: string };

export type HostToMain =
  | { readonly type: "ready"; readonly socketPath: string }
  | { readonly type: "session.opened"; readonly requestId: string; readonly session: McpSession }
  | { readonly type: "session.closed"; readonly requestId: string; readonly sessionId: string }
  | { readonly type: "session.error"; readonly requestId: string; readonly message: string };

export type McpPortLike = {
  postMessage(message: HostToMcp): void;
};

export type SessionCoordinator = {
  attach(url: string, port: McpPortLike): void;
  isAttached(): boolean;
  handleMcpMessage(message: McpToHost): void;
  openSession(options?: {
    readonly requestId?: string;
    readonly ttlMs?: number;
    readonly timeoutMs?: number;
  }): Promise<McpSession>;
  cancelOpen(requestId: string): void;
  closeSession(sessionId: string, timeoutMs?: number): Promise<void>;
};

const MAX_TIMEOUT_MS = 2_147_483_647;

export function createSessionCoordinator(): SessionCoordinator {
  let link: { readonly url: string; readonly port: McpPortLike } | undefined;
  const pendingOpens = new Map<
    string,
    { readonly onAdded: (expiresAt: number) => void; readonly onFailed: (message: string) => void }
  >();
  const pendingCloses = new Map<string, () => void>();
  const inFlightByRequestId = new Map<string, { readonly sessionId: string; cancelled: boolean }>();
  const recentlyOpenedByRequestId = new Map<
    string,
    { readonly sessionId: string; readonly timer: ReturnType<typeof setTimeout> }
  >();

  return {
    attach(url, port) {
      link = { url, port };
    },
    isAttached() {
      return link !== undefined;
    },
    handleMcpMessage(message) {
      if (message.type === "session.added") {
        pendingOpens.get(message.sessionId)?.onAdded(message.expiresAt);
      } else if (message.type === "session.add_failed") {
        pendingOpens.get(message.sessionId)?.onFailed(message.message);
      } else if (message.type === "session.removed") {
        pendingCloses.get(message.sessionId)?.();
      }
    },
    openSession(options) {
      const activeLink = link;
      if (!activeLink) return Promise.reject(new Error("mcp is not running"));
      const timeoutMs = options?.timeoutMs ?? 5000;
      const requestId = options?.requestId;
      const sessionId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      const addMessage: HostToMcp =
        options?.ttlMs === undefined
          ? { type: "session.add", sessionId, token }
          : { type: "session.add", sessionId, token, ttlMs: options.ttlMs };

      if (requestId !== undefined) {
        inFlightByRequestId.set(requestId, { sessionId, cancelled: false });
      }

      return new Promise<McpSession>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingOpens.delete(sessionId);
          if (requestId !== undefined) inFlightByRequestId.delete(requestId);
          // Reclaim the session on MCP immediately so a late session.add cannot leave a ghost token.
          activeLink.port.postMessage({ type: "session.remove", sessionId } satisfies HostToMcp);
          reject(new Error("mcp did not confirm the session"));
        }, timeoutMs);

        pendingOpens.set(sessionId, {
          onAdded: (expiresAt) => {
            clearTimeout(timer);
            pendingOpens.delete(sessionId);
            if (requestId !== undefined) {
              const inFlight = inFlightByRequestId.get(requestId);
              inFlightByRequestId.delete(requestId);
              if (inFlight?.cancelled) {
                activeLink.port.postMessage({ type: "session.remove", sessionId } satisfies HostToMcp);
                reject(new Error("session open cancelled"));
                return;
              }
              const previous = recentlyOpenedByRequestId.get(requestId);
              if (previous) clearTimeout(previous.timer);
              const retentionMs = Math.min(Math.max(0, expiresAt - Date.now()), MAX_TIMEOUT_MS);
              if (retentionMs > 0) {
                const retentionTimer = setTimeout(() => {
                  recentlyOpenedByRequestId.delete(requestId);
                }, retentionMs);
                retentionTimer.unref?.();
                recentlyOpenedByRequestId.set(requestId, { sessionId, timer: retentionTimer });
              }
            }
            resolve({ sessionId, url: activeLink.url, token, expiresAt });
          },
          onFailed: (message) => {
            clearTimeout(timer);
            pendingOpens.delete(sessionId);
            if (requestId !== undefined) inFlightByRequestId.delete(requestId);
            reject(new Error(message));
          },
        });

        activeLink.port.postMessage(addMessage);
      });
    },
    cancelOpen(requestId) {
      const inFlight = inFlightByRequestId.get(requestId);
      if (inFlight) {
        inFlight.cancelled = true;
        return;
      }
      const completed = recentlyOpenedByRequestId.get(requestId);
      if (completed) {
        clearTimeout(completed.timer);
        recentlyOpenedByRequestId.delete(requestId);
        link?.port.postMessage({ type: "session.remove", sessionId: completed.sessionId } satisfies HostToMcp);
      }
    },
    closeSession(sessionId, timeoutMs = 5000) {
      const activeLink = link;
      if (!activeLink) return Promise.reject(new Error("mcp is not running"));
      for (const [reqId, entry] of recentlyOpenedByRequestId) {
        if (entry.sessionId === sessionId) {
          clearTimeout(entry.timer);
          recentlyOpenedByRequestId.delete(reqId);
        }
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCloses.delete(sessionId);
          reject(new Error("mcp did not confirm session removal"));
        }, timeoutMs);

        pendingCloses.set(sessionId, () => {
          clearTimeout(timer);
          pendingCloses.delete(sessionId);
          resolve();
        });

        activeLink.port.postMessage({ type: "session.remove", sessionId } satisfies HostToMcp);
      });
    },
  };
}
