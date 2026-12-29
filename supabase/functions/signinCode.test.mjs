// The sign-in code a coach reads out: for their own client only, never a way into another workspace.
// The database half (what happens to the login afterwards): supabase/tests/access_rules.test.sql, 49 to 59 and 118 to 122.
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb, load } from "./_shared/testkit.mjs";

const HER = "ann_lee@x.test";

function setup({ clients = [], profiles = [], runs = [], login = null, record = {}, tenants = [], onCode, onList, fail, authDown = false, list = "on" } = {}) {
  const db = fakeDb({
    profiles: [{ user_id: "coach-b", role: "coach", tenant_id: "B" }, ...profiles],
    clients: [{ id: "rec-b", tenant_id: "B", email: HER, display_name: "Ann", client_user_id: null, status: "invited", ...record }, ...clients],
    challenge_runs: runs, tenants: [{ id: "B", coach_user_id: "coach-b" }, ...tenants], coach_code_logins: [], notification_log: [],
  }, { fail });
  const auth = { created: 0, codes: 0, login };
  db.rpc = async (fn, a) => {
    if (fn === "auth_user_id_by_email") return { data: auth.login, error: null };
    if (fn !== "list_coach_code_login") return { data: null, error: null };
    onList?.(db);
    if (list === "refuses") return { data: false, error: null };
    if (list !== "on") return { data: null, error: { code: list, message: "list" } };
    const on = db.tables.clients.some((c) => c.id === a.p_client_id && c.client_user_id === a.p_user_id);
    const line = { user_id: a.p_user_id, client_id: a.p_client_id }, lines = db.tables.coach_code_logins;
    if (on && !lines.some((l) => l.user_id === line.user_id && l.client_id === line.client_id)) lines.push(line);
    return { data: on, error: null };
  };
  db.auth.admin.createUser = async () => { auth.created++; auth.login = "new-login"; return { data: { user: { id: "new-login" } }, error: null }; };
  db.auth.admin.generateLink = async () => {
    auth.codes++;
    if (authDown) return { data: null, error: { message: "down" } };
    const user = onCode?.(db) ?? auth.login;
    return { data: { user: { id: user }, properties: { email_otp: "123456" } }, error: null };
  };
  const { handler } = load("client-signin-code", { admin: () => db, callerUserId: async () => "coach-b" });
  const ask = async (id = "rec-b") => {
    const before = structuredClone(db.tables);
    const r = await handler(new Request("http://x/", { method: "POST", body: JSON.stringify({ client_id: id }) }));
    return { status: r.status, body: await r.json(), before };
  };
  return { db, auth, ask, rec: db.tables.clients[0] };
}

const other = (over) => ({ id: "rec-a", tenant_id: "A", email: HER, client_user_id: null, status: "invited", ...over });

test("a coach can read a code to their own client, first time and again", async () => {
  const k = setup();
  const first = await k.ask();
  assert.equal(first.status, 200);
  assert.equal(first.body.code, "123456");
  assert.equal(k.rec.client_user_id, "new-login");
  assert.deepEqual(k.db.tables.coach_code_logins, [{ user_id: "new-login", client_id: "rec-b" }], "the login is on the list");
  assert.equal(k.db.tables.profiles[1].tenant_id, "B");
  assert.equal(k.db.tables.notification_log.length, 1);
  assert.equal(k.db.tables.notification_log[0].consent_snapshot.login, "new-login");
  assert.equal((await k.ask()).body.code, "123456");
  assert.equal(k.db.tables.coach_code_logins.length, 1);
});

test("no code, no change and one same answer when the person is in another workspace", async () => {
  const cases = {
    "waiting record": { clients: [other()] },
    "waiting record, login exists": { clients: [other()], login: "u1" },
    "typed another way": { clients: [other({ email: "  Ann_Lee@X.test " })] },
    "archived there": { clients: [other({ status: "archived" })] },
    "signed in there": { clients: [other({ client_user_id: "u1" })], login: "u1" },
    "signed in there under another email": { clients: [other({ email: "old@x.test", client_user_id: "u1" })], login: "u1" },
    "already on this record too": { clients: [other()], login: "u1", record: { client_user_id: "u1" } },
    "a profile there": { profiles: [{ user_id: "u1", role: "client", tenant_id: "A" }], login: "u1" },
    "a coach": { profiles: [{ user_id: "u1", role: "coach", tenant_id: "A" }], login: "u1" },
    "a workspace of their own": { tenants: [{ id: "A", coach_user_id: "u1" }], login: "u1" },
    "in a challenge there": { runs: [{ id: "r", participant_user_id: "u1", tenant_id: "A" }], login: "u1" },
  };
  const answers = new Set();
  for (const [name, c] of Object.entries(cases)) {
    const k = setup(c), { status, body, before } = await k.ask();
    assert.equal(status, 409, name);
    assert.equal(k.auth.codes + k.auth.created, 0, name + ": nothing made in Auth");
    assert.deepEqual(k.db.tables, before, name + ": nothing written");
    answers.add(JSON.stringify(body));
  }
  assert.equal(answers.size, 1, [...answers].join("\n"));
  assert.deepEqual(Object.keys(JSON.parse([...answers][0])), ["error"]);
});

