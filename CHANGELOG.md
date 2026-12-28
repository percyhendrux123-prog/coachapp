# Changelog

## 2026-12-28: access and payment hardening

Update both parts: run the new migration (`supabase db push`) and redeploy the functions and site.

- Database: signed-out visitors and other tenants could read pending program drafts (name, email,
  health flags) through a view. Closed. Coaches could write rows onto another coach's clients, and
  edit their own trial date. Closed. File paths must sit in their owner's folder. 60 checks in
  `supabase/tests/access_rules.test.sql`.
- Licensing: a used checkout can no longer reactivate a paused account; the subscription must be live.
- Stripe webhook: answers 503 when it is not configured, and sets up bank payments that clear later.
  **Add the event `checkout.session.async_payment_succeeded` to your Stripe webhook.**
- Connect your AI: codes go only to known AI apps, work once, and are stored sealed. The page no
  longer says whether an email has an account. Other AI apps: set `MCP_REDIRECT_URIS`.
- Texted STOP: works without a sign-in, needs Twilio's signature, and covers every matching client.
- Tests run in CI on Linux and macOS, with the database tests on Linux.
