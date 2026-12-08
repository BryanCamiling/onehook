// All settings come from environment variables. See .env.example.

const int = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const bool = (value, fallback = false) =>
  value == null || value === '' ? fallback : /^(1|true|yes|on)$/i.test(value);

export function loadConfig(overrides = {}) {
  const env = process.env;
  // Serverless mode: no background timers. Work is done during requests and on a scheduled tick.
  const serverless = overrides.serverless ?? bool(env.SERVERLESS, Boolean(env.VERCEL));
  const config = {
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    serverless,
    // Postgres connection string. Leave empty to use a local SQLite file instead.
    databaseUrl: env.DATABASE_URL || env.POSTGRES_URL || '',
    databaseSchema: env.DATABASE_SCHEMA || 'onehook',
    databaseSsl: (env.DATABASE_SSL || '').toLowerCase(), // '', 'true' or 'false'
    databaseQueryTimeoutMs: int(env.DATABASE_QUERY_TIMEOUT_MS, 15000),
    dataDir: env.DATA_DIR || './data',
    // Password for the dashboard. On a server, one is generated and printed at startup if empty.
    adminPassword: env.ADMIN_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || '',
    // Shared secret for the scheduled tick endpoint (/api/cron/tick). Required in serverless mode.
    cronSecret: env.CRON_SECRET || '',
    // e.g. https://hooks.example.com — used to build the universal link shown in the dashboard.
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    // Set to true when running behind a reverse proxy (Caddy, nginx, Cloudflare, Railway...).
    trustProxy: bool(env.TRUST_PROXY, serverless),
    // Destinations on private networks (localhost, 10.x, 192.168.x, cloud metadata...) are blocked by default.
    allowPrivateDestinations: bool(env.ALLOW_PRIVATE_DESTINATIONS, false),
    maxBodyBytes: int(env.MAX_BODY_BYTES, 1024 * 1024),
    deliveryTimeoutMs: int(env.DELIVERY_TIMEOUT_MS, 15000),
    maxAttempts: Math.max(1, int(env.MAX_ATTEMPTS, 5)),
    concurrency: Math.max(1, int(env.DELIVERY_CONCURRENCY, 10)),
    retentionDays: int(env.RETENTION_DAYS, 7),
    maxDestinationsPerHub: int(env.MAX_DESTINATIONS_PER_HUB, 50),
    // Where to send an alert when a row stops answering. Slack incoming webhooks work, and so does anything that takes a JSON POST.
    // These three are starting values; the Alerts panel in the dashboard overrides them.
    alertWebhookUrl: env.ALERT_WEBHOOK_URL || '',
    alertAfterFailures: int(env.ALERT_AFTER_FAILURES, 3),
    // Failed attempts in a row before a row is paused and its calls are held. 0 never pauses.
    pauseAfterFailures: int(env.PAUSE_AFTER_FAILURES, 10),
    // ...and it must also have been failing for at least this long, so a short outage during a busy minute pauses nothing.
    pauseMinFailingMs: int(env.PAUSE_MIN_FAILING_MINUTES, 15) * 60_000,
    // Seconds to wait before attempt 2, 3, 4... The last value repeats.
    retryDelaysSec: (env.RETRY_DELAYS_SEC || '10,60,300,1800,7200')
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n >= 0),
    // Serverless only: how long one invocation may keep delivering before handing over to the next tick.
    drainBudgetMs: int(env.DRAIN_BUDGET_MS, 45000),
    workerIntervalMs: 1000,
    quiet: false,
    ...overrides,
  };
  if (config.retryDelaysSec.length === 0) config.retryDelaysSec = [10];
  return config;
}
