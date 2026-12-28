// Deno-only: deno test --no-check --allow-all supabase/functions/mcp/healthAnswers.test.ts
// An AI connection and the health screen. Calls the REAL tool server, index.ts, over its own request
// handler. Only the network is fake: each database request is answered from `rows`, and recorded.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
Deno.env.set("SUPABASE_URL", "http://db.test");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "test-placeholder");
// deno-lint-ignore no-explicit-any
type Any = any;
let rows: Record<string, Any> = {};
let down = "";
let sent: { method: string; path: string; body: Any; q: URLSearchParams }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Any, init: Any = {}) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.hostname !== "db.test") return realFetch(input, init);
  const path = url.pathname.replace("/rest/v1/", "");
  const text = await req.text();
  if (req.method !== "GET") sent.push({ method: req.method, path, body: text ? JSON.parse(text) : null, q: url.searchParams });
  if (path === down) return Response.json({ message: "database is down" }, { status: 500 });
  const answer = rows[path] ?? (path.startsWith("rpc/") ? null : []);
  if (path.startsWith("rpc/")) return Response.json(answer);
  const list = Array.isArray(answer) ? answer : [answer];
  if (!req.headers.get("accept")?.includes("vnd.pgrst.object")) return Response.json(list);
  return list.length ? Response.json(list[0]) : Response.json({ code: "PGRST116", message: "no rows", details: "0 rows" }, { status: 406 });
}) as typeof fetch;
let handle!: (r: Request) => Promise<Response>;
const serve = Deno.serve;
(Deno as Any).serve = (h: Any) => { handle = h; return {}; };
await import("./index.ts");
(Deno as Any).serve = serve;

async function call(who: "coach" | "owner", name: string, args: Any, db: Any = {}, broken = "") {
  rows = {
    connector_tokens: who === "coach"
      ? { id: id(1), tenant_id: id(2), kind: "coach", client_id: null, scope: "read_write", revoked_at: null, created_by: id(9) }
      : { id: id(1), tenant_id: id(2), kind: "client", client_id: id(3), scope: "owner", revoked_at: null, created_by: id(9) },
    tenant_config: { mode: "self_serve" }, clients: { id: id(3), display_name: "Test Client", unit_pref: "imperial", show_date: null },
    ...db,
  };
  down = broken; sent = [];
  const res = await handle(new Request("http://x/", { method: "POST", headers: { "x-api-key": "coach_mcp_t" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }));
  const { result, error } = await res.json();
  assert(!error, JSON.stringify(error));
  const text = result.content[0].text;
  return { refused: !!result.isError, text, out: result.isError ? null : JSON.parse(text) };
}
const wrote = (path: string) => sent.filter((s) => s.path === path).map((s) => s.body);
const parq = Object.fromEntries(["parq_heart_condition", "parq_chest_pain", "parq_dizziness", "parq_bone_joint", "parq_bp_meds", "parq_other_reason", "pregnant", "eating_disorder_history"].map((k) => [k, false]));

// An AI connection can add a health answer, never take one away.
const screen = { id: id(6), client_id: id(3), status: "submitted", health_flags: ["parq_chest_pain", "medication_disclosed"], answers: { ...parq, goal: "maintain", parq_chest_pain: true, medications: "Lisinopril 10mg" } };
const onFile = (over: Any = {}) => ({ intake_forms: [{ ...screen, ...over }], connector_audit: [{ id: id(60) }] });
const HELD = /Nothing was changed\..*(add a health answer, never remove one)/;

Deno.test("a coach's AI can't take back a yes, a medication or a flag", async () => {
  for (const answers of [{ parq_chest_pain: false }, { parq_chest_pain: null }, { medications: null }, { medications: "" }, { medications: "vitamins" }, { medications: "Not taking Lisinopril 10mg" }, { medications: "Lisinopril 10mgs" }, { goal: "recomp", parq_chest_pain: false, pregnant: true }]) {
    const r = await call("coach", "update_client_onboarding", { client_id: id(3), answers }, onFile());
    assert(r.refused, JSON.stringify(answers)); assertMatch(r.text, HELD);
    assertEquals(wrote("intake_forms").length, 0, "the whole call is refused, not half of it");
  }
});

Deno.test("a flag the answers don't explain stays, in the order it was reviewed in", async () => {
  const r = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { pregnant: true } }, onFile({ health_flags: ["medication_disclosed", "from_an_older_form", "parq_chest_pain"] }));
  assert(!r.refused, r.text);
  assertEquals(wrote("intake_forms")[0].health_flags, ["medication_disclosed", "from_an_older_form", "parq_chest_pain", "pregnancy"]);
  const odd = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { goal: "recomp" } }, onFile({ health_flags: { parq_chest_pain: true } }));
  assert(!odd.refused, odd.text);
  assertEquals(wrote("intake_forms")[0].health_flags, { parq_chest_pain: true }, "flags nobody can read are left for a person");
  await call("coach", "update_client_onboarding", { client_id: id(3), answers: { goal: "recomp" } }, onFile({ answers: { ...parq }, health_flags: null }));
  assertEquals(wrote("intake_forms")[0].health_flags, null, "null is unreadable, not empty");
});

