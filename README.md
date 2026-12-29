<p align="center">
  <a href="https://deployaxiom.com"><img src=".github/deploy-axiom-lockup.svg" alt="Deploy Axiom™" width="420"></a>
</p>

# coachapp

A coaching delivery app for personal trainers and online coaches. Clients get one installed
web app for their program, nutrition, check-ins and messages. The coach gets a ranked view of
what needs a decision, the evidence behind it, and the tools to act on it. One deployment can
host the owner's own coaching business plus white-label tenants for other coaches.

It runs on Supabase (Postgres, auth, storage, edge functions), Netlify (static frontend plus one
function) and, optionally, Stripe, Resend and Web Push. You run it on your own accounts.

## Features

Client app (installable PWA)
- Today view, assigned training program, set-by-set workout logging, exercise substitution requests
- Nutrition: assigned meal plans, meal adherence logging
- Weekly check-ins, body weight and measurements, progress photos
- Messages with the coach, push notifications
- Intake and health screen (PAR-Q) before anything is built
- Resources and coach videos

Coach console
- Home and brief: what needs a decision now, ranked, with the reason shown
- Clients, programs (builder and generator), calendar, inbox, activity ledger
- Meal plan assembly from a meal library with allergen and dietary gates that refuse rather than guess
- Check-in review, with an optional AI-proposed read that never becomes authoritative on its own
- Challenges: public 7-day challenges with daily standards and a sign-up page
- Settings: brand color, logo, app name, client-app switches, onboarding reminders. Check-ins are
  weekly by default; there is no screen to change the rhythm or questions yet (the AI connector can
  set one client's rhythm)
- Connect your own AI: an MCP server (about 90 tools, read and read/write scopes, audit logged) with
  OAuth so assistants such as Claude can work with your coaching data. The app hosts no model of its own.

Platform
- Multi-tenant with row level security on every table; white-label tenants per coach
- A free self-serve plan: a stranger signs up with an email address, gets the intake link by
  email, and gets a week and targets built from their numbers. No coach and no payment. The
  health screen is self-report and nobody reviews it: a yes means "check with your doctor first"
  (the person confirms their own clearance in the app, then a conservative plan is built), and
  pregnancy or an eating-disorder history never gets a self-serve plan. Signups are limited per
  address, per network address and per day (`SYSTEM_SIGNUP_DAILY_CAP`, default 50)
- Optional Stripe flows: coaching checkout, white-label licensing with a monthly hosting fee and a
  notice-then-suspend grace policy
- Trainerize export import
- Scheduled jobs for onboarding reminders, license reconciliation and an owner digest

## Which version this is

This is the app as of 2026-11-14 plus the fixes in [CHANGELOG.md](CHANGELOG.md). The version we run
has moved on since then. The difference that matters most: ours has a newer food-allergy check
that covers ingredients, swaps and backup meals, and marks meals nobody has checked. It is not here
yet. Read every plate yourself before giving it to a client with an allergy.

## What is not included

- No content beyond a small sample pack. [starter-content/](starter-content/README.md) has three
  sample programs and one sample meal plan, written for this repository (sample content, edit
  before use). There is no meal library, no exercise video library, no educational articles. The
  Content and Knowledge pages are placeholders for your own material.
- No hosted service, no accounts, no data. You bring your own Supabase, Netlify and Stripe accounts.
- No AI model or API key. The optional check-in read generator calls the Anthropic API with your key.
- No legal review. The waiver and health screen text in `src/content/` is a starting point, not
  legal advice. Have it reviewed for your jurisdiction before you use it with clients.
- No support. Nobody runs a help desk for your copy or watches it for you. Issues welcome: report
  bugs and unclear steps as [GitHub issues](https://github.com/percyhendrux123-prog/coachapp/issues).

## Get your own copy (no code)

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/percyhendrux123-prog/coachapp)

Three steps: open this page, click the button, follow [SETUP.md](SETUP.md). SETUP.md is written for
someone who has never deployed anything: free Supabase and Netlify accounts, one database file
pasted into the Supabase SQL editor, three values pasted into the button's form. No terminal.

| Guide | What it covers |
| --- | --- |
| [SETUP.md](SETUP.md) | Putting your own copy online, about 45 minutes |
| [FIRST-HOUR.md](FIRST-HOUR.md) | Your first client, from Add client to their first check-in, with screenshots |
| [starter-content/](starter-content/README.md) | Three sample programs and a sample meal plan to load (sample content, edit before use) |
| [COSTS.md](COSTS.md) | What the free Netlify and Supabase plans include, where they stop, and Stripe's fees (read 2026-11-12) |

The button asks for:

| Name | What it is |
| --- | --- |
| `VITE_SUPABASE_URL` | Your Supabase Project URL, `https://<ref>.supabase.co` (Project Overview, Copy next to the address) |
| `VITE_SUPABASE_ANON_KEY` | Your Supabase Publishable key, starts with `sb_publishable_` (Project Settings > API Keys). A legacy anon public `eyJ...` key is also accepted; never use a Secret or service_role key. Keep this variable name for either public-key format. |
| `SUPABASE_ACCESS_TOKEN` | A Supabase access token (scoped to the project, Full access, no expiry), so each production deploy can install the server functions |

On Netlify the build runs `scripts/netlify-build.mjs`: it checks those values and stops with a plain
message if one is wrong, builds the app, writes the site address into `/.well-known/`, and on
production deploys installs every function in `supabase/functions/` with the Supabase CLI and sets
`APP_ORIGIN` / `ALLOWED_ORIGINS`. Set `SKIP_FUNCTION_DEPLOY=1` to deploy functions yourself instead.

### API-key compatibility

The build accepts a publishable key or a legacy anon JWT with `role: "anon"`. This is a local
format/safety check, not proof that the key belongs to your project or that a hosted request works.
The old `eyJ`-only requirement was in the build script, not in `createClient`.

There is a separate Edge Function gateway boundary. The locked Supabase JS SDK sends the public
key in both `apikey` and `Authorization: Bearer ...` when nobody is signed in. After sign-in it
sends the user's session JWT in `Authorization` instead. The Netlify `/mcp` proxy always sends the
public key as Bearer and sends the real connector token separately in `x-api-key`.

[Supabase's authorization-header reference](https://supabase.com/docs/guides/functions/auth-headers)
documents migration compatibility for publishable keys at the `verify_jwt` gateway. Its
[migration guide](https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys) also
warns about JWT-only gateways. On a gateway that rejects non-JWT API keys, signed-out calls to
`intake-submit` (including health-screen links), `license-checkout`, `coaching-provision`, and
the `/mcp` proxy can fail with `401` / `Invalid JWT`
before the handler runs: those functions still deploy with gateway JWT verification. A publishable
key is not a user JWT and never replaces sign-in or a connector token.

Observed 2026-11-12 on a hosted project: signed-out POSTs to `intake-submit` and the then-current self-serve checkout, both deployed
with gateway JWT verification and sent with a publishable key, reached the handler (it answered with its
own validation error, not `401 Invalid JWT`). Check those paths on your own project before inviting clients. The tests exercise local key
validation and request headers, not a hosted Supabase gateway. No gateway flags or handler
authorization checks were loosened for this change. If your gateway rejects publishable keys,
a still-enabled legacy anon key is only a temporary fallback; a developer must review each
function's own authorization before changing its gateway setting. Never use a secret key as a
workaround or disable JWT verification globally.

**This is not a complete retirement migration.** Edge Functions still read Supabase's legacy
`SUPABASE_ANON_KEY` / `SUPABASE_SERVICE_ROLE_KEY` environment variables (for example,
`supabase/functions/_shared/challenge.ts`), and the optional Netlify OAuth flow uses
`SUPABASE_SERVICE_ROLE_KEY`. Those server-side reads need a separate migration and verification
before legacy keys can be disabled. Changing `VITE_SUPABASE_ANON_KEY` alone does not do that.

## Requirements (developer setup)

- Node.js 20.19+ or 22.12+ and npm
- A Supabase project and the Supabase CLI
- A Netlify site and the Netlify CLI (or any static host plus a place to run the one Netlify function)
- Optional: Stripe, Resend (email), a VAPID key pair (Web Push), Deno (to run the edge function tests)

## Developer setup

1. Install and build locally

   ```sh
   npm ci
   cp .env.example .env      # fill in VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY
   npm run dev
   ```

2. Database

   ```sh
   supabase link --project-ref <your-project-ref>
   supabase db push                         # applies supabase/migrations in order
   psql "$DATABASE_URL" -f supabase/seed.sql   # reference vocabulary for intake parsing
   ```

   Without a terminal: paste `supabase/setup/database.sql` into the SQL editor and run it once. It
   is every migration plus the seed in one transaction, and it records the migrations as applied
   so a later `supabase db push` only applies new ones. It is generated; after adding a migration
   run `node scripts/build-setup-sql.mjs` (the test suite fails if you forget).

   The migrations expect Supabase's usual API grants ("Automatically expose new tables" ticked
   when the project was created). `database.sql` turns them on for its own run and then restores
   the project's setting, so it works either way. `supabase db push` does not: on a project
   created with that box unticked, several tables and functions end up with no grants for
   `anon`, `authenticated` and `service_role`, and the app fails with "permission denied". Use
   `database.sql` for a fresh project in that case.

   `00000000000000_initial_schema.sql` creates the full schema, storage buckets and policies. The
   later files are forward migrations. Then create two vault secrets used by scheduled jobs and the
   coach push trigger (see `.env.example`), and optionally run `supabase/setup/schedule_jobs.sql`.

3. Edge functions

   ```sh
   supabase secrets set APP_ORIGIN=https://app.example.com CRON_SECRET=<random> ...
   supabase functions deploy <name>          # or: SUPABASE_PROJECT_REF=<ref> npm run deploy:fn <name>
   ```

   Every secret is listed in `.env.example`. Functions with a `config.toml` that disables JWT
   verification handle their own authorization.

4. Frontend on Netlify

   Set the `VITE_*` variables and the Netlify function variables from `.env.example` in your site
   settings, then deploy (`netlify deploy --prod --build`, or `npm run deploy:frontend`, which refuses
   to deploy from a dirty git tree). The two files in `public/.well-known/` (OAuth discovery for AI connectors) get the
   site address written in at build time on Netlify; on another host, edit them to your domain.

5. Make yourself the owner

   Sign in once with your email, edit the email in `supabase/setup/bootstrap_owner.sql`, and run it.
   This creates the owner tenant (slug `owner`) and links your account as its coach.

6. Stripe (optional)

   Create your products and prices, set the `STRIPE_PRICE_*` and `STRIPE_PRODUCTS_*` secrets, and
   point a webhook for `checkout.session.completed` and `checkout.session.async_payment_succeeded` at the `stripe-webhook` function. Any checkout
   whose price is not configured refuses with a clear error instead of charging.

## Development

```sh
npm run lint
npm run build
npm test                 # Node tests (frontend, MCP contracts, OAuth function)
npm run test:edge        # Deno tests for the edge functions (needs Deno)
npm run test:db          # database tests on a throwaway local Postgres 17
```

Database tests live in `supabase/tests/`. `npm run test:db` builds a throwaway database on a local
Postgres 17 from every migration, runs them all and drops it. Never run them against a database with
real clients in it. `access_rules.test.sql` is the one to extend when you add a table: it signs in
as a coach, a client and a stranger and tries to reach other people's rows and files.

## Known limits

- **Knowing whether an email has an account.** This app's own pages answer the same either way, but
  Supabase's public sign-in endpoint does not when sign-ups are closed, and it is outside this
  code. Turning on CAPTCHA in Supabase (Authentication > Attack Protection) slows that down.
- **An AI connection is only as safe as the AI app.** Whoever holds a connector token acts at its
  level until it is revoked. Keep tokens read-only unless the AI must write; revoke on the AI tab.
- **An AI's form and the client's, at the same moment.** If the client answers yes in the app while a plan
  from their AI's form is already being published, the yes is kept and holds everything after it, but
  that one plan may already be out.
- **Paying again before the pause.** A coach who buys a new hosting subscription while the late-payment
  notices are still running is told the app is live, but the new subscription is attached only after the
  account pauses and they open the same confirmation link again.
- **A client of two coaches on one install.** Neither coach can read them a sign-in code; the emailed
  code works, once SETUP.md steps 27, 22 and 23 are done (your email sender, the code in the emails).
- **A login tied to a coach's code.** When the client leaves that coach's record the login is deleted,
  and any challenge they joined in another workspace goes with it. A request that is refused at the very
  last check can also leave the login tied, though no code was shown.
- **Refunds.** A license checkout that was paid and later refunded still reads as paid. Access ends
  when its subscription does, so cancel the subscription when you refund.
- **Files already named by older rows.** The file-path rule applies to rows written after
  `20261228150000_close_access_gaps.sql`; the AI connector re-checks the path on every link it makes.
- **Texting is not built.** `sms-inbound` records STOP, HELP and START; nothing sends texts, and the
  phone-check functions are switched off until a server function makes and sends the code.

## Contributing

Issues welcome, including "I got stuck at step N" reports. Changes are welcome too. Open an issue
first for anything larger than a small fix, keep each pull
request to one change with tests, and never commit real client data or secrets. The full guide is in
[CONTRIBUTING.md](CONTRIBUTING.md). Security problems: see [SECURITY.md](SECURITY.md).

## License

MIT. See `LICENSE`. Names and marks are not licensed; see `TRADEMARKS.md`.

---

Built by [Deploy Axiom™](https://deployaxiom.com). The code is MIT licensed. The Deploy Axiom name and logo are trademarks of Deploy Axiom LLC and are not covered by the licence; see [TRADEMARKS.md](TRADEMARKS.md).
