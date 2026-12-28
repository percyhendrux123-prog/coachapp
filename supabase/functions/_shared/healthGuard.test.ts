// Deno-only: deno test supabase/functions/_shared/healthGuard.test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { addYes, healthLosses, holdOwnYes, holdYesUnder, takenAway } from "./healthGuard.ts";

// deno-lint-ignore no-explicit-any
type Any = any;
// One table in memory: enough of the client to read the forms, and to save one only at the version that was read.
function memory(forms: Any[], onRead: (n: number) => void = () => {}) {
  const log: Any[] = []; let reads = 0;
  const db = { from: (table: string) => {
    const eq: Any = {}; let patch: Any = null, row: Any = null;
    const q: Any = {
      select: () => q, order: () => q, limit: () => q, eq: (k: string, v: Any) => { eq[k] = v; return q; },
      update: (p: Any) => { patch = p; return q; }, insert: (r: Any) => { row = { id: "log" + log.length, ...r }; log.push(row); return q; },
      single: () => Promise.resolve({ data: row, error: null }),
      then: (ok: Any) => {
        if (table === "connector_audit") { Object.assign(log.find((l) => l.id === eq.id), patch); return ok({ error: null }); }
        if (!patch) { const data = structuredClone(forms); onRead(++reads); return ok({ data, error: null }); }
        const hit = forms.filter((f) => f.id === eq.id && f.row_version === eq.xmin);
        hit.forEach((f) => Object.assign(f, patch, { row_version: f.row_version + "+" }));
        return ok({ data: hit, error: null });
      },
    };
    return q;
  } };
  return { db, log };
}
const form = (id: string, answers: Any, health_flags: Any = []) => ({ id, answers, health_flags, row_version: "1" });
const me = { id: "app", tenant_id: "t", client_id: "c" };
const yes = () => form("app", { parq_chest_pain: true, medications: "Lisinopril" }, ["parq_chest_pain", "medication_disclosed"]);

Deno.test("a client's yes saved underneath a newer form holds on that form, and is written down", async () => {
  const forms = [form("tool", { goal: "recomp", parq_chest_pain: false, sent_by: "connector" }), yes()];
  const { db, log } = memory(forms);
  await holdOwnYes(db, me);
  assertEquals([forms[0].answers, forms[0].health_flags], [{ goal: "recomp", parq_chest_pain: true, medications: "Lisinopril", sent_by: "connector" }, ["parq_chest_pain", "medication_disclosed"]]);
  assertEquals([log.length, log[0].summary.state, log[0].summary.before.parq_chest_pain, log[0].summary.after.parq_chest_pain, log[0].summary.after.medications], [1, "saved", false, true, "on file"]);
});

Deno.test("an edit that lands at the same moment is kept, not written over", async () => {
  const forms = [form("tool", { injuries: ["none"], sent_by: "connector" }), yes()];
  const { db, log } = memory(forms, (n) => { if (n === 1) Object.assign(forms[0], { answers: { injuries: ["knee"], sent_by: "connector" }, row_version: "2" }); });
  await holdOwnYes(db, me);
  assertEquals(forms[0].answers, { injuries: ["knee"], sent_by: "connector", parq_chest_pain: true, medications: "Lisinopril" });
  assertEquals(log.map((l) => l.summary.state), ["not_saved", "saved"]);
});

Deno.test("the usual case, their form is the latest, touches nothing", async () => {
  const forms = [yes(), form("old", { parq_dizziness: true }, ["parq_dizziness"])];
  const before = structuredClone(forms), { db, log } = memory(forms);
  await holdOwnYes(db, me);
  assertEquals([forms, log.length], [before, 0]);
});

Deno.test("a client's own newer form is never rewritten", async () => {
  const forms = [form("newer", { parq_chest_pain: false, legal_signature: "Made Up" }), yes()];
  const before = structuredClone(forms), { db, log } = memory(forms);
  await holdOwnYes(db, me);
  assertEquals([forms, log.length], [before, 0]);
  // nor worked around: an AI's no, over the client's newer no, over their older yes that lands late
  const three = [form("tool", { parq_chest_pain: false, sent_by: "connector" }), form("newer", { parq_chest_pain: false }), yes()];
  const was = structuredClone(three);
  await holdOwnYes(memory(three).db, me);
  assertEquals(three, was);
});

Deno.test("an AI's form takes on the yes right underneath it, and only that one", async () => {
  const mine = () => form("app", { parq_chest_pain: false, sent_by: "connector" });
  const forms = [mine(), form("client", { parq_dizziness: true }, ["parq_dizziness"]), form("old", { pregnant: true }, ["pregnancy"])];
  assertEquals(await holdYesUnder(memory(forms).db, me), ["parq_dizziness"]);
  assertEquals(forms[0].answers.pregnant, undefined, "the client's latest word is the one that counts");
  assertEquals(await holdYesUnder(memory([mine()]).db, me), []);
});

Deno.test("laying a yes on top only adds", () => {
  assertEquals(addYes({ answers: { pregnant: true, medications: "metformin" }, health_flags: ["pregnancy"] }, { answers: { pregnant: false, medications: "Lisinopril" }, health_flags: [] }),
    { answers: { pregnant: true, medications: "metformin; Lisinopril" }, health_flags: ["pregnancy", "medication_disclosed"] });
  assertEquals(addYes({ answers: {}, health_flags: [] }, { answers: {}, health_flags: null }).health_flags, null, "unreadable stays unreadable");
});

Deno.test("a plain none is not a medication, so replacing it takes nothing away", () => {
  assertEquals(healthLosses({ answers: { medications: "None." } }, {}), []);
  assertEquals(takenAway({ answers: { medications: "none" }, health_flags: [] }, { medications: "Lisinopril" }), []);
  assertEquals(healthLosses({ answers: { medications: "Lisinopril" } }, { medications: "none" }), ["medications"]);
  assertEquals(addYes({ answers: { medications: "none" }, health_flags: [] }, { answers: { medications: "Lisinopril" }, health_flags: [] }).answers.medications, "Lisinopril");
});
