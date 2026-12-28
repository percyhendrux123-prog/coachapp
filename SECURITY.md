# Security

## Reporting a problem

Please do not open a public issue for a security problem. Use the repository's private
vulnerability reporting (GitHub: Security tab, "Report a vulnerability") and include the steps to
reproduce it. You will get an acknowledgement, and a fix or a decision, as soon as the maintainers
can manage. This is a volunteer project with no bounty.

## Running it safely

- This app stores health information (health screens, medications, injuries, body metrics,
  progress photos). You are responsible for how you collect, store and handle it under the law that
  applies to you.
- Keep the Supabase service role key, Stripe secret key and every other secret in Supabase or
  Netlify secrets only. Only `VITE_*` values belong in the frontend, and only public ones.
- A checkout reactivates a paused coach account only when it is new to that account and its
  subscription is live in Stripe at that moment.
- Row level security is enabled on every table, and a view must be created with
  `security_invoker = on` or it ignores those rules. Do not disable it or add broad policies to make
  something work; add a narrow policy or a `security definer` function with an explicit check.
- Connector tokens for AI assistants are stored as hashes. During sign-in the token waits, for up to
  five minutes, sealed with the server's own key and the one-time code; only a hash of that code is
  stored, so the table alone opens nothing. Codes go only to known AI apps and the person's own computer. Give an assistant read scope unless it
  needs to write, and revoke tokens you no longer use.
- An AI connection can add a yes or a medication note to a health screen, never take one away. The
  connector refuses it, and so does the database for any caller using the service key. Every change
  to a health answer is kept in `health_answer_changes`, which only that coach can read. A first
  screen keyed in by an AI (a phone consult) is marked and recorded, but nothing can tell whether
  the client really said it.
- `sms-inbound` accepts only requests signed by Twilio and refuses until `TWILIO_AUTH_TOKEN` is set.
- Run the database tests in `supabase/tests/` against a branch or local database, never one that
  holds real clients.
- The self-serve plan's health screen is self-report and nobody at the app reviews it. A yes on a
  doctor-first question holds the plan until the signed-in person confirms, in the app, that
  their own doctor or licensed health professional cleared them; that confirmation is recorded
  (`health_screen_attestations`) and only the database function `attest_my_health_screen` can
  write it, with the person's own session. No coach, connector token, AI assistant or service key
  can confirm it. A screen with pregnancy, an eating-disorder history, or any answer the table does
  not know never gets a self-serve plan. It is still self-report: the person can answer the
  intake again (a held or not-eligible screen does not start the 28-day re-intake clock), and the
  app cannot know whether the new answers are true. While the latest screen is on hold, the AI
  connector cannot re-answer it.
- The free signup (`system-signup`) never returns the intake link to the browser; it goes by email
  only. It answers the same way for a new address and one that already has a plan, so it cannot
  be used to find out who has an account (response times still differ a little between a new
  and an existing address). Limits: one email per address per 24 hours, 5 tries an hour per
  network address (stored only as a keyed hash), and `SYSTEM_SIGNUP_DAILY_CAP` a day. The
  per-network-address limit reads `cf-connecting-ip`, then `x-real-ip`, then the last
  `x-forwarded-for` entry. That is right on Supabase's hosted edge; on any other host, check which
  header your proxy sets and overwrites before relying on it. `APP_ORIGIN` must be set: the
  email links are built from it, and signup refuses without it.
