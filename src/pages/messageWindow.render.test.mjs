// A coach thread longer than one read must still show the newest message.
// Runs the real getClientMessages against a made-up server that sorts and cuts the way PostgREST does.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

process.env.VITE_SUPABASE_URL ||= "http://127.0.0.1:54321";
process.env.VITE_SUPABASE_ANON_KEY ||= "render-test-placeholder";

const CLIENT = "00000000-0000-4000-8000-000000000001";
let table = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? input);
  assert.equal(url.hostname, "127.0.0.1", "nothing leaves this computer");
  assert.equal(url.searchParams.get("client_id"), `eq.${CLIENT}`);
  const keys = url.searchParams.get("order").split(",").map((k) => k.split("."));
  const rows = [...table].sort((a, b) => {
    for (const [col, dir] of keys) if (a[col] !== b[col]) return (a[col] < b[col] ? -1 : 1) * (dir === "desc" ? -1 : 1);
    return 0;
  });
  return new Response(JSON.stringify(rows.slice(0, Number(url.searchParams.get("limit")))), { status: 200, headers: { "content-type": "application/json" } });
};

const server = await createServer({ configFile: false, root: new URL("../..", import.meta.url).pathname, logLevel: "error", appType: "custom", server: { middlewareMode: true, hmr: false } });
after(async () => { globalThis.fetch = realFetch; await server.close(); });
const { getClientMessages } = await server.ssrLoadModule("/src/lib/coachClients.js");

const thread = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i).padStart(5, "0"), sender_role: i % 2 ? "coach" : "client", body: `message ${i + 1}`, sent_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString() }));

for (const n of [3, 102, 650]) test(`a thread of ${n} ends on its newest message, oldest first`, async () => {
  table = thread(n);
  const got = await getClientMessages(CLIENT);
  assert.equal(got.at(-1).body, `message ${n}`);
  assert.equal(got.length, Math.min(n, 500));
  assert.deepEqual(got.map((m) => m.sent_at), got.map((m) => m.sent_at).toSorted());
});

test("messages sharing one time at the cutoff are cut by id, not at random", async () => {
  // 505 messages, the oldest ten at the same moment: the cut lands inside the tie.
  table = thread(505).map((m, i) => (i < 10 ? { ...m, sent_at: new Date(Date.UTC(2026, 0, 1)).toISOString() } : m));
  const got = await getClientMessages(CLIENT);
  assert.deepEqual(got.map((m) => m.id), table.slice(5).map((m) => m.id));
});
