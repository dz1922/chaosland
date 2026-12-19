// Plain-language guard for every piece of text an ordinary user can see. Kept dependency-free so both the
// protocol layer and the tests can use it.

export const P7_FORBIDDEN_UI_TERMS: readonly string[] = [
  "SQLite",
  "WAL",
  "JSON",
  "JSON-RPC",
  "MCP",
  "ACP",
  "CLI",
  "git",
  "GitHub",
  "Markdown",
  "SHA-256",
  "SHA256",
  "UUID",
  "API Key",
  "API key",
  "apiKey",
  "inode",
  "socket",
  "PID",
  "token",
  "frontmatter",
  "front matter",
  "utilityProcess",
  "IPC",
  "stdout",
  "stderr",
  "capture_id",
  "recorded_at",
  "note_revision",
  "fact:",
  "method:",
  "note://",
  "undefined",
  "null",
  "NaN",
  "[object Object]",
  "持久化",
  "套接字",
  "句柄",
];

export function findP7ForbiddenTerms(text: string): string[] {
  const hits: string[] = [];
  for (const term of P7_FORBIDDEN_UI_TERMS) {
    if (/^[\x20-\x7e]+$/.test(term)) {
      const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, "i");
      if (re.test(text)) hits.push(term);
    } else if (text.includes(term)) {
      hits.push(term);
    }
  }
  return hits;
}
