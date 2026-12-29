// Test-only. Runs a function's real index.ts in Node with its imports swapped for fakes, and a
// small in-memory stand-in for the Supabase client. Never imported by a deployed function.
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

const root = new URL("../", import.meta.url);

export function load(name, globals = {}, env = {}) {
  let handler;
  const source = readFileSync(new URL(`${name}/index.ts`, root), "utf8")
    .replace(/^import\s+[\s\S]*?\sfrom\s+"[^"]+";\s*/gm, "")
    .replace(/^export (?=(type|const|function|async))/gm, "");
  const context = vm.createContext({
    Response, Request, URL, URLSearchParams, TextEncoder, TextDecoder, crypto, btoa, atob, Headers,
    Uint8Array, Promise, setTimeout,
    console: { log() {}, warn() {}, error() {} },
    Deno: { env: { get: (k) => env[k] }, serve: (fn) => { handler = fn; } },
    CORS: {}, json: (b, status = 200) => new Response(JSON.stringify(b), { status }),
    ...globals,
  });
  vm.runInContext(stripTypeScriptTypes(source), context);
  return { context, handler };
}

// fakeDb({ clients: [...] }, { fail: (op, table) => "message" | undefined })
export function fakeDb(tables, { fail = () => undefined, users = {} } = {}) {
  const calls = [];
  const from = (table) => {
    const rows = (tables[table] ??= []);
    let op = "select", patch = null, mode = "many", returning = false;
    const filters = [];
    const run = () => {
      calls.push({ op, table, patch });
      const message = fail(op, table);
      if (message) return { data: null, error: { message }, count: null };
      let hit = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "insert") {
        hit = [].concat(patch).map((p) => ({ id: `new-${rows.length + 1}`, ...p }));
        rows.push(...hit);
      } else if (op === "update") hit.forEach((r) => Object.assign(r, patch));
      else if (op === "delete") for (const r of hit) rows.splice(rows.indexOf(r), 1);
      const copy = structuredClone(hit);
      if (mode === "many") return { data: op === "select" || returning ? copy : null, error: null, count: hit.length };
      if (mode === "single" && copy.length !== 1) return { data: null, error: { message: "not one row" } };
      return { data: copy[0] ?? null, error: null };
    };
    const q = {
      select() { if (op !== "select") returning = true; return q; },
      insert(p) { op = "insert"; patch = structuredClone(p); return q; },
      update(p) { op = "update"; patch = structuredClone(p); return q; },
      delete() { op = "delete"; return q; },
      eq(k, v) { filters.push((r) => r[k] === v); return q; },
      neq(k, v) { filters.push((r) => r[k] !== v); return q; },
      ilike(k, v) {
        const re = new RegExp("^" + v.replace(/\\?[\s\S]/g, (c) => c === "%" ? "[^]*" : c === "_" ? "[^]" : c.at(-1).replace(/[^\w\s]/, "\\$&")) + "$", "i");
        filters.push((r) => r[k] != null && re.test(r[k])); return q;
      },
      is(k, v) { filters.push((r) => (r[k] ?? null) === v); return q; },
      not(k, _op, v) { filters.push((r) => (r[k] ?? null) !== v); return q; },
      in(k, vs) { filters.push((r) => vs.includes(r[k])); return q; },
      order() { return q; }, limit() { return q; },
      maybeSingle() { mode = "maybe"; return q; },
      single() { mode = "single"; return q; },
      then(ok, bad) { return Promise.resolve().then(run).then(ok, bad); },
    };
    return q;
  };
  return {
    from, tables, calls,
    rpc: async (fn, args) => { calls.push({ op: "rpc", fn, args }); return { data: { id: "t-new", slug: "new" }, error: null }; },
    auth: { admin: { getUserById: async (id) => ({ data: { user: users[id] ?? null } }) } },
  };
}
