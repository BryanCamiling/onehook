// All settings come from environment variables. See .env.example.

const int = (value, fallback) => {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

const bool = (value, fallback = false) =>
  value == null || value === '' ? fallback : /^(1|true|yes|on)$/i.test(value);

export function loadConfig(overrides = {}) {
  const env = process.env;
  const config = {
    port: int(env.PORT, 3000),
    host: env.HOST || '0.0.0.0',
    dataDir: env.DATA_DIR || './data',
    // Password for the dashboard. If empty, one is generated and printed at startup.
    adminPassword: env.ADMIN_PASSWORD || '',
    sessionSecret: env.SESSION_SECRET || '',
    // e.g. https://hooks.example.com — used to build the universal link shown in the dashboard.
    publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
    // Set to true when running behind a reverse proxy (Caddy, nginx, Cloudflare, Railway...).
    trustProxy: bool(env.TRUST_PROXY, false),
    // Destinations on private networks (localhost, 10.x, 192.168.x, cloud metadata...) are blocked by default.
    allowPrivateDestinations: bool(env.ALLOW_PRIVATE_DESTINATIONS, false),
    maxBodyBytes: int(env.MAX_BODY_BYTES, 1024 * 1024),
    deliveryTimeoutMs: int(env.DELIVERY_TIMEOUT_MS, 15000),
    maxAttempts: Math.max(1, int(env.MAX_ATTEMPTS, 5)),
    concurrency: Math.max(1, int(env.DELIVERY_CONCURRENCY, 10)),
    retentionDays: int(env.RETENTION_DAYS, 7),
    maxDestinationsPerHub: int(env.MAX_DESTINATIONS_PER_HUB, 50),
    // Seconds to wait before attempt 2, 3, 4... The last value repeats.
    retryDelaysSec: (env.RETRY_DELAYS_SEC || '10,60,300,1800,7200')
      .split(',')
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isFinite(n) && n >= 0),
    workerIntervalMs: 1000,
    quiet: false,
    ...overrides,
  };
  if (config.retryDelaysSec.length === 0) config.retryDelaysSec = [10];
  return config;
}
