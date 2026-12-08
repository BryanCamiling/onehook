# OneHook

One universal webhook link that passes every call on to many company webhooks. Open source, built by [Creative ISAAC](https://creativeisaac.co).

This build wears the NextGen Partners brand. See [Branding](#branding) to dress it for someone else.

You have a system that can only send a webhook to one URL, and three companies who each need to receive it. Put each company's webhook URL in a row. OneHook gives you one link. Anything sent to that link is delivered, unchanged, to every row.

```
                              ┌─ row 1  Company A   https://a.example/hook
sender ──▶ your OneHook link ─┼─ row 2  Company B   https://b.example/hook
                              └─ row 3  Company C   https://c.example/hook
```

![The OneHook dashboard: one link at the top, a numbered row per company, and a log of recent calls](docs/dashboard.png)

## What it does

- **One link, many rows.** Create a link, add as many company webhooks as you need, switch any row on or off.
- **Passes the call on untouched.** Same method, same body byte for byte, same query string, content type and custom headers. Signature headers (Stripe, GitHub, HubSpot and so on) still verify at the far end.
- **Answers the sender straight away**, then delivers in the background, so one slow company never holds up the others.
- **Retries by itself.** A row that is down or answers 5xx/429 is retried on a growing delay (10s, 1 min, 5 min, 30 min by default). Pending deliveries are stored in the database and survive a restart.
- **Shows what happened.** Each call lists every row with delivered, retrying or failed, the status code and the error. Any delivery can be sent again by hand.
- **Test one row by itself.** Check a new company's webhook without calling the others, even before the row is switched on. Or send a test call to every row at once.
- **See each row's health at a glance.** Every row shows its last result, and the dashboard counts the last 24 hours of calls, deliveries, retries and failures.
- **A getting-started checklist** that ticks itself off as you add rows, test them and receive the first real call.
- **Several links.** Run separate links for separate groups of companies.

## Two ways to run it

| | Your own server | Vercel + Supabase |
| --- | --- | --- |
| Runs as | one long-lived Node process | a Vercel Function, woken by each call |
| Stores data in | a local SQLite file, or Postgres | Supabase Postgres |
| Retries are sent by | a built-in worker, on time to the second | a once-a-minute tick scheduled in Supabase |
| Needs | Node 22.13+ and nothing else | a Vercel project and a Supabase project |

It is the same code and the same dashboard either way.

## Run it on your own server

Needs Node.js 22.13 or newer. With the default SQLite storage there is nothing to install.

```bash
git clone https://github.com/BryanCamiling/onehook.git
cd onehook
cp .env.example .env      # set ADMIN_PASSWORD
npm start
```

Open http://localhost:3000, sign in, create a link and add your rows.

If you leave `ADMIN_PASSWORD` empty, OneHook generates one and prints it in the terminal on start.

To store data in Postgres instead of a file, run `npm install` once and set `DATABASE_URL`. The tables are created for you.

### With Docker

```bash
cp .env.example .env      # set ADMIN_PASSWORD and PUBLIC_BASE_URL
docker compose up -d
```

Data is kept in the `onehook-data` volume.

### Putting it on the internet

Webhook senders need a public HTTPS address. Any host that keeps a Node process alive and gives it a persistent disk will do: a small VPS, Railway, Render, Fly.io, or your own server behind Caddy or nginx. Set these two when it sits behind a proxy or platform:

```
PUBLIC_BASE_URL=https://hooks.yourdomain.com
TRUST_PROXY=true
```

## Run it on Vercel + Supabase

1. **Create a Supabase project.** Open its Connect dialog and copy the **Transaction pooler** connection string (the one on port 6543), with your database password filled in.
2. **Import this repository into Vercel.** No build settings are needed; `vercel.json` covers it.
3. **Add three environment variables** in the Vercel project:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | the Supabase connection string from step 1 |
   | `ADMIN_PASSWORD` | the password you will sign in to the dashboard with |
   | `CRON_SECRET` | a long random value, for example from `openssl rand -hex 32` |

4. **Deploy**, then open your production address and sign in. The first request creates OneHook's tables.
5. **Schedule the tick.** Open `supabase/schedule.sql`, replace the two placeholders with your production address and your `CRON_SECRET`, and run it once in the Supabase SQL editor.

Step 5 matters. A Vercel Function only runs when something calls it. The first delivery attempt goes out right after each call arrives, but retries and history clean-up happen on the tick. Without it, a failed delivery stays "retrying" until the next incoming call wakes the function.

Things that differ from the server version:

- **Retry timing rounds up to the next minute.** A retry due in 10 seconds goes out on the following tick.
- **Use your production address as the link.** Preview deployments usually sit behind Vercel's own sign-in, so outside senders cannot reach them.
- **Each invocation works for up to 60 seconds** (`maxDuration` in `vercel.json`). Whatever is left is picked up by the next tick.
- **The dashboard refreshes its call log every few seconds while it is open**, and each refresh is a function call. Close the tab when you are not watching.

### What it creates in Supabase

Use the transaction pooler connection string (port 6543). OneHook sends every query in a single step and never holds a transaction open between steps, which is what a transaction pooler needs: a pooled connection is lent to many clients, and a query left half-sent on it would stall whoever is given it next.

Six small tables in their own schema, `onehook`, kept out of `public` so Supabase's auto-generated API does not expose them. Row level security is switched on for every table with no policies, and the `anon` and `authenticated` roles have no access to the schema. Only the database connection in `DATABASE_URL` can read or write them.

## Using the link

Send to it exactly as you would send to any one of the companies:

```bash
curl -X POST "https://hooks.yourdomain.com/h/<token>" \
  -H "Content-Type: application/json" \
  -d '{"lead": "Jane Doe", "source": "website"}'
```

The reply comes back immediately:

```json
{ "ok": true, "event_id": "6f0c…", "destinations": 3 }
```

Details:

- `POST`, `PUT`, `PATCH`, `DELETE` and `GET` are passed on. `HEAD` and `OPTIONS` are answered by OneHook itself.
- Query parameters on your link are added to each row's URL.
- Each forwarded call carries `X-OneHook-Event-Id`, `X-OneHook-Delivery-Id` and `X-OneHook-Attempt`. A company can use the event id to ignore a duplicate if a retry arrives twice.
- Cookies, connection headers (`Host`, `X-Forwarded-For` and so on) and headers added by the hosting platform are not passed on or stored.
- A row counts as delivered on any 2xx answer. 4xx answers and redirects are marked failed and not retried, because sending the same thing again will not fix them.

### What it cannot do

- **Setup handshakes.** Some senders (Meta, Slack, Microsoft Graph) first send a challenge and expect a specific value echoed back. OneHook answers with its own reply, so it cannot complete that handshake for you.
- **Return a company's reply to the sender.** The sender only ever sees OneHook's acknowledgement.
- **Per-company accounts.** There is one dashboard password. Everyone who has it can see and edit every link.

## Keeping it running

These are for the people who run OneHook, not for the companies on the rows.

### Seeing at a glance which rows got a call

Each row takes a colour from the last call it was sent: a green edge if the company accepted it, a red edge if it did not (it failed, or the row is paused and the call is held), and a sand edge while it is still being sent or retried. Green means the company answered with a 2xx. By itself that does not say what the company's system then did with the call.

A company can say so in its reply. If the reply is JSON with `"acted": true` or `"acted": false` (and an optional `"did"` or `"reason"`), OneHook shows **Triggered** in green or **Not triggered** in red for that row, with the reason. An n8n workflow can do this with a Respond to Webhook node placed right after the step that decides whether the call is one it handles. When the body of a call names its event (`"event": "estimate.completed"`), the call log shows that name too.

### Sending each kind of call to the right row only

By default every row is sent every call. Press **Rules** on a row to change that: the row can be sent **only** the kinds you list, or **every kind except** the ones you list. The kind is the `event` named in the body of a call, such as `estimate.completed`. Two rows can share a link this way without both acting on the same call: one takes only `estimate.completed`, the other takes everything except it.

A call that does not name its kind only goes to rows that take every call, or every call but a list. Test calls from the dashboard go to every row that is on, whatever its rule, because they test the connection. A call the rule left out shows as **Not sent** for that row in the call log.

### Alerts when a row stops answering

Open **Alerts** in the top bar and paste in one address. When a row fails 3 times in a row, OneHook posts a message there. It posts again if the row is paused, and again when the row is answering. The message is JSON with a `text` field, so a Slack incoming webhook takes it as it is. An n8n, Make or Zapier webhook can read the other fields (`kind`, `link`, `row`, `failures`, `last_error`) and send an email or a text instead.

Test calls never count against a row. A real service often rejects a made-up test body, and that is not an outage.

### A row that keeps failing is paused, and its calls are kept

After 10 failed attempts in a row, and only once the row has been failing for 15 minutes, OneHook switches the row off by itself. A short outage in a busy minute pauses nothing.

While a row is paused, every real call still goes to the other rows as usual. The paused row's copy is stored and marked **Held**. When the company is back, press **Resume** on the row: it is switched on and everything it missed is sent, oldest first.

Both numbers are in the Alerts panel. Set either to 0 to switch it off.

### Sending a call again

- **One call, one row:** open the call and press **Send again** next to the row.
- **One call, every row:** open the call and press **Send this call again to every row**. The same body, headers and query string go out. Each company can spot the repeat from `X-OneHook-Event-Id`, which stays the same.
- **Everything a row missed:** when a row has failed calls from the last 7 days, a **Resend** button appears on it.

Call history is kept for `RETENTION_DAYS` (7 by default). A call that has been cleared out cannot be sent again.

### Only accept calls from your sender

Anyone who has the link can send to it. Under the link, open **Only accept calls from your sender** and pick one:

- **Secret header.** The sender adds a header (`X-OneHook-Secret` by default, or `Authorization: Bearer ...`) with a secret you choose. OneHook checks it and removes it before passing the call on, so the companies never see it.
- **Signature.** For senders that sign each call. The header carries the HMAC-SHA256 of the body, in hex or base64, with or without a `sha256=` prefix. It is passed on, so each company can check it too.

A call that fails the check gets a 401, is not stored and is not passed on. The dashboard shows how many were refused. Put the secret into the sender before you switch the check on, or right after: until the sender has it, its own calls are refused too.

### Giving OneHook a database of its own

If OneHook shares a Postgres database with another app, `scripts/move-database.js` copies its links, rows, settings and call history into a new one. The steps are in [docs/own-database.md](docs/own-database.md).

## Settings

All settings are environment variables. `.env.example` lists them with defaults.

| Variable | Default | What it does |
| --- | --- | --- |
| `ADMIN_PASSWORD` | generated on a server, required on Vercel | Dashboard password |
| `DATABASE_URL` | empty | Postgres connection string. Empty means a local SQLite file |
| `DATABASE_SCHEMA` | `onehook` | Postgres schema that holds the tables |
| `DATABASE_QUERY_TIMEOUT_MS` | `15000` | How long one database query may take before it is tried once more on a new connection |
| `CRON_SECRET` | empty | Protects `/api/cron/tick`. Required on Vercel |
| `PORT` | `3000` | Port to listen on (server) |
| `DATA_DIR` | `./data` | Where the SQLite file lives (server) |
| `PUBLIC_BASE_URL` | from the request | Address used when showing your link |
| `TRUST_PROXY` | `false`, always on for Vercel | Read the client address and protocol from `X-Forwarded-*` |
| `ALLOW_PRIVATE_DESTINATIONS` | `false` | Allow rows that point at localhost or private networks |
| `MAX_BODY_BYTES` | `1048576` | Largest call accepted (1 MB) |
| `DELIVERY_TIMEOUT_MS` | `15000` | How long to wait for a company to answer |
| `MAX_ATTEMPTS` | `5` | Tries per row before a delivery is marked failed |
| `RETRY_DELAYS_SEC` | `10,60,300,1800,7200` | Wait before each retry |
| `DELIVERY_CONCURRENCY` | `10` | Deliveries in flight at once |
| `RETENTION_DAYS` | `7` | Days of call history to keep (`0` keeps everything) |
| `MAX_DESTINATIONS_PER_HUB` | `50` | Most rows on one link |
| `ALERT_WEBHOOK_URL` | empty | Where alerts are posted. A starting value: the Alerts panel overrides it |
| `ALERT_AFTER_FAILURES` | `3` | Failed attempts in a row before an alert. `0` never alerts. Also set in the Alerts panel |
| `PAUSE_AFTER_FAILURES` | `10` | Failed attempts in a row before a row is paused. `0` never pauses. Also set in the Alerts panel |
| `PAUSE_MIN_FAILING_MINUTES` | `15` | A row is only paused once it has been failing for this long |
| `SESSION_SECRET` | generated | Signs dashboard sessions |

## Security notes

- **The link is the key.** Anyone who has it can send calls through it. If it leaks, press Regenerate and the old one stops working.
- **Private networks are blocked.** Rows cannot point at localhost, private IP ranges or cloud metadata addresses, and the check is repeated on the address actually connected to, so a hostname cannot be swapped after it is saved. Redirects are never followed.
- **Call history holds real payloads.** Bodies and headers are stored for `RETENTION_DAYS` so retries and the log work. Keep the database private and the retention short if the payloads are sensitive. `Authorization` and API-key headers are hidden in the dashboard but are stored, because they have to be passed on.
- **Serve the dashboard over HTTPS** in production. The session cookie is HttpOnly and SameSite=Strict, and is marked Secure when the request arrives over HTTPS.
- Sign-in is limited to 10 attempts per address per 15 minutes.
- On Vercel, `/api/cron/tick` only answers to the `CRON_SECRET` bearer token.

## Development

```bash
npm run dev     # restarts on file changes
npm test        # the full suite on SQLite, against local throwaway receivers

# the same suite on Postgres, including the serverless handler
npm install
TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres npm test
```

```
server.js             starts the long-running server
api/index.js          Vercel entry point
vercel.json           Vercel routing and headers
supabase/schedule.sql the once-a-minute tick for Vercel deployments
src/config.js         environment settings
src/app.js            the link endpoint and dashboard API, independent of the host
src/node.js           adapter: Node HTTP server and static files
src/web.js            adapter: fetch-style functions (Vercel)
src/relay.js          delivery and retries
src/net.js            outbound requests and the private-network guard
src/db.js             picks the storage backend
src/db-sqlite.js      SQLite storage
src/db-postgres.js    Postgres storage
public/               the dashboard (plain HTML, CSS and JavaScript)
test/                 end-to-end tests
```

## Branding

The dashboard's look lives in three places, all under `public/`:

- `app.js`: the `BRAND` block at the top holds the product name, the client name and the two logo paths.
- `brand/`: the client's wordmark (top bar and sign-in page) and monogram (footer).
- `styles.css`: the colours and typefaces are the variables at the top of the file.

A progress bar under the shared link follows the newest call through four steps (received, stored, passed on, delivered) using the real delivery results, and a notice says how it ended: delivered to every row, or which row will be tried again.

Motion is tied to what is happening: a title sequence when a page opens, and a pulse that travels from the link to each row when a call arrives. All of it switches off for anyone whose device asks for reduced motion.

## Ideas for later

- Signing forwarded calls with a per-row secret
- Alerts by email without a webhook in between
- Per-row filters and payload templates
- Separate accounts per company

## License

MIT. See [LICENSE](LICENSE).
