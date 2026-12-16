// Throwaway stub: read-only chaosland MCP server with fixed fake data.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { appendFileSync } from "node:fs";

export const HOLDINGS = [
  { ticker: "AAPL", qty: 120, price: 230.5, market_value: 27660.0, currency: "USD" },
  { ticker: "NVDA", qty: 200, price: 145.2, market_value: 29040.0, currency: "USD" },
  { ticker: "MSFT", qty: 50, price: 440.0, market_value: 22000.0, currency: "USD" },
];
export const DAILY_CHANGE = {
  as_of: "2026-12-15", prev: "2026-12-14", currency: "USD",
  positions: [
    { ticker: "AAPL", prev_market_value: 28200.0, market_value: 27660.0, change: -540.0, change_pct: -1.91 },
    { ticker: "NVDA", prev_market_value: 27800.0, market_value: 29040.0, change: 1240.0, change_pct: 4.46 },
    { ticker: "MSFT", prev_market_value: 21800.0, market_value: 22000.0, change: 200.0, change_pct: 0.92 },
  ],
  total: { prev_market_value: 77800.0, market_value: 78700.0, change: 900.0, change_pct: 1.16 },
};

const log = (name) => process.env.STUB_CALL_LOG && appendFileSync(process.env.STUB_CALL_LOG, JSON.stringify({ t: Date.now(), tool: name }) + "\n");
const server = new McpServer({ name: "chaosland", version: "0.0.1" });
const ro = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
server.registerTool("get_holdings", { description: "Current portfolio holdings (read-only).", inputSchema: {}, annotations: ro },
  async () => { log("get_holdings"); return { content: [{ type: "text", text: JSON.stringify({ holdings: HOLDINGS }) }] }; });
server.registerTool("get_daily_change", { description: "Day-over-day change of each holding and the total (read-only).", inputSchema: {}, annotations: ro },
  async () => { log("get_daily_change"); return { content: [{ type: "text", text: JSON.stringify(DAILY_CHANGE) }] }; });
await server.connect(new StdioServerTransport());