// Everything the first questions ask, turning up only after they were answered no.
const LATE = {
  "a record there": (db) => db.tables.clients.push(other()),
  "a record there, typed another way": (db) => db.tables.clients.push(other({ email: " Ann_Lee@X.test" })),
  "signed in there under another email": (db) => db.tables.clients.push(other({ email: "old@x.test", client_user_id: "u1" })),
  "a challenge there": (db) => db.tables.challenge_runs.push({ id: "r", participant_user_id: "u1", tenant_id: "A" }),
  "a profile there": (db) => { db.tables.profiles[1].tenant_id = "A"; },
  "became a coach": (db) => { db.tables.profiles[1].role = "coach"; },
  "a workspace of their own": (db) => db.tables.tenants.push({ id: "A", coach_user_id: "u1" }),
};

test("something in another workspace that turns up while the code is made or listed: no code, the same answer", async () => {
  const early = await setup({ clients: [other()] }).ask();
  for (const [name, put] of Object.entries(LATE)) for (const at of ["onCode", "onList"]) for (const list of ["on", "refuses"]) {
    const k = setup({ login: "u1", list, [at]: (db) => { put(db); } }), { status, body } = await k.ask();
    const what = `${name}, ${at}, list ${list}`;
    assert.equal(k.auth.codes, 1, what);
    assert.equal(status, early.status, what);
    assert.deepEqual(body, early.body, what);
    assert.equal(k.db.tables.notification_log.length, 0, what + ": not logged as handed out");
  }
});

test("a client of another coach and a client that doesn't exist get the identical answer", async () => {
  const k = setup({ clients: [other()] }), theirs = await k.ask("rec-a"), nobody = await k.ask("no-such-id");
  assert.equal(theirs.status, 404);
  assert.deepEqual([theirs.status, theirs.body], [nobody.status, nobody.body]);
  assert.equal(k.auth.codes + k.auth.created, 0);
});

test("a different person's similar email does not block the code", async () => {
  for (const email of ["annxlee@x.test", "joann_lee@x.test", "ann_lee@x.test.au", null]) {
    assert.equal((await setup({ clients: [other({ email })] }).ask()).status, 200, String(email));
  }
});

test("a record deleted while the code is made gives out no code", async () => {
  const gone = setup({ onCode: (db) => { db.tables.clients.shift(); return "brand-new"; } });
  const goneSame = setup({ onCode: (db) => { db.tables.clients.shift(); } });
  const swapped = setup({ onCode: () => "brand-new" });
  for (const k of [gone, goneSame, swapped]) {
    const { status, body } = await k.ask();
    assert.equal(k.auth.codes, 1);
    assert.equal(status, 409);
    assert.equal(body.code, undefined);
  }
});

test("a code that was never made leaves no trace on the login", async () => {
  for (const login of ["u1", null]) {
    const k = setup({ login, authDown: true });
    assert.equal((await k.ask()).status, 500);
    assert.equal(k.db.tables.coach_code_logins.length, 0);
  }
});

test("someone who becomes a coach while the code is made gets none read out", async () => {
  const k = setup({ onCode: (db) => { db.tables.profiles[1].role = "coach"; } });
  const { status, body } = await k.ask();
  assert.equal(status, 409);
  assert.equal(body.code, undefined);
});

test("a reason about the coach's own record never depends on other workspaces", async () => {
  for (const c of [{ login: "u1", record: { client_user_id: "u2" } }, { record: { client_user_id: "u2" } },
    { login: "u1", clients: [other({ id: "rec-b2", tenant_id: "B", client_user_id: "u1" })] }]) {
    const alone = await setup(c).ask(), k = setup({ ...c, clients: [...(c.clients ?? []), other()] }), both = await k.ask();
    assert.equal(alone.status, 409);
    assert.deepEqual(both.body, alone.body);
    assert.equal(k.auth.created + k.auth.codes, 0);
  }
});

test("a lookup or note that fails gives out no code", async () => {
  // every read and write on the way to the code, failed one at a time
  const steps = async (failAt) => {
    let n = 0; const seen = [];
    const k = setup({ login: "u1", fail: (o, t) => { seen.push(o + " " + t); return ++n === failAt ? "down" : undefined; } });
    return { ...(await k.ask()), seen, k };
  };
  const { seen } = await steps(0);
  // the other-workspace questions: asked twice, the same ones, and a failed one gets the neutral answer
  const asked = ["select clients", "select clients", "select profiles", "select tenants", "select challenge_runs"];
  const starts = seen.flatMap((_, i) => asked.every((q, j) => seen[i + j] === q) ? [i] : []);
  assert.equal(starts.length, 2, seen.join(", "));
  assert.deepEqual(seen.slice(starts[1] + asked.length), ["insert notification_log"], "nothing but the log line comes after them");
  const neutral = await setup({ clients: [other()] }).ask();
  for (const s of starts) for (let j = 0; j < asked.length; j++) {
    const r = await steps(s + j + 1);
    assert.deepEqual([r.status, r.body], [neutral.status, neutral.body], `failed ${asked[j]} at ${s + j + 1}`);
  }
  for (let i = 1; i <= seen.length; i++) {
    const r = await steps(i);
    if (seen[i - 1] === "insert notification_log") assert.equal(r.body.audit_logged, false);
    else assert.equal(r.body.code, undefined, `step ${i}: ${seen[i - 1]}`);
  }
  for (const list of ["XX000", "PGRST202"]) {
    const { status, body } = await setup({ list }).ask();
    assert.equal(status, 500, "no list, no code");
    assert.equal(body.code, undefined);
  }
});

test("two records of the same coach with one email: refused, with a reason they can act on", async () => {
  const k = setup({ clients: [other({ id: "rec-b2", tenant_id: "B", client_user_id: "u1" })], login: "u1" });
  const { status, body } = await k.ask();
  assert.equal(status, 409);
  assert.match(body.error, /of yours/);
  assert.equal(k.auth.codes, 0);
});
