# Hosted mode

Pulse runs two ways from the same code:

| | Self-hosted (default) | Hosted |
|---|---|---|
| Who it's for | A team running Pulse on its own machine | Anyone trying Pulse without running it |
| Sign-in | None | Google |
| Data | One site, `default` | One or more sites per account, each kept apart |
| Sending spans | `POST /api/spans`, open (or `PULSE_INGEST_KEY`) | `POST /api/spans` with the site's ingest key |
| Turn on with | nothing | `PULSE_MODE=hosted` plus the settings below |

Self-hosted installs keep working exactly as before. An existing
`spans.duckdb` is migrated on first start: every span, alert, eval case and
advisor note is placed in the `default` site.

## How the hosted app works

1. A visitor signs in with Google (authorization-code flow with PKCE; the ID
   token's issuer, audience, expiry, nonce and verified email are checked).
2. On first sign-in they land on **Account** and add a **site**: one
   application whose spans they want to watch. Pulse shows a site **ingest
   key** once; only its SHA-256 hash is stored.
3. Their application sends spans with that key:

   ```bash
   DASHBOARD_URL=https://pulse.example.com
   PULSE_API_KEY=pulse_…        # the site's ingest key
   ```

   `@pulse/telemetry` adds `Authorization: Bearer $PULSE_API_KEY` to every
   batch. Any other sender can POST the same body to `/api/spans` with that
   header. An app that already emits OpenTelemetry can instead point its
   exporter at `/api/otlp/v1/traces` with the same key; see
   [OTEL.md](./OTEL.md).
4. The key decides the site, so a sender can only write to its own site.
   Observe, Alerts, Debug and Verify show the site picked on the Account page.
   The detector cron runs per site, against that site's baselines (which start
   from the shipped `data/baselines.json` until the site reseeds its own).
5. **Load demo data** on the Account page fills the current site with sample
   traces and alerts, so a visitor can look around before wiring anything up.

The eval runner works against a hosted site too: set `DASHBOARD_URL` and
`PULSE_API_KEY` and run `pnpm evals`. A site's ingest key can therefore read
and update that site's eval cases as well as send spans.

### Account management

On **Account** a signed-in user can add, rename, switch between and delete
sites; make and revoke ingest keys (up to 10 live per site); load demo data;
sign out; and delete their account, which removes every site they own and its
data.

### Security notes

- Sessions are random 256-bit tokens in an `HttpOnly`, `SameSite=Lax` cookie
  (`Secure` on https); the database stores only their hash. They last 30 days.
- Cookie-authenticated writes must carry an `Origin` matching
  `PULSE_PUBLIC_URL`.
- Spans are keyed on `(site_id, span_id)`, so a reused span id can't overwrite
  another site's span. Every query and update filters on the site.
- Asking for another site's data by id returns 403.

## What you need to run it

| Setting | What it is |
|---|---|
| `PULSE_MODE=hosted` | Turns hosted mode on |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | A Google OAuth client of type *Web application* |
| `PULSE_PUBLIC_URL` | The public https address, e.g. `https://pulse.example.com` |
| `PULSE_SESSION_SECRET` | 32+ random characters (`openssl rand -base64 48`) |
| `PULSE_ALLOWED_EMAIL_DOMAINS` | Optional allow-list, e.g. `acme.com` |
| `SPANS_DB_PATH` | Where the DuckDB file lives; put it on a persistent disk |

In the Google Cloud console, the OAuth client's **authorized redirect URI** is
`$PULSE_PUBLIC_URL/api/auth/google/callback`, and the consent screen needs the
`openid`, `email` and `profile` scopes only.

DuckDB is a single file opened by one process, so the hosted app runs as **one
instance with a persistent disk** (a small VM, or a container platform with a
volume). Moving to a shared database (Postgres or ClickHouse) is the step that
would let it scale out.

`GET /api/health` reports the mode and, in hosted mode, names any missing
settings (never their values).
