# OneHook

One universal webhook link that passes every call on to many company webhooks.

You have a system that can only send a webhook to one URL, and three companies who each need to receive it. Put each company's webhook URL in a row. OneHook gives you one link. Anything sent to that link is delivered, unchanged, to every row.

```
                              ┌─ row 1  Company A   https://a.example/hook
sender ──▶ your OneHook link ─┼─ row 2  Company B   https://b.example/hook
                              └─ row 3  Company C   https://c.example/hook
```

![The OneHook dashboard: one link at the top, a numbered row per company, and a log of recent calls](docs/dashboard.png)

## What it does

- **One link, many rows.** Create a link, add as many company webhooks as you need, switch any row on or off.
- **Passes the call on untouched.** Same method, same body byte for byte, same content type and custom headers. Signature headers (Stripe, GitHub, HubSpot and so on) still verify at the far end.
- **Answers the sender straight away**, then delivers in the background, so one slow company never holds up the others.
- **Retries by itself.** A row that is down or answers 5xx/429 is retried on a growing delay (10s, 1 min, 5 min, 30 min by default). Pending deliveries are stored on disk and survive a restart.
- **Shows what happened.** Each call lists every row with delivered, retrying or failed, the status code and the error. Any delivery can be sent again by hand.
- **Send a test call** from the dashboard to check a new row.
- **Several links.** Run separate links for separate groups of companies.
- **No dependencies.** Plain Node.js with its built-in SQLite. No `npm install`, no build step.

## Run it

Needs Node.js 22.13 or newer.

```bash
git clone <your-repo-url> onehook
cd onehook
cp .env.example .env      # set ADMIN_PASSWORD
npm start
```

Open http://localhost:3000, sign in, create a link and add your rows.

If you leave `ADMIN_PASSWORD` empty, OneHook generates one and prints it in the terminal on start.

### With Docker

```bash
cp .env.example .env      # set ADMIN_PASSWORD and PUBLIC_BASE_URL
docker compose up -d
```

Data is kept in the `onehook-data` volume.

### Putting it on the internet

Webhook senders need a public HTTPS address. OneHook is a single long-running process with one data folder, so it runs on anything that keeps a Node process alive and gives it a persistent disk: a small VPS, Railway, Render, Fly.io, or your own server behind Caddy or nginx.

Set these two when it sits behind a proxy or platform:

```
PUBLIC_BASE_URL=https://hooks.yourdomain.com
TRUST_PROXY=true
```

It is not built for serverless platforms that freeze the process between requests (Vercel functions, for example): retries need a process that stays up, and the database is a local file.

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
- Cookies and connection headers (`Host`, `X-Forwarded-For` and so on) are not passed on.
- A row counts as delivered on any 2xx answer. 4xx answers and redirects are marked failed and not retried, because sending the same thing again will not fix them.

### What it cannot do

- **Setup handshakes.** Some senders (Meta, Slack, Microsoft Graph) first send a challenge and expect a specific value echoed back. OneHook answers with its own reply, so it cannot complete that handshake for you.
- **Return a company's reply to the sender.** The sender only ever sees OneHook's acknowledgement.
- **Per-company accounts.** There is one dashboard password. Everyone who has it can see and edit every link.

## Settings

All settings are environment variables. `.env.example` lists them with defaults.

| Variable | Default | What it does |
| --- | --- | --- |
| `ADMIN_PASSWORD` | generated | Dashboard password |
| `PORT` | `3000` | Port to listen on |
| `DATA_DIR` | `./data` | Where the database file lives |
| `PUBLIC_BASE_URL` | from the request | Address used when showing your link |
| `TRUST_PROXY` | `false` | Read the client address and protocol from `X-Forwarded-*` |
| `ALLOW_PRIVATE_DESTINATIONS` | `false` | Allow rows that point at localhost or private networks |
| `MAX_BODY_BYTES` | `1048576` | Largest call accepted (1 MB) |
| `DELIVERY_TIMEOUT_MS` | `15000` | How long to wait for a company to answer |
| `MAX_ATTEMPTS` | `5` | Tries per row before a delivery is marked failed |
| `RETRY_DELAYS_SEC` | `10,60,300,1800,7200` | Wait before each retry |
| `DELIVERY_CONCURRENCY` | `10` | Deliveries in flight at once |
| `RETENTION_DAYS` | `7` | Days of call history to keep (`0` keeps everything) |
| `MAX_DESTINATIONS_PER_HUB` | `50` | Most rows on one link |
| `SESSION_SECRET` | generated | Signs dashboard sessions |

## Security notes

- **The link is the key.** Anyone who has it can send calls through it. If it leaks, press Regenerate and the old one stops working.
- **Private networks are blocked.** Rows cannot point at localhost, private IP ranges or cloud metadata addresses, and the check is repeated on the address actually connected to, so a hostname cannot be swapped after it is saved. Redirects are never followed.
- **Call history holds real payloads.** Bodies and headers are stored for `RETENTION_DAYS` so retries and the log work. Keep the data folder private and the retention short if the payloads are sensitive. `Authorization` and API-key headers are hidden in the dashboard but are stored, because they have to be passed on.
- **Serve the dashboard over HTTPS** in production. The session cookie is HttpOnly and SameSite=Strict, and is marked Secure when the request arrives over HTTPS.
- Sign-in is limited to 10 attempts per address per 15 minutes.

## Development

```bash
npm run dev     # restarts on file changes
npm test        # runs the test suite against local throwaway receivers
```

```
server.js         starts the app
src/config.js     environment settings
src/db.js         SQLite schema and queries
src/net.js        outbound requests and the private-network guard
src/relay.js      delivery worker and retries
src/app.js        the link endpoint, dashboard API and static files
public/           the dashboard (plain HTML, CSS and JavaScript)
test/             end-to-end tests
```

## Ideas for later

- Signing forwarded calls with a per-row secret
- Per-row filters and payload templates
- Separate accounts per company
- Postgres storage for multi-instance setups

## License

MIT. See [LICENSE](LICENSE).
