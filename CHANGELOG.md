# Changelog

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