Deno.test("adding a yes works, and leaves who, before and after, written before the change", async () => {
  const r = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { pregnant: true, medications: "lisinopril  10mg, metformin" } }, onFile());
  assert(!r.refused, r.text);
  const [first] = sent.filter((s) => s.path === "connector_audit"), order = sent.map((s) => `${s.method} ${s.path}`);
  assert(order.indexOf("POST connector_audit") < order.indexOf("PATCH intake_forms"), order.join());
  assertEquals([first.body.tool, first.body.token_id, first.body.tenant_id, first.body.summary.client_id, first.body.summary.token_owner, first.body.summary.state], ["health_answers_changed", id(1), id(2), id(3), id(9), "started"]);
  assertEquals([first.body.summary.before.pregnant, first.body.summary.after.pregnant, first.body.summary.after.health_flags], [false, true, ["parq_chest_pain", "medication_disclosed", "pregnancy"]]);
  assertEquals(sent.find((s) => s.method === "PATCH" && s.path === "connector_audit")!.body.summary.state, "saved");
  assert(!/lisinopril|metformin/i.test(JSON.stringify(wrote("connector_audit"))), "the medication's name stays in the intake");
});

Deno.test("no record, no change; and an edit that isn't about health needs no record", async () => {
  const r = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { pregnant: true } }, onFile(), "connector_audit");
  assert(r.refused); assertMatch(r.text, /record of this health change could not be written/);
  assertEquals(wrote("intake_forms").length, 0);
  const g = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { goal: "recomp" } }, onFile());
  assert(!g.refused, g.text);
  assertEquals([wrote("intake_forms")[0].health_flags, wrote("connector_audit").filter((b) => b.tool === "health_answers_changed").length], [screen.health_flags, 0]);
});

Deno.test("the save only lands on the row that was checked", async () => {
  await call("coach", "update_client_onboarding", { client_id: id(3), answers: { pregnant: true } }, onFile({ row_version: "4711" }));
  const { q } = sent.find((s) => s.method === "PATCH" && s.path === "intake_forms")!;
  assertEquals([...q.entries()].filter(([k]) => k !== "select"), [["id", `eq.${id(6)}`], ["tenant_id", `eq.${id(2)}`], ["xmin", "eq.4711"]], "any change to the row stops the save, and no health answer travels in a web address");
});

Deno.test("a first screen can still be keyed in, and is recorded", async () => {
  // The stand-in database can't be empty for the read and full for the insert, so only the writes are checked.
  await call("coach", "update_client_onboarding", { client_id: id(3), answers: { ...parq } }, { intake_forms: [], connector_audit: [{ id: id(60) }] });
  assertEquals([wrote("intake_forms")[0].status, wrote("intake_forms")[0].health_flags], ["submitted", []]);
  const token = wrote("intake_forms")[0].token, tokens = new Set<string>();
  const big = id(3).replace("00000000-", "abcdef00-");
  for (const c of [big, big.toUpperCase()]) { await call("coach", "update_client_onboarding", { client_id: c, answers: { ...parq } }, { intake_forms: [], connector_audit: [{ id: id(60) }] }); tokens.add(wrote("intake_forms")[0].token); }
  assertEquals(tokens.size, 1, "the same person in capitals is the same person");
  assert(!tokens.has(token), "each person has their own");
  await call("coach", "update_client_onboarding", { client_id: id(3), answers: { ...parq } }, { intake_forms: [], connector_audit: [{ id: id(60) }] });
  assertEquals(wrote("intake_forms")[0].token, token, "the unique column lets only one of two first screens in");
  assertEquals([wrote("connector_audit")[0].summary.before, wrote("connector_audit")[0].summary.after.parq_chest_pain], [null, false]);
});

