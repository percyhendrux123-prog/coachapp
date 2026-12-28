// The paid doors: license redemption, the daily hosting check, and the Stripe webhook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb, load } from "./_shared/testkit.mjs";
import * as grace from "./license-reconcile/grace.ts";

const DAY = 86400000;
const PRICE = "price_license";
const session = (id, sub, over = {}) => ({
  id, status: "complete", payment_status: "paid", customer: "cus_1", subscription: sub,
  metadata: { user_id: "coach-1" }, line_items: { data: [{ price: { id: PRICE } }] }, ...over,
});

function provision({ tenant = {}, profile, sessions = {}, subs = {}, fail } = {}) {
  const db = fakeDb({
    profiles: profile === null ? [] : [{ user_id: "coach-1", tenant_id: "t1", role: "coach", ...profile }],
    tenants: [{ id: "t1", slug: "one", status: "suspended", license_stripe_ref: "cs_old", subscription_id: "sub_old", ...tenant }],
    tenant_payment_grace: [{ tenant_id: "t1", stage: 4 }],
  }, { fail });
  const { handler } = load("license-provision", {
    WHITE_LABEL_LICENSE_PRICE: PRICE, STRIPE_KEY: "test-key", admin: () => db, callerUserId: async () => "coach-1",
    Stripe: class {
      checkout = { sessions: { retrieve: async (id) => { if (!sessions[id]) throw Error("none"); return sessions[id]; } } };
      subscriptions = { retrieve: async (id) => { if (!subs[id]) throw Error("stripe down"); return { id, status: subs[id] }; } };
    },
  });
  const post = async (session_id) => {
    const r = await handler(new Request("http://x/", { method: "POST", body: JSON.stringify({ session_id }) }));
    return { status: r.status, body: await r.json() };
  };
  return { db, post, tenant: db.tables.tenants[0] };
}

test("a suspended coach cannot get back in with the checkout they already used", async () => {
  const k = provision({ sessions: { cs_old: session("cs_old", "sub_old") }, subs: { sub_old: "canceled" } });
  const { body } = await k.post("cs_old");
  assert.match(body.reactivation_error, /already used/);
  assert.equal(k.tenant.status, "suspended");
});

test("nor with that checkout while its subscription still looks live, nor an older one of theirs", async () => {
  let k = provision({ sessions: { cs_old: session("cs_old", "sub_old") }, subs: { sub_old: "active" } });
  assert.match((await k.post("cs_old")).body.reactivation_error, /already used/);
  k = provision({ sessions: { cs_older: session("cs_older", "sub_older") }, subs: { sub_older: "canceled" } });
  assert.match((await k.post("cs_older")).body.reactivation_error, /not active/);
  assert.equal(k.tenant.status, "suspended");
});

test("every doubtful payment keeps the account suspended", async () => {
  for (const [subs, sub, want] of [
    [{ sub_new: "past_due" }, "sub_new", /not active/], [{ sub_new: "incomplete" }, "sub_new", /not active/],
    [{ sub_new: "unpaid" }, "sub_new", /not active/], [{}, "sub_new", /could not check/], [{}, null, /no subscription/],
  ]) {
    const k = provision({ sessions: { cs_new: session("cs_new", sub) }, subs });
    assert.match((await k.post("cs_new")).body.reactivation_error, want);
    assert.equal(k.tenant.status, "suspended");
  }
});

test("a client of the tenant cannot reactivate it", async () => {
  const k = provision({ profile: { role: "client" }, sessions: { cs_new: session("cs_new", "sub_new") }, subs: { sub_new: "active" } });
  assert.match((await k.post("cs_new")).body.reactivation_error, /only the coach/);
  assert.equal(k.tenant.status, "suspended");
});

test("a new live subscription does bring the coach back, with a clean notice clock", async () => {
  for (const status of ["active", "trialing"]) {
    const k = provision({ sessions: { cs_new: session("cs_new", "sub_new") }, subs: { sub_new: status } });
    assert.equal((await k.post("cs_new")).body.reactivated, true);
    assert.equal(k.tenant.status, "active");
    assert.equal(k.tenant.subscription_id, "sub_new");
    assert.equal(k.db.tables.tenant_payment_grace.length, 0);
  }
});

test("a first purchase needs a live subscription too, and a Stripe fault asks for a retry", async () => {
  const s = { cs_new: session("cs_new", "sub_new") };
  let k = provision({ profile: null, sessions: s, subs: { sub_new: "canceled" } });
  assert.equal((await k.post("cs_new")).status, 402);
  k = provision({ profile: null, sessions: s });
  assert.equal((await k.post("cs_new")).status, 503);
  assert.equal(k.db.calls.some((c) => c.op === "rpc"), false);
  k = provision({ profile: null, sessions: s, subs: { sub_new: "active" } });
  assert.equal((await k.post("cs_new")).body.provisioned, true);
});

