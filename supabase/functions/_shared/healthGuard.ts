// One rule for every connector tool that takes health answers: an AI may add a yes, never take one away.
// Taking a yes back is the client's own answer in the app, or the coach's own review in the app.
import { computeHealthFlags } from "../intake-submit/mealMacros.ts";
import { normalizeMedications, PARQ_KEYS } from "./parq.ts";

type Answers = Record<string, unknown>;
export type HealthFile = { answers?: Answers | null; health_flags?: unknown } | null;

// A plain "none" is not a medication, here as everywhere else (parq.ts).
const medsText = (v: unknown) => normalizeMedications(v).toLowerCase().replace(/\s+/g, " ");
const flagged = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

/**
 * What `next` would take off the health screen on file. Empty means nothing is lost. A question left
 * out of `next` counts as lost, so pass the whole set of answers, not a patch. A medication note may
 * grow, but only after a space, comma or semicolon at its end: "Not taking X" is not an addition to "X",
 * and "10 mg" is not an addition to "1".
 */
export function healthLosses(file: HealthFile, next: Answers): string[] {
  const was = file?.answers ?? {};
  const lost: string[] = PARQ_KEYS.filter((k) => was[k] && !next[k]);
  const had = medsText(was.medications), has = next.medications;
  const now = typeof has === "string" ? medsText(has) : "";
  if (had && !(now.startsWith(had) && /^($|[\s,;])/.test(now.slice(had.length)))) lost.push("medications");
  return lost;
}

/** Flags on file that `next` would not raise by itself. Flags nobody can read (null too) are a loss. No screen is not. */
function flagLosses(file: HealthFile, next: Answers): string[] {
  if (!file) return [];
  const stored = file.health_flags;
  if (!Array.isArray(stored)) return ["unreadable health flags"];
  const raised = computeHealthFlags(next);
  return flagged(stored).filter((f) => !raised.includes(f));
}

/** For a tool that sends a whole new screen: the answers first, then any flag on file they don't explain. */
export function takenAway(file: HealthFile, next: Answers): string[] {
  const lost = healthLosses(file, next);
  return lost.length ? lost : flagLosses(file, next);
}

/** The flags to save: everything on file, in the order it was reviewed in, then anything new. */
export function keepFlags(file: HealthFile, next: Answers): unknown {
  const stored = file ? file.health_flags : [];
  if (!Array.isArray(stored)) return stored ?? null;
  const have = flagged(stored);
  return [...have, ...computeHealthFlags(next).filter((f) => !have.includes(f))];
}

/** One screen with everything another one says yes to laid on top. It only adds. */
export function addYes(to: { answers?: Answers | null; health_flags?: unknown }, from: { answers?: Answers | null; health_flags?: unknown }) {
  const a: Answers = { ...(to.answers ?? {}) }, b = from.answers ?? {};
  for (const k of PARQ_KEYS) if (b[k]) a[k] = true;
  if (medsText(b.medications) && healthLosses({ answers: { medications: b.medications } }, a).length) a.medications = [a.medications, b.medications].filter((m) => medsText(m)).map(normalizeMedications).join("; ");
  const flags = [to.health_flags, from.health_flags].find((f) => !Array.isArray(f));
  return { answers: a, health_flags: flags === undefined ? [...new Set([...flagged(to.health_flags), ...flagged(from.health_flags), ...computeHealthFlags(a)])] : flags ?? null };
}

export const healthRefusal = (lost: string[]) =>
  `Nothing was changed. The health screen on file says something this call would take away: ${lost.join(", ")}. ` +
  "An AI connection can add a health answer, never remove one. The client can answer the health screen again in the app, " +
  "or the coach can review it in the app.";

/** Health answers for the record. Medication is on file or not: its words stay in the intake, never in a log. */
export function healthRecord(answers: Answers | null | undefined, flags: unknown): Answers {
  const a = answers ?? {};
  return {
    ...Object.fromEntries(PARQ_KEYS.map((k) => [k, typeof a[k] === "boolean" ? a[k] : a[k] ? true : null])),
    medications: medsText(a.medications) ? "on file" : "none",
    health_flags: flags ?? null,
  };
}

/** Did any health answer change, down to the exact words of a medication note? */
export function healthChanged(before: HealthFile, after: { answers: Answers; health_flags: unknown }): boolean {
  if (!before) return true;
  return JSON.stringify(healthRecord(before.answers, before.health_flags)) !== JSON.stringify(healthRecord(after.answers, after.health_flags)) ||
    JSON.stringify(before.answers?.medications ?? null) !== JSON.stringify(after.answers.medications ?? null);
}

export const HEALTH_ROW = "id, token, answers, health_flags, row_version:xmin::text";
// deno-lint-ignore no-explicit-any
type Row = any;

/** Saves only if nothing at all in the row changed since it was read. Returns the problem, or null. */
export async function saveHealth(db: Row, tenantId: string, read: Row, next: { answers: Answers; health_flags: unknown }): Promise<string | null> {
  const { data, error } = await db.from("intake_forms").update({ answers: next.answers, health_flags: next.health_flags })
    .eq("id", read.id).eq("tenant_id", tenantId).eq("xmin", String(read.row_version)).select("id");
  if (error) return error.message;
  return data?.length ? null : "Nothing was changed: the intake changed while this was being saved. Read it again, then retry.";
}