Deno.test("a program can't be generated from a no that the file contradicts", async () => {
  const args = { client_id: id(3), goal: "maintain", equipment: "full_gym", experience: "beginner", days_per_week: 4, sex: "male", age: 35, height_cm: 178, weight_kg: 80, ...parq };
  const r = await call("coach", "generate_program_draft", args, onFile());
  assert(r.refused); assertMatch(r.text, HELD);
  assertEquals(wrote("program_drafts").length, 0);
  assert((await call("coach", "generate_program_draft", { ...args, parq_chest_pain: true }, onFile())).refused, "a medication left out is taken away too");
  const honest = await call("coach", "generate_program_draft", { ...args, parq_chest_pain: true, medications: "Lisinopril 10mg" }, { ...onFile(), program_drafts: [{ id: id(61), status: "held_medical" }] });
  assertEquals(honest.out?.status, "held_medical", honest.text);
  assert((await call("coach", "generate_program_draft", args, {}, "intake_forms")).refused, "a file that can't be read is not a clear file");
});

Deno.test("a buyer's own AI can't answer no over a yes, and no form is made", async () => {
  for (const db of [onFile(), onFile({ answers: { ...parq }, health_flags: ["parq_chest_pain"] }), onFile({ answers: { ...parq }, health_flags: { parq_chest_pain: true } }), onFile({ answers: { ...parq }, health_flags: null })]) {
    // a plan was already built from that screen (the person's own doctor cleared them), so it is not on hold
    const r = await call("owner", "regenerate_my_plan", { answers: { sex: "male", ...parq } }, { ...db, program_drafts: [{ id: id(61) }] });
    assert(r.refused); assertMatch(r.text, HELD);
    assertEquals(sent.filter((s) => /mint_intake_token|intake-submit/.test(s.path)).length, 0);
  }
  assertEquals((await call("owner", "regenerate_my_plan", { answers: { ...parq } }, onFile())).out.status, "health_hold", "with no plan built it stays on hold");
  assert((await call("owner", "regenerate_my_plan", { answers: { ...parq } }, {}, "intake_forms")).refused);
  assertEquals(sent.filter((s) => /mint_intake_token|intake-submit/.test(s.path)).length, 0);
});

Deno.test("a buyer's own AI sends medication as text", async () => {
  const r = await call("owner", "regenerate_my_plan", { answers: { ...parq, medications: ["Lisinopril 10mg"] } }, { connector_audit: [{ id: id(60) }] });
  assert(r.refused); assertMatch(r.text, /medications must be text/);
  assertEquals(sent.filter((x) => /mint_intake_token|intake-submit/.test(x.path)).length, 0);
});

Deno.test("a form an AI puts in is marked by the server, and nobody can set the mark", async () => {
  await call("coach", "update_client_onboarding", { client_id: id(3), answers: { ...parq } }, { intake_forms: [], connector_audit: [{ id: id(60) }] });
  assertEquals(wrote("intake_forms")[0].answers.sent_by, "connector");
  const r = await call("coach", "update_client_onboarding", { client_id: id(3), answers: { sent_by: null } }, onFile());
  assert(r.refused); assertMatch(r.text, /set by the server/);
  const old = globalThis.fetch; let body: Any;
  globalThis.fetch = (async (input: Any, init: Any) => String(input?.url ?? input).endsWith("/intake-submit") ? (body = JSON.parse(init.body), Response.json({ status: "published" })) : await old(input, init)) as typeof fetch;
  try { await call("owner", "regenerate_my_plan", { answers: { ...parq, sent_by: "me" } }, { "rpc/mint_intake_token_for_client": "tok", connector_audit: [{ id: id(60) }] }); } finally { globalThis.fetch = old; }
  assertEquals(body.answers.sent_by, "connector");
});
