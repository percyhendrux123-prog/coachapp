import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { fakeDb, load } from "./testkit.mjs";
import { buildPhotoPath, isSafeTrainerizeId, photoContentType } from "./trainerize.ts";

const link = async (row, confirmed, between) => {
  const db = fakeDb({ clients: row ? [{ id: "c1", tenant_id: "t1", email: "a@example.invalid", client_user_id: null, ...row }] : [] });
  // `between` runs after the record is read and before it is written
  const from = db.from; db.from = (table) => { const q = from(table), up = q.update; q.update = (p) => { between?.(db.tables.clients[0]); return up(p); }; return q; };
  const { context } = load("challenge-day-close", { OWNER_TENANT_SLUG: "owner", admin: () => db });
  Object.assign(context, { db, args: [{ tenant_id: "t1" }, { participant_user_id: "u-new" }, "a@example.invalid", confirmed] });
  const id = await vm.runInContext("linkClient(db, ...args)", context);
  return { id, db };
};

test("finishing a challenge never takes over a client row that already has a login", async () => {
  await assert.rejects(link({ client_user_id: "u-old" }, true), /already on another client record/);
});
test("an unconfirmed address cannot claim an empty row", async () => {
  await assert.rejects(link({}, false), /already on another client record/);
});
test("a confirmed address fills an empty row; a new person gets a new one", async () => {
  const a = await link({}, true);
  assert.equal(a.id, "c1"); assert.equal(a.db.tables.clients[0].client_user_id, "u-new");
  const b = await link(null, true);
  assert.equal(b.db.tables.clients.length, 1); assert.equal(b.db.tables.clients[0].status, "invited");
});
test("a record the coach corrects in the same moment is left alone", async () => {
  await assert.rejects(link({}, true, (c) => { c.email = "right@example.invalid"; }), /claimed a moment ago/);
});
test("an imported photo id cannot climb into another client's folder, or be served as a web page", () => {
  for (const id of ["../../other/x", "a/b", "..", "", null, {}, "a%2f", "x".repeat(101)]) {
    assert.equal(isSafeTrainerizeId(id), false, String(id));
    assert.throws(() => buildPhotoPath("t", "c", { trainerize_id: id, mime_type: "image/png" }));
  }
  assert.equal(buildPhotoPath("t", "c", { trainerize_id: "ph_1", mime_type: "image/png" }), "t/c/trainerize-ph_1.png");
  assert.equal(photoContentType("text/html"), "application/octet-stream");
});
