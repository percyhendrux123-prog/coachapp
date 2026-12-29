# Changelog

## 2026-12-28: sign-in codes read out by a coach stay in that coach's workspace

Update both parts, in this order: redeploy the site and `client-signin-code` first, then run the new
migration (`supabase db push`, or paste the file into the SQL Editor) a few minutes later. Between the
two, **Read sign-in code** shows an error and gives out no code, so none can be missed. Don't tap it
in that time: the failed try can cancel a code the client already has.

- **Read sign-in code** gives no code when the email, or its login, has anything in another coach's
  workspace. The coach always sees the same answer. The client can use the emailed code, which needs
  your own email sender and the code line in the email templates (SETUP.md steps 27, 22 and 23).
- A login that got a code this way is tied to that client record. Delete the record, or take the login
  off it, and the login is deleted with its open sessions, unused codes and challenge progress, in any
  workspace. To come back, the person has to be added again and signs in fresh. Archiving a client
  changes nothing.
- Codes given before this update count when the app logged them and the client record still holds that
  login. If you deleted a client after reading them a code, look for their email in Supabase under
  **Authentication > Users** and delete that login if no client uses it.
- 11 new function tests, and 82 checks in `supabase/tests/access_rules.test.sql` (66 before).

## 2026-12-28: access and payment hardening

Update both parts: run the two new migrations (`supabase db push`) and redeploy the functions and site.

- Database: signed-out visitors and other tenants could read pending program drafts (name, email,
  health flags) through a view. Closed. Coaches could write rows onto another coach's clients, and
  edit their own trial date. Closed. File paths must sit in their owner's folder. A login is joined to
  a client record only by its invite. 66 checks in `supabase/tests/access_rules.test.sql`.
- Health answers: an AI connection can add a yes or a medication note, never take one away, and a yes
  the client sends while an AI's form is on its way still holds. Every change is recorded.
- Licensing: a used checkout can no longer reactivate a paused account; the subscription must be live.
  A late run never skips a notice, and an account pauses only after all three have gone out.
- Stripe webhook: answers 503 when it is not configured, and sets up bank payments that clear later,
  and asks Stripe to try again when the welcome email could not go out.
  **Add the event `checkout.session.async_payment_succeeded` to your Stripe webhook.**
- Connect your AI: codes go only to known AI apps (Claude, ChatGPT, Grok, Cursor), work once, and are
  stored sealed. The page no longer says whether an email has an account. Other AI apps: set
  `MCP_REDIRECT_URIS`.
- Texted STOP: works without a sign-in, needs Twilio's signature, and covers every matching client.
- Tests run in CI on Linux and macOS, with the database tests on Linux.
