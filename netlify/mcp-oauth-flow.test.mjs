// The connect page from end to end, with a stand-in for Supabase behind fetch.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

Object.assign(process.env, {
  SUPABASE_URL: "https://p.example.invalid", SUPABASE_SERVICE_ROLE_KEY: "service-test", SUPABASE_ANON_KEY: "anon-test",
  OAUTH_SEND_FLOOR_MS: "60", MCP_REDIRECT_URIS: "",
});
const { default: handler, unseal, parkedTokenSecret } = await import("./functions/mcp-oauth.mjs");

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const sha = (s) => createHash("sha256").update(s).digest("hex");
const KNOWN = { id: "user-1", email: "client@example.invalid" };

let db, down, mailMs = 0;
function reset() {
  down = null;
  db = {
    clients: [{ id: "client-1", tenant_id: "t1", client_user_id: "user-1", status: "active" }],
    tenant_config: [{ tenant_id: "t1", mode: "coached", app_name: "Secret Studio" }],
    connector_tokens: [], oauth_codes: [], asked: [],
  };
}
globalThis.fetch = async (url, o = {}) => {
  const u = new URL(url); const method = o.method || "GET";
  const R = (b, s = 200) => new Response(s === 204 ? null : JSON.stringify(b), { status: s });
  if (u.pathname === "/auth/v1/otp") {
    const { email } = JSON.parse(o.body); db.asked.push(email);
    if (email === KNOWN.email && mailMs) await new Promise((r) => setTimeout(r, mailMs));
    return email === KNOWN.email ? R({}) : R({ msg: "Signups not allowed for otp" }, 422);
  }
  if (u.pathname === "/auth/v1/verify") {
    const b = JSON.parse(o.body);
    return b.email === KNOWN.email && b.token === "123456" ? R({ user: KNOWN }) : R({}, 403);
  }
  const table = u.pathname.replace("/rest/v1/", "");
  if (down === `${method} ${table}`) return R({}, 500);
  if (method === "POST") { db[table].push(JSON.parse(o.body)); return R(null, 201); }
  const match = (r) => [...u.searchParams].every(([k, v]) => {
    if (["select", "limit"].includes(k)) return true;
    const [op, ...rest] = v.split("."); const val = rest.join(".");
    return op === "eq" ? String(r[k]) === val : op === "neq" ? String(r[k]) !== val : op === "lt" ? r[k] < val : false;
  });
  const hit = db[table].filter(match);
  if (method === "DELETE") db[table] = db[table].filter((r) => !match(r));
  return R(hit);
};

const base = { redirect_uri: CLAUDE, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "st" };
const get = (q) => handler(new Request("https://app.example.invalid/oauth/authorize?" + new URLSearchParams(q)));
const post = (path, f) => handler(new Request("https://app.example.invalid" + path, { method: "POST", body: new URLSearchParams(f).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }));
const step = (f) => post("/oauth/authorize", { ...base, ...f });
const ticketOf = (html) => /name="ticket" value="([^"]+)"/.exec(html)?.[1];
const exchange = (code, over = {}) => post("/oauth/token", { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE, ...over });

async function connect() {
  const html = await (await step({ step: "verify", email: KNOWN.email, code: "123456" })).text();
  const r = await step({ step: "choose", ticket: ticketOf(html), choice: "client-1:read" });
  return { r, html, code: new URL(r.headers.get("location")).searchParams.get("code") };
}

