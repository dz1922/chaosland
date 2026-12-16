import { randomBytes, randomUUID } from "node:crypto";
import type { McpSession } from "./protocol.js";

/** Messages on the MessagePort that main wires between host and mcp. */
export type HostToMcp =
  | { readonly type: "session.add"; readonly sessionId: string; readonly token: string; readonly ttlMs?: number }
  | { readonly type: "session.remove"; readonly sessionId: string };

export type McpToHost =
  | { readonly type: "session.added"; readonly sessionId: string; readonly expiresAt: number }
  | { readonly type: "session.removed"; readonly sessionId: string };

/** Control messages between Electron main and the host utilityProcess over parentPort. */
export type MainToHost =
  | { readonly type: "mcp.attach"; readonly url: string }
  | { readonly type: "session.open"; readonly requestId: string; readonly ttlMs?: number }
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
  openSession(options?: { readonly ttlMs?: number; readonly timeoutMs?: number }): Promise<McpSession>;
  closeSession(sessionId: string, timeoutMs?: number): Promise<void>;
};

export function createSessionCoordinator(): SessionCoordinator {
  let link: { readonly url: string; readonly port: McpPortLike } | undefined;
  const pendingOpens = new Map<string, (expiresAt: number) => void>();
  const pendingCloses = new Map<string, () => void>();

  return {
    attach(url, port) {
      link = { url, port };
    },
    isAttached() {
      return link !== undefined;
    },
    handleMcpMessage(message) {
      if (message.type === "session.added") {
        pendingOpens.get(message.sessionId)?.(message.expiresAt);
      } else if (message.type === "session.removed") {
        pendingCloses.get(message.sessionId)?.();
      }
    },
    openSession(options) {
      const activeLink = link;
      if (!activeLink) return Promise.reject(new Error("mcp is not running"));
      const timeoutMs = options?.timeoutMs ?? 5000;
      const sessionId = randomUUID();
      const token = randomBytes(32).toString("base64url");
      const addMessage: HostToMcp =
        options?.ttlMs === undefined
          ? { type: "session.add", sessionId, token }
          : { type: "session.add", sessionId, token, ttlMs: options.ttlMs };

      return new Promise<McpSession>((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingOpens.delete(sessionId);
          // Reclaim the session on MCP immediately so a late session.add cannot leave a ghost token.
          activeLink.port.postMessage({ type: "session.remove", sessionId } satisfies HostToMcp);
          reject(new Error("mcp did not confirm the session"));
        }, timeoutMs);

        pendingOpens.set(sessionId, (expiresAt) => {
          clearTimeout(timer);
          pendingOpens.delete(sessionId);
          resolve({ sessionId, url: activeLink.url, token, expiresAt });
        });

        activeLink.port.postMessage(addMessage);
      });
    },
    closeSession(sessionId, timeoutMs = 5000) {
      const activeLink = link;
      if (!activeLink) return Promise.reject(new Error("mcp is not running"));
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
