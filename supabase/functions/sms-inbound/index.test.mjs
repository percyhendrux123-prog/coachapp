import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb, load } from "../_shared/testkit.mjs";
import { sameSignature, twilioSignature } from "./signature.ts";

const ENV = { SUPABASE_URL: "https://p.example.invalid", SUPABASE_SERVICE_ROLE_KEY: "k", TWILIO_AUTH_TOKEN: "tok" };
const URL_ = "https://p.example.invalid/functions/v1/sms-inbound";
const PHONE = "+15550100";

function kit({ env = ENV, fail } = {}) {
  const db = fakeDb({
    clients: [
      { id: "c1", tenant_id: "t1", phone_e164: PHONE, notif_channels: { sms: true, push: true }, sms_consent_at: "2026-01-01" },
      { id: "c2", tenant_id: "t2", phone_e164: PHONE, notif_channels: { sms: true } },
      { id: "c3", tenant_id: "t1", phone_e164: "+15550111", notif_channels: { sms: true } },
    ],
    tenant_config: [{ tenant_id: "t1", app_name: "Fit & <Co>" }],
  }, { fail });
  const { handler } = load("sms-inbound", {
    createClient: () => db, notificationAppName: (n) => n || "Coach App", sameSignature, twilioSignature,
  }, env);
  const send = async (fields, { signature, url = URL_ } = {}) => {
    const body = new URLSearchParams(fields);
    const sig = signature ?? await twilioSignature("tok", url, [...body.entries()]);
    const r = await handler(new Request("http://x/", { method: "POST", body, headers: { "x-twilio-signature": sig } }));
    return { status: r.status, text: await r.text() };
  };
  return { db, send, sms: () => db.tables.clients.map((c) => c.notif_channels.sms) };
}

test("the signature matches the vector in Twilio's own library tests", async () => {
  const sig = await twilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2", [
    ["To", "+18005551212"], ["CallSid", "CA1234567890ABCDE"], ["Caller", "+14158675309"], ["Digits", "1234"], ["From", "+14158675309"],
  ]);
  assert.equal(sig, "RSOYDt4T1cUTdK1PDd93/VVr8B8=");
});

test("a signed STOP opts out every row with that number and nobody else", async () => {
  const k = kit();
  const r = await k.send({ From: PHONE, Body: " stop " });
  assert.equal(r.status, 200);
  assert.match(r.text, /unsubscribed/);
  assert.match(r.text, /Fit &amp; &lt;Co&gt;/);
  assert.deepEqual(k.sms(), [false, false, true]);
  assert.equal(k.db.tables.clients[0].sms_consent_at, "2026-01-01");
  assert.ok(k.db.tables.clients[1].sms_opted_out_at);
  assert.equal(k.db.tables.consent_events.length, 2);
});

test("a forged, missing or replayed-elsewhere signature changes nothing", async () => {
  for (const o of [{ signature: "" }, { signature: "AAAAAAAAAAAAAAAAAAAAAAAAAAA=" }, { url: "https://other.example.invalid/" }]) {
    const k = kit();
    assert.equal((await k.send({ From: PHONE, Body: "STOP" }, o)).status, 403);
    assert.deepEqual(k.sms(), [true, true, true]);
  }
});

test("no carrier token set: refuses and writes nothing", async () => {
  const k = kit({ env: { ...ENV, TWILIO_AUTH_TOKEN: "" } });
  assert.equal((await k.send({ From: PHONE, Body: "STOP" })).status, 503);
  assert.deepEqual(k.sms(), [true, true, true]);
});

test("a save that fails is an error, never \"you are unsubscribed\"", async () => {
  for (const [op, table] of [["update", "clients"], ["insert", "consent_events"], ["select", "clients"]]) {
    const k = kit({ fail: (o, t) => (o === op && t === table ? "db down" : undefined) });
    const r = await k.send({ From: PHONE, Body: "STOP" });
    assert.equal(r.status, 500, `${op} ${table}`);
    assert.doesNotMatch(r.text, /unsubscribed/);
  }
});

test("a record whose number changed since it was read is not opted out", async () => {
  const k = kit(); const from = k.db.from;
  k.db.from = (table) => { const q = from(table), up = q.update; q.update = (p) => { k.db.tables.clients[1].phone_e164 = "+15550000000"; return up(p); }; return q; };
  await k.send({ From: PHONE, Body: "STOP" });
  assert.deepEqual(k.sms(), [false, true, true]);
  assert.deepEqual(k.db.tables.consent_events.map((e) => e.client_id), ["c1"], "and nothing is recorded for it");
});

test("START never switches texts back on", async () => {
  const k = kit();
  await k.send({ From: PHONE, Body: "STOP" });
  assert.equal((await k.send({ From: PHONE, Body: "START" })).status, 200);
  assert.deepEqual(k.sms(), [false, false, true]);
});

test("the deploy script installs it without the sign-in check a carrier cannot pass", async () => {
  const { listFunctions } = await import("../../../scripts/netlify-build.mjs");
  assert.ok(listFunctions().noVerify.includes("sms-inbound"));
});
