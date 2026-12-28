// sms-inbound — P4 §3 carrier webhook for STOP / HELP / START. Public endpoint
// (verify_jwt=false: a phone carrier has no app sign-in), so the carrier's own signature is
// the check. Reconciles carrier opt-out with the in-app toggle so the two can never
// disagree. Outbound SMS is not switched on in this app; an inbound STOP must still count.
//
// Settings: TWILIO_AUTH_TOKEN, and SMS_WEBHOOK_URL = the exact address typed into Twilio
// (default: this project's /functions/v1/sms-inbound). Fails closed: no token → 503 and no
// writes. A save that fails answers 500, never "you are unsubscribed".
import { createClient } from "npm:@supabase/supabase-js@2";
import { notificationAppName } from "../_shared/notification-brand.ts";
import { sameSignature, twilioSignature } from "./signature.ts";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const AUTH_TOKEN = Deno.env.get("TWILIO_AUTH_TOKEN") || "";
const WEBHOOK_URL = Deno.env.get("SMS_WEBHOOK_URL") || `${Deno.env.get("SUPABASE_URL")}/functions/v1/sms-inbound`;
const MAX_BODY = 20_000;

const STOP = ["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"];
const EMPTY = "<Response></Response>";

const must = (r: { error: { message: string } | null }) => { if (r.error) throw new Error(r.error.message); };

Deno.serve(async (req) => {
  if (req.method !== "POST") return xml(EMPTY, 405);
  if (!AUTH_TOKEN) {
    console.error("sms-inbound: TWILIO_AUTH_TOKEN is not set; refusing");
    return xml(EMPTY, 503);
  }
  try {
    const raw = await req.text();
    if (raw.length > MAX_BODY) return xml(EMPTY, 413);
    const form = new URLSearchParams(raw);
    const expected = await twilioSignature(AUTH_TOKEN, WEBHOOK_URL, [...form.entries()]);
    if (!sameSignature(expected, req.headers.get("x-twilio-signature") || "")) return xml(EMPTY, 403);

    const keyword = (form.get("Body") || "").trim().toUpperCase();
    const phone = (form.get("From") || "").trim();
    if (!phone) return xml(EMPTY);

    // One number can sit on more than one client row (a self-serve buyer who later took
    // coaching, two coaches). A STOP covers all of them.
    const found = await admin.from("clients").select("id, tenant_id, notif_channels").eq("phone_e164", phone);
    must(found);
    const rows = (found.data ?? []) as { id: string; tenant_id: string; notif_channels: Record<string, unknown> | null }[];
    const cfg = rows.length
      ? (await admin.from("tenant_config").select("app_name").eq("tenant_id", rows[0].tenant_id).maybeSingle()).data
      : null;
    const appName = escapeXml(notificationAppName(cfg?.app_name));
    const event = (c: (typeof rows)[number], event_type: string, extra = {}) =>
      admin.from("consent_events").insert({
        tenant_id: c.tenant_id, client_id: c.id, event_type, channel: "sms", phone_e164: phone, source: "sms_inbound", ...extra,
      });

    if (STOP.includes(keyword)) {
      // Every row is tried before a failure is reported, so one bad row cannot leave the
      // others still opted in. The carrier's retry repeats this safely.
      const failed: string[] = [];
      for (const c of rows) {
        const wasOn = c.notif_channels?.sms === true;
        const up = await admin.from("clients").update({
          notif_channels: { ...(c.notif_channels || {}), sms: false },
          // sms_consent_at stays: it is the proof consent was once given. The withdrawal is
          // recorded beside it here and in consent_events.
          sms_opted_out_at: new Date().toISOString(),
        }).eq("id", c.id).eq("phone_e164", phone).select("id");
        if (up.error) { failed.push(up.error.message); continue; }
        if (!up.data?.length) continue; // its number changed since it was read: not this person's record now
        const ev = await event(c, "stop_keyword", { prior_state: { sms: wasOn }, new_state: { sms: false } });
        if (ev.error) failed.push(ev.error.message);
      }
      if (failed.length) throw new Error(`opt-out not fully saved: ${failed.join("; ")}`);
      return xml(`<Response><Message>${appName}: You are unsubscribed. No more messages will be sent. Reply START to re-subscribe.</Message></Response>`);
    }

    if (keyword === "HELP") {
      for (const c of rows) must(await event(c, "help_keyword"));
      return xml(`<Response><Message>${appName}: For help contact your coach in-app. Msg and data rates may apply. Reply STOP to opt out.</Message></Response>`);
    }

    if (["START", "UNSTOP", "YES"].includes(keyword)) {
      // Re-subscribe requires a fresh in-app opt-in with disclosures; here we only log the
      // inbound intent (P4: never a silent flip back on).
      for (const c of rows) must(await event(c, "start_keyword"));
      return xml(`<Response><Message>${appName}: To turn texts back on, re-enable SMS in your app settings.</Message></Response>`);
    }

    return xml(EMPTY);
  } catch (e) {
    console.error("sms-inbound:", (e as Error).message);
    return xml(EMPTY, 500);
  }
});

function escapeXml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]!));
}
function xml(s: string, status = 200) {
  return new Response(s, { status, headers: { "Content-Type": "application/xml" } });
}
