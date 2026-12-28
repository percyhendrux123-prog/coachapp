// One table through both copies of the redirect rules (Netlify and Supabase).
import test from "node:test";
import assert from "node:assert/strict";
import * as netlify from "./lib/oauthRedirects.mjs";
import * as supabase from "../supabase/functions/_shared/oauthRedirects.ts";

const EXTRA = "https://grok.example.invalid/callback, https://two.example.invalid/cb";
const YES = [
  "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/abc_123-X",
  "https://grok.com/connectors-oauth-exchange-code/", "https://www.cursor.com/agents/mcp/oauth/callback", "cursor://anysphere.cursor-mcp/oauth/callback",
  "http://localhost:8787/callback", "http://127.0.0.1:33418/", "http://[::1]:9/cb", "http://localhost/callback",
  "https://grok.example.invalid/callback", "https://two.example.invalid/cb",
];
const NO = [
  "", null, undefined, 7, {}, "https://evil.example.invalid/", "https://claude.ai.evil.example.invalid/api/mcp/auth_callback",
  "https://claude.ai/api/mcp/auth_callback/../../x", "https://claude.ai/api/mcp/auth_callback?next=https://evil.example.invalid",
  "https://claude.ai@evil.example.invalid/api/mcp/auth_callback", "https://CLAUDE.ai.evil.example.invalid",
  "https://chatgpt.com/connector/oauth/", "https://chatgpt.com/connector/oauth/a/b", "https://chatgpt.com/connector/oauth/a?x=1",
  "http://localhost.evil.example.invalid/", "http://localhost@evil.example.invalid/", "http://user:pw@localhost/", "http://127.0.0.1.evil.example.invalid/",
  "http://localhost:80\\@evil.example.invalid/", "http://localhost/#frag", "https://localhost/callback", "http://169.254.169.254/",
  "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", " https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback\n",
  "https://grok.com/connectors-oauth-exchange-code", "https://grok.com/connectors-oauth-exchange-code/x", "https://grok.com/", "https://evil.grok.com/connectors-oauth-exchange-code/",
  "https://grok.example.invalid/callback2", "https://grok.example.invalid/", "http://localhost/" + "a".repeat(600),
];

test("both copies accept known AI apps, the person's own computer and configured extras, and nothing else", () => {
  for (const m of [netlify, supabase]) {
    for (const u of YES) assert.equal(m.redirectAllowed(u, EXTRA), true, String(u));
    for (const u of NO) assert.equal(m.redirectAllowed(u, EXTRA), false, String(u));
    assert.equal(m.redirectAllowed("https://grok.example.invalid/callback"), false, "extras are off unless set");
  }
});

test("both copies name the destination the same way", () => {
  for (const u of [...YES, "https://evil.example.invalid/x", "nonsense"]) assert.equal(netlify.redirectLabel(u), supabase.redirectLabel(u));
  assert.equal(netlify.redirectLabel("https://claude.ai@evil.example.invalid/"), "evil.example.invalid");
});
