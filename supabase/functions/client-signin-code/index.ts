// client-signin-code — hand the coach a client's one-time sign-in code to read over the phone.
// (verify_jwt=false; auth self-handled, same posture as client-invite and license-portal.)
//
// POST { client_id }  (Bearer JWT; caller must be the coach of that client's tenant)
//   → { code, email, account: "created" | "existed", linked: "linked" | "already", profile: "created" | "existed", audit_logged }
// GET → health check.
//
// WHY THIS EXISTS. Some clients cannot find the emailed code (spam folder, a shared tablet, an
// email the project's mailer is not allowed to reach). There was no other way in: the app has
// no passwords, the code lives only in the email, and nobody (coach, dashboard, agent) could
// see it. This is the other way in: the coach vouches for the person on the phone and reads
// them the code.
//
// HOW. auth.admin.generateLink({ type: "magiclink" }) returns the same one-time code the email
// would have carried (properties.email_otp). The client types it on the sign-in screen behind
// "I already have a code". That screen must NOT request a fresh code first: a new request
// overwrites the one the coach just read out. The code has the same lifetime as an emailed one.
//
// LINKING. If the client row has no account attached yet, the auth user the coach is vouching
// for is attached here. claim_client_invite() waits for email_confirmed_at because a claim link
// can be forwarded to anyone; here the proof is the coach, on the phone, with the person. The
// link is made on the coach's authority and written to the audit log.
//
// ONE WORKSPACE ONLY. A coach's word is good for the coach's own workspace and nowhere
// else. Two rules keep it there:
//   1. No code when the email or its login has anything in another workspace: a client record
//      (signed in or not), a profile, a challenge run, or a coach account. The answer is the same
//      every time, so it does not say who is a client elsewhere. Asked before anything is made, and
//      asked again right before the code leaves, by the same helper (askElsewhere).
//   2. A login that got a code is listed in coach_code_logins before the code leaves. When it comes
//      off this coach's record, the database deletes the login, and its sessions and unused codes
//      go with it (20261228200000_coach_code_logins.sql). The person's next invite makes a new one.
// The record is read again after the code is made: a record deleted in between gives out no code.
// A request that fails before that leaves nothing on the list.
//
// PROFILE. The app decides "coach or client?" from public.profiles, not from clients.client_user_id
// (AuthCallback reads profiles.role). claim_client_invite() and link_client_by_email() both mint
// the client profile when they attach a row — but they only run for a row that is still
// unattached, and this function attaches first, so neither ever fires for a code-issued account.
// Found on the first real-world proof: account created, row attached, sign-in accepted,
// then "this email isn't linked as a coach or client yet". The profile is minted here, same
// shape, idempotent.
//
// AUDIT. Every issuance writes one notification_log row (channel in_app, template
// coach_signin_code) carrying the coach's user id, so "who handed out a code, and when" is a
// query, not a memory. A failed audit write is reported in the response, never swallowed.
//
// NOT DONE HERE. No email is sent. No token is minted. The intake / invite paths are untouched.
import { admin, callerUserId, json, CORS } from "../_shared/challenge.ts";

// Mask for the response: the screen shows where the code is tied without echoing it whole.
const maskEmail = (e: string) => e.replace(/^(.).*?(.?)@/, (_m, a, b) => `${a}…${b}@`);

// One answer for every refusal that has to do with another workspace. Never add a reason to it.
// The late refusal uses it too, so it must stay true after the record was joined to a login.
const cannotGive = () => json({
  error: "A sign-in code can't be given for this email. Ask them to use the code sent to their email. No code was given out.",
}, 409);