/**
 * Two new screens for one person can land at the same moment. Each writer calls this AFTER its own is saved,
 * so whichever was saved last sees the other one, and a yes in the one underneath is laid on the one on top.
 * `pick` says which is on top and which are underneath. `record` writes the change down first. Returns the
 * flags now on file, or [] when there was nothing to do. Throws when it could not be checked.
 */
export async function layYesOnTop(
  db: Row, tenantId: string, clientId: string, pick: (rows: Row[]) => { top: Row; under: Row[] } | null,
  record: (before: Row, after: { answers: Answers; health_flags: unknown }) => Promise<(state: "saved" | "not_saved") => Promise<void>>,
): Promise<string[]> {
  for (let go = 0; go < 3; go++) {
    const { data, error } = await db.from("intake_forms").select(HEALTH_ROW).eq("tenant_id", tenantId).eq("client_id", clientId).eq("status", "submitted")
      .order("submitted_at", { ascending: false, nullsFirst: false }).order("created_at", { ascending: false }).limit(20);
    if (error) throw new Error(error.message);
    const found = data?.length ? pick(data) : null;
    const missed = (found?.under ?? []).filter((r) => takenAway(r, found!.top.answers ?? {}).length);
    if (!missed.length) return [];
    const next = missed.reduce((to: Row, r: Row) => addYes(to, r), found!.top);
    const close = await record(found!.top, next);
    const problem = await saveHealth(db, tenantId, found!.top, next);
    await close(problem ? "not_saved" : "saved");
    if (!problem) return Array.isArray(next.health_flags) ? next.health_flags : ["unreadable health flags"];
  }
  throw new Error("the intake kept changing");
}

/** Marks a form an AI connection put in. The connector sets it; nobody else may, and it never carries to the next form. */
export const BY_CONNECTOR = { sent_by: "connector" } as const;
export const byConnector = (row: { answers?: Answers | null } | null | undefined) => row?.answers?.sent_by === "connector";

const recordFor = (db: Row, intake: { tenant_id: string; client_id: string }) => async (before: Row, after: { answers: Answers; health_flags: unknown }) => {
  const summary = { client_id: intake.client_id, via: "intake form", before: healthRecord(before.answers, before.health_flags), after: healthRecord(after.answers, after.health_flags) };
  const { data, error } = await db.from("connector_audit").insert({ tenant_id: intake.tenant_id, tool: "health_answers_changed", summary: { ...summary, state: "started" } }).select("id").single();
  if (error) console.error("health change record not written:", error.message); // the yes matters more than its record
  return async (state: "saved" | "not_saved") => { if (data?.id) await db.from("connector_audit").update({ summary: { ...summary, state, ok: state === "saved" } }).eq("id", data.id); };
};
type Intake = { id: string; tenant_id: string; client_id: string };

/** For a form just submitted: if only AI forms sit on top of it, what this one says yes to holds there too. */
export async function holdOwnYes(db: Row, intake: Intake): Promise<void> {
  try {
    await layYesOnTop(db, intake.tenant_id, intake.client_id, (rows) => {
      const at = rows.findIndex((r) => r.id === intake.id);
      return at > 0 && rows.slice(0, at).every(byConnector) ? { top: rows[0], under: [rows[at]] } : null; // a person's own newer form, anywhere above, is their word
    }, recordFor(db, intake));
  } catch (e) { console.error("intake-submit: could not check for a newer health screen:", (e as Error).message); }
}

/** For an AI's form, before anything is built from it: a yes in the form right underneath still holds. Throws when it can't tell. */
export const holdYesUnder = (db: Row, intake: Intake): Promise<string[]> =>
  layYesOnTop(db, intake.tenant_id, intake.client_id, (rows) => {
    if (rows[0].id !== intake.id) throw new Error("a newer form is on file"); // that one counts now, and nothing looked under this one
    if (!rows[1]) return null;
    if (unchecked(rows[1])) throw new Error("the form underneath was never checked"); // it may cover a yes further down
    return { top: rows[0], under: [rows[1]] };
  }, recordFor(db, intake));

/**
 * An AI's form is saved with this mark among its flags, so it holds from the first moment. No table knows it,
 * so it blocks everything until it comes off, and it only comes off here, after the look underneath worked.
 * The database lets the server take off this one flag and no other (health_answer_lost).
 */
export const NOT_CHECKED = "health_screen_not_checked";
export const unchecked = (row: { health_flags?: unknown }) => flagged(row.health_flags).includes(NOT_CHECKED);

/** Looks underneath an AI's saved form, then takes the mark off. Returns the form as it now stands. Throws, still marked, when it can't. */
export async function checkSavedForm(db: Row, intake: Intake): Promise<{ answers: Answers; health_flags: unknown }> {
  for (let go = 0; go < 3; go++) {
    await holdYesUnder(db, intake);
    const { data: now, error } = await db.from("intake_forms").select(HEALTH_ROW).eq("id", intake.id).eq("tenant_id", intake.tenant_id).single();
    if (error) throw new Error(error.message);
    if (!Array.isArray(now.health_flags)) throw new Error("unreadable health flags");
    const next = { answers: now.answers, health_flags: now.health_flags.filter((f: unknown) => f !== NOT_CHECKED) };
    if (!(await saveHealth(db, intake.tenant_id, now, next))) return next; // the client's yes landing in between stops the save: look again
  }
  throw new Error("the intake kept changing");
}
