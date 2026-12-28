// The intake form end to end, from the real index.ts, with a stand-in database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fakeDb, load } from "../_shared/testkit.mjs";

const src = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const real = {};
for (const [, spec] of src.matchAll(/from\s+"(\.[^"]+)"/g)) Object.assign(real, await import(new URL(spec, import.meta.url)));

const no = Object.fromEntries(real.missingParq({}).map((k) => [k, false]));
const answers = { goal: "maintain", equipment: "full_gym", experience: "beginner", days_per_week: 4, sex: "male", age: 35,
  height_cm: 178, weight_kg: 80, unit_pref: "metric", height_raw: "178", weight_raw: "80", injuries: [], ...no };
const AI = { ...answers, sent_by: "connector" };
const row = (id, over) => ({ id, tenant_id: "t1", client_id: "c1", token: id, status: "submitted", answers: {}, health_flags: [], xmin: "1", row_version: "1", ...over });

// Rows are newest first, the order the real query asks for.
function kit({ mode = "self_serve", under = [], fail } = {}) {
  const db = fakeDb({ intake_forms: [row("new", { status: "pending" }), ...under], clients: [{ id: "c1", tenant_id: "t1" }],
    tenant_config: [{ tenant_id: "t1", mode, program_approval_gate: mode !== "self_serve" }] }, { fail });
  const { handler } = load("intake-submit", { ...real, createClient: () => db });
  const send = async (a) => { const r = await handler(new Request("https://x.example.invalid", { method: "POST", body: JSON.stringify({ token: "new", answers: a }) })); return { status: r.status, body: await r.json() }; };
  return { db, send, built: () => db.calls.some((c) => c.op === "rpc"), form: db.tables.intake_forms[0], drafts: () => db.tables.program_drafts ?? [] };
}
const heart = (over = {}) => row("client", { answers: { ...answers, parq_chest_pain: true }, health_flags: ["parq_chest_pain"], ...over });

test("a clean form from an AI, with nothing underneath, is built as before", async () => {
  const k = kit(), r = await k.send(AI);
  assert.equal(r.body.status, "published"); assert.ok(k.built());
  assert.deepEqual(k.form.health_flags, [], "the not-checked mark is off");
});

test("an AI's no does not cover the yes the client just sent: it is held and nothing is built", async () => {
  const k = kit({ under: [heart()] }), r = await k.send(AI);
  assert.deepEqual([r.status, r.body.status, r.body.health_flags], [200, "needs_clearance", ["parq_chest_pain"]]);
  assert.deepEqual([k.form.answers.parq_chest_pain, k.form.health_flags], [true, ["parq_chest_pain"]]);
  assert.deepEqual(k.drafts().map((d) => [d.status, d.health_flags]), [["held_medical", ["parq_chest_pain"]]]);
  assert.ok(!k.built());
  const p = kit({ under: [heart({ answers: { ...answers, pregnant: true }, health_flags: ["pregnancy"] })] });
  assert.equal((await p.send(AI)).body.status, "blocked_health"); assert.equal(p.drafts().length, 0);
});

test("the same for a coached client: a held draft for the coach", async () => {
  const k = kit({ mode: "coached", under: [heart()] }), r = await k.send(AI);
  assert.equal(r.body.status, "held_medical");
  assert.deepEqual(k.drafts().map((d) => [d.status, d.health_flags]), [["held_medical", ["parq_chest_pain"]]]);
});

test("an AI's form with a yes of its own still takes on the other yes on file", async () => {
  const k = kit({ under: [heart({ answers: { ...answers, pregnant: true }, health_flags: ["pregnancy"] })] });
  const r = await k.send({ ...AI, parq_chest_pain: true });
  assert.equal(r.body.status, "blocked_health");
  assert.deepEqual([...k.form.health_flags].sort(), ["parq_chest_pain", "pregnancy"]);
});

// `during` runs as the AI's form is being saved, after the screen on file was read.
const racing = (during, failAfter = false) => {
  let saved = false; const box = {};
  box.k = kit({ fail: (op, table) => {
    if (table !== "intake_forms") return;
    if (op === "update" && !saved) { saved = true; during(box.k); } else if (saved && failAfter && op === "select") return "down";
  } });
  return box.k;
};

test("a yes the client sends while the AI's form is being saved still holds", async () => {
  const k = racing((x) => x.db.tables.intake_forms.push(heart()));
  const r = await k.send(AI);
  assert.deepEqual([r.body.status, k.form.answers.parq_chest_pain], ["needs_clearance", true]); assert.ok(!k.built());
});

test("if nobody can tell what is on file, nothing is saved; if it fails after, the form is left on hold", async () => {
  const k = kit({ under: [heart()], fail: (op, table) => (table === "intake_forms" && op === "select" && k.db.calls.length > 2 ? "down" : undefined) });
  assert.equal((await k.send(AI)).status, 503); assert.equal(k.form.status, "pending");
  const u = kit({ under: [heart({ health_flags: null })] });
  assert.equal((await u.send(AI)).status, 503); assert.equal(u.form.status, "pending");
  const late = racing((x) => x.db.tables.intake_forms.push(heart()), true);
  assert.equal((await late.send(AI)).status, 500);
  assert.deepEqual([late.form.status, late.form.health_flags], ["submitted", ["health_screen_not_checked"]]);
  const stuck = kit({ fail: (op, table) => (table === "intake_forms" && op === "update" && stuck.form.status === "submitted" ? "down" : undefined) });
  assert.equal((await stuck.send(AI)).status, 500);
  assert.deepEqual(stuck.form.health_flags, ["health_screen_not_checked"], "every later write failing still leaves it on hold");
  for (const x of [k, u, late, stuck]) { assert.ok(!x.built()); assert.equal(x.drafts().length, 0); }
});

test("an AI's form on top of one that was never checked stays on hold too", async () => {
  const first = () => row("ai-1", { answers: { ...AI, parq_chest_pain: true }, health_flags: ["parq_chest_pain", "health_screen_not_checked"] });
  const covered = heart({ answers: { ...answers, pregnant: true }, health_flags: ["pregnancy"] });
  const k = kit({ under: [first(), covered] });
  assert.equal((await k.send({ ...AI, parq_chest_pain: true })).status, 503); assert.equal(k.form.status, "pending");
  const race = racing((x) => x.db.tables.intake_forms.push(first(), covered));
  assert.equal((await race.send({ ...AI, parq_chest_pain: true })).status, 500);
  assert.ok(race.form.health_flags.includes("health_screen_not_checked")); assert.equal(race.drafts().length, 0);
  // two at once: a second one is already on top when this one looks underneath
  const beaten = racing((x) => x.db.tables.intake_forms.unshift(first()));
  assert.equal((await beaten.send(AI)).status, 500);
  const mine = beaten.db.tables.intake_forms.find((f) => f.id === "new");
  assert.deepEqual(mine.health_flags, ["health_screen_not_checked"]); assert.equal(beaten.drafts().length, 0);
  const own = kit({ under: [first(), covered] });
  assert.equal((await own.send(answers)).body.status, "published", "the person answering again themselves clears it");
});

test("the client's own form may say no", async () => {
  const k = kit({ under: [heart()] });
  assert.equal((await k.send(answers)).body.status, "published");
  assert.equal(k.form.answers.parq_chest_pain, false);
});

test("a form that did not save builds nothing", async () => {
  const k = kit({ fail: (op, table) => (op === "update" && table === "intake_forms" ? "down" : undefined) });
  assert.equal((await k.send(answers)).status, 503); assert.ok(!k.built());
});