// Does this email, or its login, have anything outside this workspace? All the questions live here
// and nowhere else: they are asked before anything is made and again right before the code leaves.
// A question that couldn't be answered counts as a yes.
async function askElsewhere(db: ReturnType<typeof admin>, tenantId: string, email: string, uid: string | null) {
  // The pattern can match too much (typed capitals, stray spaces); the exact compare is below.
  const pattern = `%${email.replace(/[\\%_]/g, "\\$&")}%`;
  const none = { data: null, error: null };
  const [byEmail, byLogin, prof, coach, runs] = await Promise.all([
    db.from("clients").select("email").neq("tenant_id", tenantId).ilike("email", pattern),
    uid ? db.from("clients").select("id").eq("client_user_id", uid).neq("tenant_id", tenantId).limit(1) : none,
    uid ? db.from("profiles").select("role, tenant_id").eq("user_id", uid).maybeSingle() : none,
    uid ? db.from("tenants").select("id").eq("coach_user_id", uid).limit(1) : none,
    uid ? db.from("challenge_runs").select("id").eq("participant_user_id", uid).neq("tenant_id", tenantId).limit(1) : none,
  ]);
  const failed = [byEmail, byLogin, prof, coach, runs].find((r) => r.error);
  if (failed) console.error("client-signin-code: other-workspace check failed:", failed.error?.message);
  const p = prof.data as { role: string; tenant_id: string } | null;
  const yes = Boolean(failed) ||
    (byEmail.data ?? []).some((c: { email: string | null }) => (c.email ?? "").trim().toLowerCase() === email) ||
    Boolean(byLogin.data?.length) || Boolean(coach.data?.length) || Boolean(runs.data?.length) ||
    (p !== null && (p.role !== "client" || p.tenant_id !== tenantId));
  return { yes, hasProfile: p !== null };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method === "GET") return json({ ok: true, service: "client-signin-code" });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const userId = await callerUserId(req);
  if (!userId) return json({ error: "authentication required" }, 401);

  let body: { client_id?: string } = {};
  try { body = await req.json(); } catch { /* handled below */ }
  const clientId = body?.client_id;
  if (!clientId) return json({ error: "client_id required" }, 400);

  const db = admin();

  // Caller must be a coach, and the client must belong to that coach's tenant.
  const { data: prof } = await db.from("profiles").select("tenant_id, role").eq("user_id", userId).maybeSingle();
  if (!prof || prof.role !== "coach") return json({ error: "coach only" }, 403);

  const { data: client, error: cErr } = await db
    .from("clients").select("id, tenant_id, email, display_name, client_user_id")
    .eq("id", clientId).maybeSingle();
  if (cErr) return json({ error: "client lookup: " + cErr.message }, 500);
  // Someone else's client and no such client: one answer, so an id can't be tried out here.
  if (!client || client.tenant_id !== prof.tenant_id) return json({ error: "client not found" }, 404);

  const email = (client.email || "").trim().toLowerCase();
  if (!email) {
    return json({ error: "This client has no email on their record. A sign-in code is tied to an email — add one to the profile first." }, 400);
  }

  const { data: found, error: lErr } = await db.rpc("auth_user_id_by_email", { p_email: email });
  if (lErr) return json({ error: "account lookup: " + lErr.message }, 500);
  let uid = (found as string | null) ?? null;

  // ── Every question first, nothing written (see ONE WORKSPACE ONLY). The two reasons about the
  // coach's own records come before the ones about other workspaces, so a coach who gets one of
  // them learns nothing about the rest. ──────────────────────────────────────────────
  if (client.client_user_id && client.client_user_id !== uid) {
    return json({
      error: "This client record is already attached to a different sign-in account than this email. " +
        "Fix the email on the record, or the account, before handing out a code.",
    }, 409);
  }
  if (uid) {
    const { data: owner, error: oErr } = await db.from("clients")
      .select("id").eq("client_user_id", uid).eq("tenant_id", client.tenant_id).neq("id", client.id).maybeSingle();
    if (oErr) return json({ error: "link check: " + oErr.message }, 500);
    if (owner) return json({ error: "That email's sign-in account already belongs to another client record of yours. Nothing was changed." }, 409);
  }
  const first = await askElsewhere(db, client.tenant_id, email, uid);
  if (first.yes) return cannotGive();

  // ── Account: pre-create it if there is none, exactly as client-invite does ───────────
  let account: "created" | "existed" = "existed";
  if (!uid) {
    const { data: made, error: cuErr } = await db.auth.admin.createUser({
      email,
      email_confirm: false,          // signing in with the code is what confirms them
      user_metadata: { invited_as: client.display_name ?? null },
    });
    if (cuErr) {
      if (/already|exists|registered/i.test(cuErr.message)) {
        const { data: again } = await db.rpc("auth_user_id_by_email", { p_email: email });
        uid = (again as string | null) ?? null;
      } else {
        return json({ error: "account create: " + cuErr.message }, 500);
      }
    } else {
      account = "created";
      uid = made?.user?.id ?? null;
      // createUser writes a bcrypt hash even with no password supplied. The app never uses
      // passwords; strip it so that property does not erode one client at a time.
      if (uid) {
        const { error: pwErr } = await db.rpc("auth_clear_password", { p_user_id: uid });
        if (pwErr) return json({ error: "account create: password strip failed: " + pwErr.message }, 500);
      }
    }
  }
  if (!uid) return json({ error: "The account exists but its id could not be read. Nothing was handed out." }, 500);

  // ── Link the client row to this account on the coach's authority (see header) ──────
  let linked: "linked" | "already" = "already";
  const onRecord = async () => {
    const { data, error } = await db.from("clients")
      .select("id").eq("id", client.id).eq("client_user_id", uid).maybeSingle();
    return !error && Boolean(data);
  };
  const changed = () => json({ error: "This client record changed a moment ago. Nothing was handed out. Reload and try again." }, 409);

  if (!client.client_user_id) {
    const { data: joined, error: uErr } = await db.from("clients")
      .update({ client_user_id: uid, status: "active", updated_at: new Date().toISOString() })
      .eq("id", client.id).eq("tenant_id", prof.tenant_id).is("client_user_id", null).select("id");
    // Someone else's record took this login a moment ago (clients_user_unique).
    if (uErr?.code === "23505") return cannotGive();
    if (uErr) return json({ error: "link: " + uErr.message }, 500);
    if (joined?.length) linked = "linked";
    else if (!(await onRecord())) return changed(); // a second tap may have just linked it, which is fine
  }

  // ── Profile: what the app actually reads to route a signed-in user (see header) ─────
  let profile: "created" | "existed" = "existed";
  if (!first.hasProfile) {
    const { error: piErr } = await db.from("profiles")
      .insert({ user_id: uid, role: "client", tenant_id: client.tenant_id });
    if (piErr && !/duplicate|unique/i.test(piErr.message)) {
      return json({ error: "profile: " + piErr.message, linked }, 500);
    }
    profile = "created";
  }

  // ── The code. The same one the email would have carried. ───────────────────────────
  const { data: link, error: gErr } = await db.auth.admin.generateLink({ type: "magiclink", email });
  if (gErr) return json({ error: "code: " + gErr.message, linked }, 500);
  const code = link?.properties?.email_otp;
  if (!code) return json({ error: "Auth returned no code. Nothing was handed out.", linked }, 500);

  // If the record was deleted meanwhile, Auth may have just made a brand new login for this email,
  // tied to nobody. That code must not leave here.
  if (link?.user?.id !== uid) return changed();
  // List the login before its code leaves. The database holds the record still while it does this,
  // so a record deleted at the same moment either ends the login or stops the code.
  const { data: listed, error: nErr } = await db.rpc("list_coach_code_login", { p_user_id: uid, p_client_id: client.id });
  if (nErr) return json({ error: "note: " + nErr.message }, 500);
  // Last thing before the code leaves: still on this record, and every other-workspace question again.
  // Something elsewhere is answered first and always the same way, whatever else changed.
  const still = listed === true && await onRecord();
  const last = await askElsewhere(db, client.tenant_id, email, uid);
  if (last.yes) return cannotGive();
  if (!still || !last.hasProfile) return changed();

  // ── Audit ───────────────────────────────────────────────────────────────────────────
  const { error: logErr } = await db.from("notification_log").insert({
    tenant_id: client.tenant_id,
    client_id: client.id,
    channel: "in_app",
    template: "coach_signin_code",
    status: "issued",
    consent_snapshot: { issued_by: userId, login: uid, account, linked, profile },
  });

  return json({
    code,
    email: maskEmail(email),
    account,
    linked,
    profile,
    audit_logged: !logErr,
    audit_error: logErr?.message ?? null,
  });
});
