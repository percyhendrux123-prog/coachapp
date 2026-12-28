// Where the connect page may send a sign-in code. A code goes to whatever address the link
// names, so an unknown address means a stranger's link plus the client's own sign-in hands
// the stranger that client's access. Only the AI apps' published callback addresses and the
// person's own computer are accepted.
//
// More addresses: MCP_REDIRECT_URIS, comma-separated, matched exactly.
//
// KEEP IN STEP: netlify/lib/oauthRedirects.mjs and supabase/functions/_shared/oauthRedirects.ts
// hold the same rules (two hosts, no shared bundle). netlify/oauth-redirects.test.mjs runs one
// table through both.
const KNOWN = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://grok.com/connectors-oauth-exchange-code/", // docs.x.com/x-ads-api/mcp, "Grok Bot"
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
];
const CHATGPT_PER_CONNECTOR = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function redirectAllowed(uri: unknown, extra: string = ""): boolean {
  if (typeof uri !== "string" || !uri || uri.length > 500 || /[\s\\\u0000-\u001f\u007f]/.test(uri)) return false;
  if (KNOWN.includes(uri) || CHATGPT_PER_CONNECTOR.test(uri)) return true;
  if (extra.split(",").map((s) => s.trim()).filter(Boolean).includes(uri)) return true;
  let u;
  try { u = new URL(uri); } catch { return false; }
  // The person's own machine (Claude Code, Codex, Cursor desktop, MCP Inspector): any port.
  return u.protocol === "http:" && LOOPBACK.has(u.hostname) && !u.username && !u.password && !u.hash;
}

// The name shown on the page, so the person can see where their access is about to go.
export function redirectLabel(uri: string): string {
  let u;
  try { u = new URL(uri); } catch { return "an unknown address"; }
  if (LOOPBACK.has(u.hostname)) return "an app on this computer";
  if (u.protocol === "cursor:") return "Cursor on this computer";
  return u.host;
}