test("a link pointing at a stranger's address is refused at every step, and no code is made", async () => {
  reset();
  const evil = "https://evil.example.invalid/cb";
  const page = await (await get({ ...base, redirect_uri: evil })).text();
  assert.match(page, /can't be used/); assert.match(page, /evil\.example\.invalid/);
  const ticket = ticketOf(await (await step({ step: "verify", email: KNOWN.email, code: "123456" })).text());
  db.connector_tokens.push({ token_hash: sha("coach_mcp_x"), revoked_at: null, id: 1 });
  for (const f of [{ step: "send", email: KNOWN.email }, { step: "verify", email: KNOWN.email, code: "123456" },
    { step: "choose", ticket, choice: "client-1:read" }, { step: "paste", connector_token: "coach_mcp_x" }]) {
    const r = await step({ ...f, redirect_uri: evil });
    assert.equal(r.headers.get("location"), null);
    assert.match(await r.text(), /can't be used/);
  }
  assert.equal(db.oauth_codes.length, 0);
  const reg = await handler(new Request("https://app.example.invalid/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [evil] }) }));
  assert.equal(reg.status, 400);
});

test("a known and an unknown email get the same page, in no less than the minimum time", async () => {
  reset();
  const ask = async (email) => {
    const t = Date.now(); const r = await step({ step: "send", email });
    return { ms: Date.now() - t, status: r.status, html: (await r.text()).replaceAll(email, "EMAIL") };
  };
  const a = await ask(KNOWN.email), b = await ask("stranger@example.invalid");
  assert.equal(a.html, b.html); assert.equal(a.status, b.status);
  assert.ok(a.ms >= 55 && b.ms >= 55, `${a.ms} ${b.ms}`);
  assert.doesNotMatch(a.html, /Secret Studio|client-1/);
  assert.equal(db.asked.length, 2);
  const t0 = Date.now(); await step({ step: "verify", email: "stranger@example.invalid", code: "999999" }); assert.ok(Date.now() - t0 >= 55);
  const wrong = async (email) => (await (await step({ step: "verify", email, code: "999999" })).text()).replaceAll(email, "EMAIL");
  assert.equal(await wrong(KNOWN.email), await wrong("stranger@example.invalid"));
});

test("the whole connection works and names where the access goes", async () => {
  reset();
  const { r, html, code } = await connect();
  assert.match(html, /claude\.ai/);
  assert.equal(r.status, 302); assert.ok(r.headers.get("location").startsWith(CLAUDE + "?"));
  const t = await (await exchange(code)).json();
  assert.equal(sha(t.access_token), db.connector_tokens[0].token_hash);
  assert.equal(db.connector_tokens[0].created_by, "user-1"); assert.equal(db.connector_tokens[0].scope, "read");
});

test("the code table holds neither the code nor the token", async () => {
  reset();
  const { code } = await connect();
  const stored = JSON.stringify(db.oauth_codes);
  assert.ok(!stored.includes(code)); assert.ok(!stored.includes("coach_mcp_"));
  const row = db.oauth_codes[0];
  assert.match(await unseal(parkedTokenSecret(code), row.connector_token), /^coach_mcp_/);
  // Someone who can read the row has the hash. It must not open the token, as text or as a raw key.
  await assert.rejects(unseal(row.code, row.connector_token));
  const blob = Buffer.from(row.connector_token, "base64url");
  const key = await crypto.subtle.importKey("raw", Buffer.from(row.code, "hex"), { name: "AES-GCM" }, false, ["decrypt"]);
  await assert.rejects(crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.subarray(0, 12) }, key, blob.subarray(12)));
});

test("a code works once, even for two requests at the same moment", async () => {
  reset();
  const { code } = await connect();
  const got = await Promise.all([exchange(code), exchange(code)]);
  assert.deepEqual(got.map((r) => r.status).sort(), [200, 400]);
  assert.equal((await exchange(code)).status, 400);
});

test("a code is refused with the wrong verifier, address or when the store is down", async () => {
  for (const over of [{ code_verifier: "wrong" }, { redirect_uri: "https://claude.com/api/mcp/auth_callback" }]) {
    reset(); const { code } = await connect();
    assert.equal((await exchange(code, over)).status, 400);
    assert.equal((await exchange(code)).status, 400, "a failed try still burns it");
  }
  reset(); const { code } = await connect(); down = "DELETE oauth_codes";
  assert.equal((await exchange(code)).status, 503);
});

test("the signed-in step cannot be forged, moved to another request, or used for another person", async () => {
  reset();
  const ticket = ticketOf(await (await step({ step: "verify", email: KNOWN.email, code: "123456" })).text());
  db.clients.push({ id: "client-2", tenant_id: "t1", client_user_id: "user-2", status: "active" });
  for (const f of [{ ticket: "AAAA" }, { ticket: "" }, { ticket: ticket.slice(0, -4) + "AAAA" }, { ticket, code_challenge: "other" }, { ticket, state: "other" }, { ticket, client_id: "other" },
    { ticket, redirect_uri: "http://localhost:1/cb" }, { ticket, choice: "client-2:read" }, { ticket, choice: "client-1:owner" }]) {
    const r = await step({ step: "choose", choice: "client-1:read", ...f });
    assert.equal(r.headers.get("location"), null, JSON.stringify(f));
  }
  assert.equal(db.connector_tokens.length, 0);
});

test("the page cannot be framed, and only PKCE S256 is taken", async () => {
  reset();
  const r = await get(base);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  const plain = await step({ step: "verify", email: KNOWN.email, code: "123456", code_challenge_method: "plain" });
  assert.match(await plain.text(), /S256 is required/);
});

test("a slow mail server does not show who has an account", async () => {
  reset(); mailMs = 600; const later = [];
  const ask = async (email) => {
    const t = Date.now();
    await handler(new Request("https://app.example.invalid/oauth/authorize", { method: "POST", body: new URLSearchParams({ ...base, step: "send", email }).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }), { waitUntil: (p) => later.push(p) });
    return Date.now() - t;
  };
  const known = await ask(KNOWN.email), stranger = await ask("stranger@example.invalid");
  mailMs = 0; await Promise.all(later);
  assert.ok(known < 400 && stranger >= 55, `${known} ${stranger}`);
  assert.equal(later.length, 2);
});
