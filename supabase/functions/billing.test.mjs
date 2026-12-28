// The paid doors: license redemption, the daily hosting check, and the Stripe webhook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb, load } from "./_shared/testkit.mjs";
import * as grace from "./license-reconcile/grace.ts";

// grace.ts reads the platform name through Deno.env.
globalThis.Deno ??= { env: { get: () => undefined } };

const DAY = 86400000;
const PRICE = "price_license";
const session = (id, sub, over = {}) => ({
  id, status: "complete", payment_status: "paid", customer: "cus_1", subscription: sub,
  metadata: { user_id: "coach-1" }, line_items: { data: [{ price: { id: PRICE } }] }, ...over,
});

function provision({ tenant = {}, profile, sessions = {}, subs = {}, fail } = {}) {
  const db = fakeDb({
    profiles: profile === null ? [] : [{ user_id: "coach-1", tenant_id: "t1", role: "coach", ...profile }],
    tenants: [{ id: "t1", slug: "one", status: "suspended", coach_user_id: "coach-1", license_stripe_ref: "cs_old", subscription_id: "sub_old", ...tenant }],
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
  const { status, body } = await k.post("cs_old");
  assert.equal(status, 409, "an error status, so the page does not say the app is live");
  assert.match(body.error, /already used/);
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
  const other = provision({ tenant: { coach_user_id: "coach-2" }, sessions: { cs_new: session("cs_new", "sub_new") }, subs: { sub_new: "active" } });
  assert.equal((await other.post("cs_new")).status, 403, "a coach profile that is not this account's coach");
  assert.equal(other.tenant.status, "suspended");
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

function reconcile({ status, stage, days, lastNotice = null, noEmail = false, sendTakes = 0 }) {
  const mail = [];
  const db = fakeDb({
    tenants: [{ id: "t1", slug: "one", coach_user_id: "coach-1", status, subscription_id: "sub_1", subscription_status: "canceled" }],
    tenant_payment_grace: [{
      tenant_id: "t1", stage, bad_status_since: new Date(Date.now() - days * DAY).toISOString(),
      last_notice_at: lastNotice === null ? null : new Date(Date.now() - lastNotice * DAY).toISOString(),
    }],
  }, { users: noEmail ? {} : { "coach-1": { email: "coach@example.invalid" } } });
  const { handler } = load("license-reconcile", {
    ...grace, STRIPE_KEY: "test-key", admin: () => db,
    Stripe: class { subscriptions = { retrieve: async () => ({ status: "canceled" }) }; },
    fetch: async (_u, o) => { await new Promise((ok) => setTimeout(ok, sendTakes)); mail.push(JSON.parse(o.body).subject); return new Response("{}"); },
  }, { CRON_SECRET: "s" });
  return { db, mail, run: () => handler(new Request("http://x/", { method: "POST", headers: { authorization: "Bearer s" } })) };
}

test("an active account on a finished notice clock is noticed again, not skipped forever", async () => {
  const k = reconcile({ status: "active", stage: 4, days: 40 });
  await k.run();
  const row = k.db.tables.tenant_payment_grace[0];
  assert.equal(row.stage, 1, "clock restarted at the first notice");
  assert.ok(Date.now() - new Date(row.bad_status_since) < DAY);
  assert.equal(k.mail.length, 1);
  assert.equal(k.db.tables.tenants[0].status, "active", "never suspended without its notices");
  row.stage = 3; row.bad_status_since = new Date(Date.now() - 11 * DAY).toISOString();
  row.last_notice_at = new Date(Date.now() - 3 * DAY).toISOString();
  await k.run();
  assert.equal(k.db.tables.tenants[0].status, "suspended", "and suspended when the new clock runs out");
});

test("an account already suspended by a finished clock is left alone", async () => {
  const k = reconcile({ status: "suspended", stage: 4, days: 40 });
  await k.run();
  assert.equal(k.mail.length, 0);
  assert.equal(k.db.tables.tenant_payment_grace[0].stage, 4);
});

test("late notices are sent one at a time, each with its wait, and never skipped", async () => {
  // Email was down for 11 days: no notice ever went out.
  const k = reconcile({ status: "active", stage: 0, days: 11 });
  const row = k.db.tables.tenant_payment_grace[0], tenant = k.db.tables.tenants[0];
  const seen = [];
  for (let day = 0; day <= 12 && tenant.status === "active"; day++) {
    await k.run();
    seen.push(row.stage);
    row.bad_status_since = new Date(new Date(row.bad_status_since) - DAY).toISOString();
    row.last_notice_at = new Date(new Date(row.last_notice_at) - DAY).toISOString();
  }
  assert.deepEqual(seen, [1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4]);
  assert.equal(k.mail.length, 4);
  assert.equal(tenant.status, "suspended");
});

test("on time, the notices still land on day 0, 3, 7 and 10", () => {
  let row = { stage: 0, bad_status_since: new Date(0).toISOString(), last_notice_at: null };
  const sent = {};
  for (let day = 0; day <= 12; day++) {
    const now = day * DAY, next = grace.nextGraceStage(row, now);
    if (next > row.stage) {
      sent[next] = day;
      assert.equal(grace.graceSuspendAt(row.bad_status_since, next, now).getTime(), 10 * DAY, "every notice names day 10");
      // the stamp lands a few seconds after the run starts
      row = { ...row, stage: next, last_notice_at: new Date(now + 5000).toISOString() };
    }
  }
  assert.deepEqual(sent, { 1: 0, 2: 3, 3: 7, 4: 10 });
});

test("the pause never comes before the date printed in the final notice", () => {
  const utcDate = (t) => new Date(t).toISOString().slice(0, 10);
  // the lapse at 6 PM; every quarter hour for the final notice, every hour for the runs after it
  const since = 0.75 * DAY;
  for (let sentAt = since + 7 * DAY; sentAt < since + 9 * DAY; sentAt += DAY / 96) {
    const row = { stage: 3, bad_status_since: new Date(since).toISOString(), last_notice_at: new Date(sentAt).toISOString() };
    const printed = utcDate(grace.graceSuspendAt(row.bad_status_since, 3, sentAt).getTime());
    let at = sentAt;
    while (grace.nextGraceStage(row, at) !== 4) at += DAY / 24;
    assert.equal(utcDate(at), printed, `notice sent ${new Date(sentAt).toISOString()}`);
    assert.ok(at - since >= 10 * DAY, "and never before ten full days");
  }
});

test("a slow send does not move the stamp away from the date it printed", async () => {
  const k = reconcile({ status: "active", stage: 2, days: 8, lastNotice: 5, sendTakes: 60 });
  const before = Date.now();
  await k.run();
  const row = k.db.tables.tenant_payment_grace[0];
  assert.equal(row.stage, 3);
  assert.ok(new Date(row.last_notice_at) - before < 50, "stamped when the date was worked out, not when the mail finished");
});

test("a notice that cannot reach the coach does not count as a notice", async () => {
  const k = reconcile({ status: "active", stage: 3, days: 11, lastNotice: 4, noEmail: true });
  await k.run();
  assert.equal(k.db.tables.tenants[0].status, "active");
  assert.equal(k.db.tables.tenant_payment_grace[0].stage, 3);
  assert.equal(k.mail.length, 0);
});

function webhook({ env = { STRIPE_WEBHOOK_SECRET: "w" }, event, gate = { ok: true, email: "a@example.invalid", tier: "entry" }, provisionFails, badSignature, emailError = null } = {}) {
  const made = [];
  const { handler } = load("stripe-webhook", {
    STRIPE_KEY: "test-key", admin: () => ({}), tierForProduct: () => null, productIdOf: () => null,
    gateCoachingSession: () => gate,
    provisionCoachingClient: async (o) => { if (provisionFails) throw Error("db down"); made.push(o.sessionId); return { outcome: "created", email_error: emailError }; },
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

test("webhook asks for a retry when the mail service is down, not when it refused the mail", async () => {
  for (const [emailError, want] of [["Resend 503: x", 500], ["Resend 429: x", 500], ["Resend 422: x", 200], ["Resend 409: x", 200], [null, 200]]) {
    assert.equal(await webhook({ event: ev("checkout.session.async_payment_succeeded"), emailError }).post(), want, String(emailError));
  }
});