function reconcile({ status, stage, days }) {
  const mail = [];
  const db = fakeDb({
    tenants: [{ id: "t1", slug: "one", coach_user_id: "coach-1", status, subscription_id: "sub_1", subscription_status: "canceled" }],
    tenant_payment_grace: [{ tenant_id: "t1", stage, bad_status_since: new Date(Date.now() - days * DAY).toISOString() }],
  }, { users: { "coach-1": { email: "coach@example.invalid" } } });
  const { handler } = load("license-reconcile", {
    ...grace, STRIPE_KEY: "test-key", admin: () => db,
    Stripe: class { subscriptions = { retrieve: async () => ({ status: "canceled" }) }; },
    fetch: async (_u, o) => { mail.push(JSON.parse(o.body).subject); return new Response("{}"); },
  }, { CRON_SECRET: "s" });
  return { db, mail, run: () => handler(new Request("http://x/", { method: "POST", headers: { authorization: "Bearer s" } })) };
}

test("an active account on a finished notice clock is noticed again, not skipped forever", async () => {
  Deno_env();
  const k = reconcile({ status: "active", stage: 4, days: 40 });
  await k.run();
  const row = k.db.tables.tenant_payment_grace[0];
  assert.equal(row.stage, 1, "clock restarted at the first notice");
  assert.ok(Date.now() - new Date(row.bad_status_since) < DAY);
  assert.equal(k.mail.length, 1);
  assert.equal(k.db.tables.tenants[0].status, "active", "never suspended without its notices");
  row.stage = 3; row.bad_status_since = new Date(Date.now() - 11 * DAY).toISOString();
  await k.run();
  assert.equal(k.db.tables.tenants[0].status, "suspended", "and suspended when the new clock runs out");
});

test("an account already suspended by a finished clock is left alone", async () => {
  Deno_env();
  const k = reconcile({ status: "suspended", stage: 4, days: 40 });
  await k.run();
  assert.equal(k.mail.length, 0);
  assert.equal(k.db.tables.tenant_payment_grace[0].stage, 4);
});
// grace.ts reads the platform name through Deno.env.
function Deno_env() { globalThis.Deno ??= { env: { get: () => undefined } }; }

function webhook({ env = { STRIPE_WEBHOOK_SECRET: "w" }, event, gate = { ok: true, email: "a@example.invalid", tier: "entry" }, provisionFails, badSignature } = {}) {
  const made = [];
  const { handler } = load("stripe-webhook", {
    STRIPE_KEY: "test-key", admin: () => ({}), tierForProduct: () => null, productIdOf: () => null,
    gateCoachingSession: () => gate,
    provisionCoachingClient: async (o) => { if (provisionFails) throw Error("db down"); made.push(o.sessionId); return { outcome: "created" }; },
    Stripe: class {
      static createSubtleCryptoProvider() { return {}; }
      webhooks = { constructEventAsync: async () => { if (badSignature) throw Error("bad"); return event; } };
      checkout = { sessions: { retrieve: async (id) => ({ id }) } };
    },
  }, env);
  return { made, post: async () => (await handler(new Request("http://x/", { method: "POST", body: "{}" }))).status };
}
const ev = (type) => ({ type, data: { object: { id: "cs_1" } } });

test("webhook without a signing secret answers 503 so Stripe keeps retrying", async () => {
  const k = webhook({ env: {}, event: ev("checkout.session.completed") });
  assert.equal(await k.post(), 503);
  assert.deepEqual(k.made, []);
});

test("webhook sets up a card payment and a bank payment that clears later", async () => {
  for (const type of ["checkout.session.completed", "checkout.session.async_payment_succeeded"]) {
    const k = webhook({ event: ev(type) });
    assert.equal(await k.post(), 200);
    assert.deepEqual(k.made, ["cs_1"], type);
  }
});

test("webhook refuses a bad signature, ignores other events, and retries on a failed save", async () => {
  let k = webhook({ badSignature: true });
  assert.equal(await k.post(), 400);
  k = webhook({ event: ev("invoice.paid") });
  assert.equal(await k.post(), 200);
  assert.deepEqual(k.made, []);
  k = webhook({ event: ev("checkout.session.completed"), gate: { ok: false, reason: "payment not completed" } });
  assert.equal(await k.post(), 200);
  assert.deepEqual(k.made, []);
  k = webhook({ event: ev("checkout.session.completed"), provisionFails: true });
  assert.equal(await k.post(), 500);
});
