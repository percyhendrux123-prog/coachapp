// The mcp function's own sign-in sub-paths, and signing of stored file paths, run from the
// real index.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fakeDb, load } from "../_shared/testkit.mjs";

// Give the function its real local modules; only the database client is a stand-in.
const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const real = {};
for (const [, spec] of src.matchAll(/from\s+"(\.[^"]+)"/g))
  if (!spec.endsWith("/challenge.ts") && !spec.endsWith("/workoutDay.ts") && !spec.endsWith("/owner.ts")) Object.assign(real, await import(new URL(spec, import.meta.url)));

const sha = (s) => createHash("sha256").update(s).digest("hex");
const TOKEN = "coach_mcp_test", CLAUDE = "https://claude.ai/api/mcp/auth_callback", VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const A = "11111111-1111-4111-8111-111111111111", B = "22222222-2222-4222-8222-222222222222";
const C = "33333333-3333-4333-8333-333333333333", ID = "44444444-4444-4444-8444-444444444444";

function kit(tables = {}) {
  const signed = [], removed = [];
  const db = fakeDb({ connector_tokens: [{ id: "tok", tenant_id: A, kind: "coach", client_id: null, scope: "read_write", revoked_at: null, created_by: "u", token_hash: sha(TOKEN) }],
    oauth_codes: [], clients: [{ id: C, tenant_id: A }], ...tables });
  db.storage = { from: () => ({
    createSignedUrls: async (paths) => { signed.push(...paths); return { data: paths.map((path) => ({ path, signedUrl: "https://signed.example.invalid" })), error: null }; },
    remove: async (paths) => { removed.push(...paths); return { error: null }; },
    getPublicUrl: (p) => ({ data: { publicUrl: p } }),
  }) };
  const { handler } = load("mcp", { ...real, admin: () => db, SUPABASE_URL: "https://p.example.invalid", SERVICE_KEY: "k",
    OWNER_TENANT_SLUG: "owner", closeDayCore: async () => ({}) });
  const base = "https://p.example.invalid/functions/v1/mcp";
  const form = (path, f) => handler(new Request(base + path, { method: "POST", body: new URLSearchParams(f).toString(), headers: { "content-type": "application/x-www-form-urlencoded" } }));
  const tool = async (name, args) => {
    const r = await handler(new Request(base, { method: "POST", headers: { "x-api-key": TOKEN }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
    return (await r.json()).result.content[0].text;
  };
  return { db, handler, form, tool, signed, removed, get: (q) => handler(new Request(base + "/authorize?" + new URLSearchParams(q))) };
}
const ask = { connector_token: TOKEN, redirect_uri: CLAUDE, code_challenge: CHALLENGE, state: "s" };

test("a pasted code is never sent to an address that is not a known AI app", async () => {
  const k = kit(); const evil = "https://evil.example.invalid/cb";
  assert.equal((await k.get({ ...ask, redirect_uri: evil })).status, 400);
  const r = await k.form("/authorize", { ...ask, redirect_uri: evil });
  assert.equal(r.status, 400); assert.equal(r.headers.get("location"), null);
  assert.equal(k.db.tables.oauth_codes.length, 0);
});

test("a known app gets a code that works exactly once", async () => {
  const k = kit();
  assert.match(await (await k.get(ask)).text(), /claude\.ai/);
  const r = await k.form("/authorize", ask);
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  assert.ok(!JSON.stringify(k.db.tables.oauth_codes).includes(code));
  const spend = () => k.form("/token", { grant_type: "authorization_code", code, code_verifier: VERIFIER, redirect_uri: CLAUDE });
  const got = await Promise.all([spend(), spend()]);
  assert.deepEqual(got.map((x) => x.status).sort(), [200, 400]);
  assert.equal((await got.find((x) => x.status === 200).json()).access_token, TOKEN);
});

test("registration takes a known app's address and refuses any other", async () => {
  const k = kit();
  const register = (redirect_uris) => k.handler(new Request("https://p.example.invalid/functions/v1/mcp/register", { method: "POST", body: JSON.stringify({ redirect_uris }) }));
  const ok = await register([CLAUDE]);
  assert.equal(ok.status, 201); assert.deepEqual((await ok.json()).redirect_uris, [CLAUDE]);
  assert.equal((await register([CLAUDE, "https://evil.example.invalid/cb"])).status, 400);
});

test("a row naming another tenant's file is not turned into a link", async () => {
  const own = `${A}/${C}/id/a.pdf`;
  const k = kit({ client_documents: [
    { id: "d1", tenant_id: A, client_id: C, storage_path: `${B}/x/id/passport.pdf` },
    { id: "d2", tenant_id: A, client_id: C, storage_path: `${A}/${C}/../${B}/x.pdf` }, { id: "d3", tenant_id: A, client_id: C, storage_path: own }] });
  const out = JSON.parse(await k.tool("list_client_documents", { client_id: C }));
  assert.deepEqual(k.signed, [own]);
  assert.deepEqual(out.documents.map((d) => Boolean(d.url)), [false, false, true]);
});

test("removing a slide that names another tenant's image deletes the row, not their image", async () => {
  const k = kit({ brief_slides: [{ id: ID, tenant_id: A, image_path: `${B}/logo.png` }] });
  assert.match(await k.tool("remove_brief_slide", { slide_id: ID }), /"image_file_removed": false/);
  assert.deepEqual(k.removed, []);
  const mine = kit({ brief_slides: [{ id: ID, tenant_id: A, image_path: `${A}/brief-slides/1.png` }] });
  await mine.tool("remove_brief_slide", { slide_id: ID });
  assert.deepEqual(mine.removed, [`${A}/brief-slides/1.png`]);
});
