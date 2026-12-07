// The application itself, independent of how requests arrive.
// `handle(request)` takes a plain description of a request and returns { status, headers, body }.
// src/node.js adapts it to a Node HTTP server; src/web.js adapts it to fetch-style platforms (Vercel).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { openDatabase } from './db.js';
import { createRelay, storableHeaders, MAX_HOPS } from './relay.js';
import { validateDestinationUrl, DestinationError } from './net.js';

const SESSION_COOKIE = 'onehook_session';
const SESSION_TTL_MS = 7 * 86400_000;
const LOGIN_WINDOW_MS = 15 * 60_000;
const LOGIN_LIMIT = 10;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const INGEST_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'GET']);
const MASKED_HEADERS = new Set(['authorization', 'x-api-key', 'api-key', 'x-auth-token']);

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest();
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b));

const json = (status, payload, headers = {}) => ({
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  body: JSON.stringify(payload),
});

export async function createApp(config, hooks = {}) {
  const db = await openDatabase(config);
  const log = config.quiet ? () => {} : (msg) => console.log(`[onehook] ${msg}`);
  const relay = createRelay({ db, config, log });
  // On serverless hosts this keeps the invocation alive until the work is done.
  const background = hooks.waitUntil || ((promise) => void promise.catch(() => {}));
  // Leave a margin before the platform cuts the invocation off.
  const budget = () => {
    const deadline = hooks.getDeadline?.();
    const left = deadline ? deadline.getTime() - Date.now() - 5000 : config.drainBudgetMs;
    return Math.max(1000, Math.min(left, config.drainBudgetMs));
  };

  // --- secrets -----------------------------------------------------------
  let adminPassword = config.adminPassword;
  let passwordWasGenerated = false;
  if (!adminPassword && !config.serverless) {
    adminPassword = await db.setSettingIfAbsent('generated_admin_password', randomBytes(12).toString('base64url'));
    passwordWasGenerated = true;
  }
  const sessionSecret = config.sessionSecret
    || await db.setSettingIfAbsent('session_secret', randomBytes(32).toString('base64url'));
  // Changing the password signs everyone out.
  const sessionKey = sha256(`${sessionSecret}\n${adminPassword}`);

  const signSession = (expires) => createHmac('sha256', sessionKey).update(String(expires)).digest('base64url');
  function isSignedIn(req) {
    if (!adminPassword) return false;
    const cookie = String(req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
    if (!cookie) return false;
    const [expires, signature] = cookie.slice(SESSION_COOKIE.length + 1).split('.');
    if (!expires || !signature || !/^\d+$/.test(expires)) return false;
    if (Number(expires) < Date.now()) return false;
    return safeEqual(signature, signSession(expires));
  }

  const baseUrl = (req) => config.publicBaseUrl || `${req.https ? 'https' : 'http'}://${req.host}`;

  // --- serialisers -------------------------------------------------------
  const hubView = (req, hub) => ({
    id: hub.id,
    name: hub.name,
    enabled: !!hub.enabled,
    url: `${baseUrl(req)}/h/${hub.token}`,
    created_at: hub.created_at,
    destination_count: hub.destination_count,
    last_event_at: hub.last_event_at ?? null,
  });
  const destinationView = (d) => ({ id: d.id, label: d.label, url: d.url, enabled: !!d.enabled, position: d.position });
  const deliveryView = (d) => ({
    id: d.id,
    destination_id: d.destination_id,
    label: d.destination_label,
    url: d.destination_url,
    status: d.status,
    attempts: d.attempts,
    status_code: d.status_code,
    error: d.error,
    response_snippet: d.response_snippet,
    duration_ms: d.duration_ms,
    next_attempt_at: d.next_attempt_at,
    updated_at: d.updated_at,
  });
  const eventView = (e, deliveries) => ({
    id: e.id,
    method: e.method,
    query: e.query,
    body_size: e.body_size,
    content_type: e.content_type,
    source_ip: e.source_ip,
    is_test: !!e.is_test,
    received_at: e.received_at,
    deliveries: deliveries.map(deliveryView),
  });

  // --- the universal link ------------------------------------------------
  async function acceptEvent(hub, { method, query, headers, body, sourceIp, isTest, only }) {
    // `only` limits a dashboard test to one row, so a new row can be checked without calling the others.
    const destinations = only ? [only] : (await db.listDestinations(hub.id)).filter((d) => d.enabled);
    const eventId = await db.recordEvent({
      hubId: hub.id,
      method,
      query,
      headers: storableHeaders(headers),
      body,
      contentType: String(headers['content-type'] || ''),
      sourceIp,
      isTest,
      destinations,
    });
    // The sender gets its answer now; delivery carries on behind it.
    background(relay.drain(config.serverless ? budget() : undefined));
    return { eventId, destinationCount: destinations.length };
  }

  async function handleIngest(req, token) {
    const cors = { 'access-control-allow-origin': '*' };
    if (req.method === 'OPTIONS') {
      return {
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'POST, PUT, PATCH, DELETE, GET',
          'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
          'access-control-max-age': '86400',
        },
        body: null,
      };
    }
    const hub = TOKEN_PATTERN.test(token) ? await db.getHubByToken(token) : null;
    if (!hub) return json(404, { ok: false, error: 'Unknown webhook link' }, cors);
    if (req.method === 'HEAD') return { status: 200, headers: cors, body: null };
    if (!INGEST_METHODS.has(req.method)) {
      return json(405, { ok: false, error: 'Method not allowed' }, { ...cors, allow: 'POST, PUT, PATCH, DELETE, GET' });
    }
    if (!hub.enabled) return json(503, { ok: false, error: 'This webhook link is paused' }, cors);
    const hops = Number.parseInt(req.headers['x-onehook-hops'] ?? '0', 10) || 0;
    if (hops >= MAX_HOPS) {
      return json(508, { ok: false, error: 'Loop detected: this call has already passed through OneHook several times' }, cors);
    }

    const body = await req.readBody(config.maxBodyBytes);
    const { eventId, destinationCount } = await acceptEvent(hub, {
      method: req.method,
      query: req.search.replace(/^\?/, ''),
      headers: req.headers,
      body,
      sourceIp: req.ip,
      isTest: false,
    });
    return json(200, { ok: true, event_id: eventId, destinations: destinationCount }, cors);
  }

  // --- scheduled tick (serverless retries and housekeeping) ---------------
  async function handleTick(req) {
    if (!config.cronSecret) throw new HttpError(503, 'Set the CRON_SECRET environment variable to enable the scheduled tick');
    const given = String(req.headers.authorization || '');
    if (!safeEqual(given, `Bearer ${config.cronSecret}`)) throw new HttpError(401, 'Wrong or missing tick secret');
    background(relay.tick(budget()));
    return json(202, { ok: true });
  }

  // --- dashboard API -----------------------------------------------------
  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      throw new HttpError(415, 'Send JSON with Content-Type: application/json');
    }
    const raw = await req.readBody(64 * 1024);
    if (raw.length === 0) return {};
    try {
      const data = JSON.parse(raw.toString('utf8'));
      if (data === null || typeof data !== 'object' || Array.isArray(data)) throw new Error('not an object');
      return data;
    } catch {
      throw new HttpError(400, 'Request body is not valid JSON');
    }
  }

  const cleanText = (value, max, fallback = '') => {
    if (value == null) return fallback;
    if (typeof value !== 'string') throw new HttpError(400, 'Expected text');
    return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  };
  const requireHub = async (id) => {
    const hub = await db.getHub(id);
    if (!hub) throw new HttpError(404, 'That webhook link no longer exists');
    return hub;
  };
  const checkUrl = (value) => {
    try {
      return validateDestinationUrl(value, { allowPrivate: config.allowPrivateDestinations });
    } catch (err) {
      if (err instanceof DestinationError) throw new HttpError(400, err.message);
      throw err;
    }
  };

  function bodyPreview(event) {
    if (!event.body || event.body_size === 0) return { text: '', truncated: false, binary: false };
    const buffer = Buffer.from(event.body);
    const limit = 20_000;
    const text = buffer.subarray(0, limit).toString('utf8');
    const binary = text.includes('\u0000') || (text.match(/�/g) || []).length > 8;
    return binary ? { text: '', truncated: false, binary: true } : { text, truncated: buffer.length > limit, binary: false };
  }

  async function handleApi(req) {
    const { method, path } = req;
    let m;

    if (path === '/api/login' && method === 'POST') {
      if (!adminPassword) throw new HttpError(503, 'No dashboard password is set. Add the ADMIN_PASSWORD environment variable and redeploy.');
      const attempts = await db.loginAttempt(req.ip || 'unknown', LOGIN_WINDOW_MS);
      if (attempts > LOGIN_LIMIT) throw new HttpError(429, 'Too many sign-in attempts. Try again in 15 minutes.');
      const { password } = await readJson(req);
      if (typeof password !== 'string' || !safeEqual(password, adminPassword)) {
        throw new HttpError(401, 'Wrong password');
      }
      await db.clearLoginAttempts(req.ip || 'unknown');
      const expires = Date.now() + SESSION_TTL_MS;
      const secure = req.https || config.publicBaseUrl.startsWith('https://') ? '; Secure' : '';
      return json(200, { ok: true }, {
        'set-cookie': `${SESSION_COOKIE}=${expires}.${signSession(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
      });
    }
    if (path === '/api/logout' && method === 'POST') {
      return json(200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    if (path === '/api/me' && method === 'GET') {
      return json(200, { signed_in: isSignedIn(req) });
    }

    if (!isSignedIn(req)) throw new HttpError(401, 'Sign in first');

    if (path === '/api/hubs' && method === 'GET') {
      return json(200, { hubs: (await db.listHubs()).map((h) => hubView(req, h)) });
    }
    if (path === '/api/hubs' && method === 'POST') {
      const { name } = await readJson(req);
      const hub = await db.createHub(cleanText(name, 80) || 'Untitled link');
      return json(201, { hub: hubView(req, { ...hub, destination_count: 0 }) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)$/))) {
      const hub = await requireHub(m[1]);
      if (method === 'GET') {
        const since = Date.now() - 86400_000;
        const [destinations, last, stats] = await Promise.all([db.listDestinations(hub.id), db.lastPerDestination(hub.id), db.hubStats(hub.id, since)]);
        const health = new Map(last.map((d) => [d.destination_id, d]));
        const s = stats.byStatus;
        return json(200, {
          hub: hubView(req, { ...hub, destination_count: destinations.length }),
          destinations: destinations.map((d) => {
            const h = health.get(d.id);
            return { ...destinationView(d), last: h ? { status: h.status, status_code: h.status_code, error: h.error, attempts: h.attempts, at: h.updated_at } : null };
          }),
          // Last 24 hours, plus what the getting-started checklist needs.
          stats: {
            calls: stats.calls,
            delivered: s.delivered || 0,
            failed: s.failed || 0,
            retrying: (s.pending || 0) + (s.sending || 0),
            has_test: stats.tests > 0,
            has_real_call: stats.total - stats.tests > 0,
          },
        });
      }
      if (method === 'PATCH') {
        const data = await readJson(req);
        const updated = await db.updateHub(hub.id, {
          name: data.name === undefined ? hub.name : cleanText(data.name, 80) || hub.name,
          enabled: data.enabled === undefined ? !!hub.enabled : !!data.enabled,
        });
        return json(200, { hub: hubView(req, { ...updated, destination_count: await db.countDestinations(hub.id) }) });
      }
      if (method === 'DELETE') {
        await db.deleteHub(hub.id);
        return json(200, { ok: true });
      }
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/rotate$/)) && method === 'POST') {
      const hub = await db.rotateHubToken((await requireHub(m[1])).id);
      return json(200, { hub: hubView(req, { ...hub, destination_count: await db.countDestinations(hub.id) }) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/destinations$/)) && method === 'POST') {
      const hub = await requireHub(m[1]);
      if ((await db.countDestinations(hub.id)) >= config.maxDestinationsPerHub) {
        throw new HttpError(400, `A link can have at most ${config.maxDestinationsPerHub} rows`);
      }
      const data = await readJson(req);
      const destination = await db.createDestination(hub.id, { label: cleanText(data.label, 80), url: checkUrl(data.url) });
      return json(201, { destination: destinationView(destination) });
    }

    if ((m = path.match(/^\/api\/destinations\/([\w-]+)$/))) {
      const destination = await db.getDestination(m[1]);
      if (!destination) throw new HttpError(404, 'That row no longer exists');
      if (method === 'PATCH') {
        const data = await readJson(req);
        const updated = await db.updateDestination(destination.id, {
          label: data.label === undefined ? destination.label : cleanText(data.label, 80),
          url: data.url === undefined ? destination.url : checkUrl(data.url),
          enabled: data.enabled === undefined ? !!destination.enabled : !!data.enabled,
        });
        return json(200, { destination: destinationView(updated) });
      }
      if (method === 'DELETE') {
        await db.deleteDestination(destination.id);
        return json(200, { ok: true });
      }
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/events$/)) && method === 'GET') {
      const hub = await requireHub(m[1]);
      const problemsOnly = /(?:^|[?&])filter=problems(?:&|$)/.test(req.search);
      const events = await db.listEvents(hub.id, problemsOnly ? 150 : 30);
      const byEvent = new Map(events.map((e) => [e.id, []]));
      for (const d of await db.listDeliveriesForEvents(events.map((e) => e.id))) byEvent.get(d.event_id)?.push(d);
      // A problem is a delivery that failed, or one that has already needed a retry.
      const hasProblem = (list) => list.some((d) => d.status === 'failed' || (d.attempts > 0 && d.status !== 'delivered' && d.status !== 'cancelled'));
      const shown = problemsOnly ? events.filter((e) => hasProblem(byEvent.get(e.id))).slice(0, 30) : events;
      return json(200, { events: shown.map((e) => eventView(e, byEvent.get(e.id))) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/test$/)) && method === 'POST') {
      const hub = await requireHub(m[1]);
      if (!hub.enabled) throw new HttpError(400, 'This link is paused. Resume it to send a test.');
      const body = Buffer.from(JSON.stringify({
        event: 'onehook.test',
        message: 'Test call from the OneHook dashboard',
        link_name: hub.name,
        sent_at: new Date().toISOString(),
      }));
      const { eventId, destinationCount } = await acceptEvent(hub, {
        method: 'POST',
        query: '',
        headers: { 'content-type': 'application/json', 'user-agent': 'OneHook-Test/0.2' },
        body,
        sourceIp: req.ip,
        isTest: true,
      });
      return json(200, { ok: true, event_id: eventId, destinations: destinationCount });
    }

    if ((m = path.match(/^\/api\/destinations\/([\w-]+)\/test$/)) && method === 'POST') {
      const destination = await db.getDestination(m[1]);
      if (!destination) throw new HttpError(404, 'That row no longer exists');
      const hub = await requireHub(destination.hub_id);
      const body = Buffer.from(JSON.stringify({
        event: 'onehook.test',
        message: `Test call from the OneHook dashboard, sent only to ${destination.label || 'this row'}`,
        link_name: hub.name,
        sent_at: new Date().toISOString(),
      }));
      const { eventId } = await acceptEvent(hub, {
        method: 'POST',
        query: '',
        headers: { 'content-type': 'application/json', 'user-agent': 'OneHook-Test/0.3' },
        body,
        sourceIp: req.ip,
        isTest: true,
        only: destination,
      });
      return json(200, { ok: true, event_id: eventId, destinations: 1 });
    }

    if ((m = path.match(/^\/api\/events\/([\w-]+)$/)) && method === 'GET') {
      const event = await db.getEvent(m[1]);
      if (!event) throw new HttpError(404, 'That call is no longer stored');
      const headers = JSON.parse(event.headers);
      for (const name of Object.keys(headers)) {
        if (MASKED_HEADERS.has(name.toLowerCase())) headers[name] = `${String(headers[name]).slice(0, 6)}… (hidden)`;
      }
      const view = eventView(event, await db.listDeliveriesForEvent(event.id));
      return json(200, { event: { ...view, headers, body: bodyPreview(event) } });
    }

    if ((m = path.match(/^\/api\/deliveries\/([\w-]+)\/retry$/)) && method === 'POST') {
      const delivery = await db.getDelivery(m[1]);
      if (!delivery) throw new HttpError(404, 'That delivery is no longer stored');
      if (delivery.status === 'sending' || delivery.status === 'pending') {
        throw new HttpError(409, 'This delivery is already queued');
      }
      await db.requeueDelivery(delivery.id);
      background(relay.drain(config.serverless ? budget() : undefined));
      return json(200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
  }

  // request: { method, path, search, headers, host, https, ip, readBody(limit) -> Promise<Buffer> }
  async function handle(req) {
    try {
      const ingest = req.path.match(/^\/h\/([^/]+)\/?$/);
      if (ingest) return await handleIngest(req, ingest[1]);
      if (req.path === '/healthz') return json(200, { ok: true, storage: db.kind, mode: config.serverless ? 'serverless' : 'server' });
      if (req.path === '/api/cron/tick') return await handleTick(req);
      if (req.path.startsWith('/api/')) return await handleApi(req);
      return null; // not ours: the adapter serves static files or a 404
    } catch (err) {
      if (err instanceof HttpError) return json(err.status, { ok: false, error: err.message });
      console.error('[onehook] unexpected error:', err);
      return json(500, { ok: false, error: 'Something went wrong on the server' });
    }
  }

  return {
    handle,
    db,
    relay,
    config,
    adminPassword,
    passwordWasGenerated,
    async close() {
      await relay.stop();
      await db.close();
    },
  };
}
