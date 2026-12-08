// Takes stored events and delivers them to every destination, with retries.
// Pending deliveries live in the database, so they survive a restart, and on
// serverless hosts they are picked up by whichever invocation runs next.

import { sendRequest } from './net.js';

// Headers that describe the original connection rather than the message. Never forwarded.
const DROPPED_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'expect', 'cookie',
  'accept-encoding', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-forwarded-port', 'x-real-ip', 'via',
  // Added by hosting platforms on the way in. Not part of the sender's message.
  'x-matched-path', 'cdn-loop', 'cf-connecting-ip', 'cf-ipcountry', 'cf-ray', 'cf-visitor',
]);
const DROPPED_PREFIXES = ['x-onehook-', 'x-vercel-'];
// Vercel's own outgoing webhooks sign with this header, so it must survive the x-vercel- rule.
const KEPT_HEADERS = new Set(['x-vercel-signature']);

export const MAX_HOPS = 3;

export function forwardableHeaders(rawHeaders) {
  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const key = name.toLowerCase();
    if (DROPPED_HEADERS.has(key)) continue;
    if (!KEPT_HEADERS.has(key) && DROPPED_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (value == null) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

// What gets stored for an incoming call: only what will be forwarded, plus the loop counter.
// Platform-injected headers (some carry credentials) never reach the database.
export function storableHeaders(rawHeaders) {
  const out = forwardableHeaders(rawHeaders);
  const hops = rawHeaders['x-onehook-hops'];
  if (hops != null) out['x-onehook-hops'] = String(hops);
  return out;
}

// Adds the incoming query string to the destination URL (destination params are kept).
export function buildTargetUrl(destinationUrl, incomingQuery) {
  if (!incomingQuery) return destinationUrl;
  const url = new URL(destinationUrl);
  // Appended as text, not re-parsed, so the sender's own encoding is kept.
  url.search = url.search ? `${url.search}&${incomingQuery}` : `?${incomingQuery}`;
  return url.toString();
}

// Worth another try: the far end was unreachable, busy, or broken. A 4xx means "your request is wrong" — retrying won't help.
const isRetryable = (status) => status === 408 || status === 425 || status === 429 || status >= 500;

export function createRelay({ db, config, log = () => {}, alerts = null }) {
  const inflight = new Set();
  let stopped = false;
  let draining = null;
  let dirty = false; // new work may have arrived since the last look
  let wake = null;
  let timer = null;
  let lastMaintenance = 0;

  async function deliver(delivery) {
    const event = await db.getEvent(delivery.event_id);
    const destination = delivery.destination_id ? await db.getDestination(delivery.destination_id) : null;
    const attempts = delivery.attempts + 1;
    const base = {
      attempts,
      label: destination?.label ?? delivery.destination_label,
      url: destination?.url ?? delivery.destination_url,
    };

    if (!event || !destination) {
      return db.finishDelivery(delivery.id, { ...base, attempts: delivery.attempts, status: 'cancelled', error: 'Destination was removed before delivery' });
    }
    if (!destination.enabled && !event.is_test) {
      // A row that was paused for failing keeps its calls, so they can be sent once it is back.
      if (destination.paused_reason === 'auto') {
        return db.finishDelivery(delivery.id, { ...base, attempts: delivery.attempts, status: 'held', error: 'Held: this row is paused after repeated failures. Resume the row to send it.' });
      }
      return db.finishDelivery(delivery.id, { ...base, attempts: delivery.attempts, status: 'cancelled', error: 'Destination was turned off before delivery' });
    }

    const original = JSON.parse(event.headers);
    const headers = forwardableHeaders(original);
    const incomingHops = Number.parseInt(original['x-onehook-hops'] ?? '0', 10) || 0;
    headers['x-onehook-event-id'] = event.id;
    headers['x-onehook-delivery-id'] = delivery.id;
    headers['x-onehook-attempt'] = String(attempts);
    headers['x-onehook-hops'] = String(incomingHops + 1);
    if (!headers['user-agent']) headers['user-agent'] = 'OneHook/0.5';

    let outcome;
    try {
      const res = await sendRequest({
        url: buildTargetUrl(destination.url, event.query),
        method: event.method,
        headers,
        body: event.body ? Buffer.from(event.body) : null,
        timeoutMs: config.deliveryTimeoutMs,
        allowPrivate: config.allowPrivateDestinations,
      });
      if (res.status >= 200 && res.status < 300) {
        outcome = { ok: true, statusCode: res.status, snippet: res.snippet, durationMs: res.durationMs };
      } else if (res.status >= 300 && res.status < 400) {
        outcome = {
          ok: false, retry: false, statusCode: res.status, snippet: res.snippet, durationMs: res.durationMs,
          error: `Destination redirected${res.location ? ` to ${res.location}` : ''}. Redirects are not followed — update the URL.`,
        };
      } else {
        outcome = {
          ok: false, retry: isRetryable(res.status), statusCode: res.status, snippet: res.snippet, durationMs: res.durationMs,
          error: `Destination answered ${res.status}`,
        };
      }
    } catch (err) {
      outcome = { ok: false, retry: err.code !== 'EPRIVATE', error: err.message || String(err) };
    }

    if (outcome.ok) {
      await db.finishDelivery(delivery.id, { ...base, status: 'delivered', statusCode: outcome.statusCode, responseSnippet: outcome.snippet, durationMs: outcome.durationMs });
      return trackHealth(destination, event, outcome);
    }
    const paused = await trackHealth(destination, event, outcome);
    if (paused) {
      // The row has just been paused. This call waits with the rest instead of using up its retries.
      await db.finishDelivery(delivery.id, {
        ...base, status: 'held', statusCode: outcome.statusCode, responseSnippet: outcome.snippet, durationMs: outcome.durationMs,
        error: `Held: this row was paused after repeated failures. Last error: ${outcome.error}`,
      });
      log(`row "${base.label || base.url}" was paused after ${paused.fail_streak} failed attempts in a row`);
      return undefined;
    }
    const canRetry = outcome.retry && attempts < config.maxAttempts;
    const delays = config.retryDelaysSec;
    const delaySec = delays[Math.min(attempts - 1, delays.length - 1)];
    await db.finishDelivery(delivery.id, {
      ...base,
      status: canRetry ? 'pending' : 'failed',
      statusCode: outcome.statusCode,
      error: outcome.error,
      responseSnippet: outcome.snippet,
      durationMs: outcome.durationMs,
      nextAttemptAt: canRetry ? Date.now() + delaySec * 1000 : null,
    });
    log(`delivery ${delivery.id} to "${base.label || base.url}" failed (attempt ${attempts}): ${outcome.error}${canRetry ? `; retrying in ${delaySec}s` : ''}`);
  }

  // Keeps count of failed attempts in a row for each row, and acts when the count crosses a line:
  // first an alert, then a pause. Returns the row if this attempt is the one that paused it.
  // Test calls never count against a row (a real service often rejects a made-up test body),
  // but a test that gets through does clear the count.
  async function trackHealth(destination, event, outcome) {
    try {
      if (outcome.ok) {
        if (destination.fail_streak > 0 || destination.alerted) {
          const wasAlerted = await db.noteSuccess(destination.id);
          if (wasAlerted && alerts) await alerts.rowRecovered(destination);
        }
        return null;
      }
      if (event.is_test || !destination.enabled) return null;
      const row = await db.noteFailure(destination.id);
      if (!row) return null;
      const limits = alerts ? await alerts.settings() : { alertAfter: 0, pauseAfter: 0 };
      const failingFor = Date.now() - (row.failing_since || Date.now());
      if (limits.pauseAfter && row.fail_streak >= limits.pauseAfter && failingFor >= (config.pauseMinFailingMs || 0)) {
        if (await db.pauseDestination(row.id, 'auto')) {
          if (alerts) await alerts.rowPaused(row, outcome.error);
          return row;
        }
        return null;
      }
      if (limits.alertAfter && row.fail_streak >= limits.alertAfter && !row.alerted && (await db.markAlerted(row.id))) {
        if (alerts) await alerts.rowFailing(row, outcome.error);
      }
    } catch (err) {
      log(`could not update the health of "${destination.label || destination.url}": ${err.message}`);
    }
    return null;
  }

  function spawn(delivery) {
    const task = deliver(delivery)
      .catch(async (err) => {
        log(`delivery ${delivery.id} crashed: ${err.stack || err}`);
        try {
          await db.finishDelivery(delivery.id, {
            status: 'failed', attempts: delivery.attempts + 1, error: `Internal error: ${err.message}`,
            label: delivery.destination_label, url: delivery.destination_url,
          });
        } catch { /* database unavailable; the stale-delivery sweep will put it back */ }
      })
      .finally(() => inflight.delete(task));
    inflight.add(task);
  }

  // Claims due deliveries and sends them, up to `concurrency` at a time, until nothing is due or time is up.
  async function pump(deadline) {
    while (!stopped && Date.now() < deadline) {
      dirty = false;
      const room = config.concurrency - inflight.size;
      const batch = room > 0 ? await db.claimDue(room) : [];
      batch.forEach(spawn);
      if (dirty && room > 0) continue; // something arrived while we were claiming
      if (inflight.size === 0) break; // nothing due, nothing running
      await Promise.race([...inflight, new Promise((resolve) => { wake = resolve; })]);
      wake = null;
    }
    await Promise.allSettled([...inflight]);
  }

  // Starts delivering (or nudges a run already in progress). Resolves when that run finishes.
  function drain(budgetMs = Number.POSITIVE_INFINITY) {
    dirty = true;
    wake?.();
    if (!draining) {
      const deadline = Date.now() + budgetMs;
      draining = (async () => {
        try {
          do {
            await pump(deadline);
          } while (dirty && !stopped && Date.now() < deadline);
        } catch (err) {
          log(`delivery run failed: ${err.stack || err}`);
        } finally {
          draining = null;
        }
      })();
    }
    return draining;
  }

  // Housekeeping: rescue deliveries stranded by a process that died, and drop old history.
  async function maintain({ force = false } = {}) {
    if (!force && Date.now() - lastMaintenance < 60_000) return;
    lastMaintenance = Date.now();
    // With SQLite there is exactly one process, so at startup anything still "sending" is stranded.
    // With Postgres other instances may be mid-delivery, so only take back what is clearly overdue.
    const grace = db.kind === 'postgres' || !force ? config.deliveryTimeoutMs + 30_000 : 0;
    const recovered = await db.recoverStale(Date.now() - grace);
    if (recovered) log(`put ${recovered} interrupted deliveries back in the queue`);
    if (config.retentionDays) {
      const removed = await db.pruneEventsBefore(Date.now() - config.retentionDays * 86400_000);
      if (removed) log(`removed ${removed} calls older than ${config.retentionDays} days`);
    }
    await db.pruneLoginAttempts();
  }

  return {
    drain,
    kick: () => void drain(),
    // One scheduled pass: housekeeping, then deliver whatever is due (retries included).
    async tick(budgetMs = config.drainBudgetMs) {
      await maintain();
      await drain(budgetMs);
    },
    // For long-running servers: keep checking for due retries.
    async start() {
      await maintain({ force: true });
      timer = setInterval(() => {
        maintain().catch((err) => log(`housekeeping failed: ${err.message}`));
        drain();
      }, config.workerIntervalMs);
      timer.unref?.();
      drain();
    },
    // Resolves when nothing is in flight and nothing is due. Used by tests.
    async idle() {
      do {
        await drain();
      } while (await db.hasDue());
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      wake?.();
      const pending = draining;
      if (pending) await Promise.race([pending, new Promise((r) => setTimeout(r, 5000))]);
    },
  };
}
