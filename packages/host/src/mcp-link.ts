/** Messages on the MessagePort that main wires between host and mcp. */
export type HostToMcp = { readonly type: "session.add"; readonly sessionId: string; readonly token: string };
export type McpToHost = { readonly type: "session.added"; readonly sessionId: string };
