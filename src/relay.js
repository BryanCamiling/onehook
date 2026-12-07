// Takes a stored event and delivers it to every destination, with retries.
// Pending deliveries live in the database, so they survive a restart.

import { sendRequest } from './net.js';

// Headers that describe the original connection rather than the message. Never forwarded.
const DROPPED_HEADERS = new Set([
  'host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length', 'expect', 'cookie',
  'accept-encoding', 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
  'x-forwarded-port', 'x-real-ip', 'via',
]);

export const MAX_HOPS = 3;

export function forwardableHeaders(rawHeaders) {
  const out = {};
  for (const [name, value] of Object.entries(rawHeaders)) {
    const key = name.toLowerCase();
    if (DROPPED_HEADERS.has(key) || key.startsWith('x-onehook-')) continue;
    if (value == null) continue;
    out[key] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return out;
}

// Adds the incoming query string to the destination URL (destination params are kept).
export function buildTargetUrl(destinationUrl, incomingQuery) {
  if (!incomingQuery) return destinationUrl;
  const url = new URL(destinationUrl);
  for (const [k, v] of new URLSearchParams(incomingQuery)) url.searchParams.append(k, v);
  return url.toString();
}

// Worth another try: the far end was unreachable, busy, or broken. A 4xx means "your request is wrong" — retrying won't help.
const isRetryable = (status) => status === 408 || status === 425 || status === 429 || status >= 500;

export function createRelay({ db, config, log = () => {} }) {
  let active = 0;
  let timer = null;
  let pruneTimer = null;
  let stopped = false;
  const idleWaiters = [];

  function settleIdle() {
    if (active === 0 && db.dueDeliveries(1).length === 0) {
      while (idleWaiters.length) idleWaiters.shift()();
    }
  }

  async function deliver(delivery) {
    const event = db.getEvent(delivery.event_id);
    const destination = delivery.destination_id ? db.getDestination(delivery.destination_id) : null;
    const attempts = delivery.attempts + 1;
    const base = {
      attempts,
      label: destination?.label ?? delivery.destination_label,
      url: destination?.url ?? delivery.destination_url,
    };

    if (!event || !destination) {
      return db.finishDelivery(delivery.id, { ...base, attempts: delivery.attempts, status: 'cancelled', error: 'Destination was removed before delivery' });
    }
    if (!destination.enabled) {
      return db.finishDelivery(delivery.id, { ...base, attempts: delivery.attempts, status: 'cancelled', error: 'Destination was turned off before delivery' });
    }

    const headers = forwardableHeaders(JSON.parse(event.headers));
    const incomingHops = Number.parseInt(JSON.parse(event.headers)['x-onehook-hops'] ?? '0', 10) || 0;
    headers['x-onehook-event-id'] = event.id;
    headers['x-onehook-delivery-id'] = delivery.id;
    headers['x-onehook-attempt'] = String(attempts);
    headers['x-onehook-hops'] = String(incomingHops + 1);
    if (!headers['user-agent']) headers['user-agent'] = 'OneHook/0.1';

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
      db.finishDelivery(delivery.id, { ...base, status: 'delivered', statusCode: outcome.statusCode, responseSnippet: outcome.snippet, durationMs: outcome.durationMs });
      return;
    }
    const canRetry = outcome.retry && attempts < config.maxAttempts;
    const delays = config.retryDelaysSec;
    const delaySec = delays[Math.min(attempts - 1, delays.length - 1)];
    db.finishDelivery(delivery.id, {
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

  function tick() {
    if (stopped) return;
    const room = config.concurrency - active;
    if (room <= 0) return;
    for (const delivery of db.dueDeliveries(room)) {
      if (!db.claimDelivery(delivery.id)) continue;
      active += 1;
      deliver(delivery)
        .catch((err) => {
          log(`delivery ${delivery.id} crashed: ${err.stack || err}`);
          try {
            db.finishDelivery(delivery.id, {
              status: 'failed', attempts: delivery.attempts + 1, error: `Internal error: ${err.message}`,
              label: delivery.destination_label, url: delivery.destination_url,
            });
          } catch { /* database closed */ }
        })
        .finally(() => {
          active -= 1;
          if (!stopped) {
            setImmediate(tick);
            settleIdle();
          }
        });
    }
    settleIdle();
  }

  function prune() {
    if (stopped || !config.retentionDays) return;
    const removed = db.pruneEventsBefore(Date.now() - config.retentionDays * 86400_000);
    if (removed) log(`removed ${removed} events older than ${config.retentionDays} days`);
  }

  return {
    start() {
      const recovered = db.recoverInterrupted();
      if (recovered) log(`resuming ${recovered} deliveries interrupted by the last shutdown`);
      timer = setInterval(tick, config.workerIntervalMs);
      timer.unref?.();
      pruneTimer = setInterval(prune, 3600_000);
      pruneTimer.unref?.();
      prune();
      tick();
    },
    kick: () => setImmediate(tick),
    // Resolves when nothing is in flight and nothing is due. Used by tests.
    idle() {
      return new Promise((resolve) => {
        idleWaiters.push(resolve);
        setImmediate(tick);
      });
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      clearInterval(pruneTimer);
      const deadline = Date.now() + 5000;
      while (active > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    },
  };
}
