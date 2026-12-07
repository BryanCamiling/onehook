import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { openDatabase } from './db.js';
import { createRelay, MAX_HOPS } from './relay.js';
import { validateDestinationUrl, DestinationError } from './net.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};
const SESSION_COOKIE = 'onehook_session';
const SESSION_TTL_MS = 7 * 86400_000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const INGEST_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE', 'GET']);
const MASKED_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'x-auth-token']);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sha256 = (text) => createHash('sha256').update(text).digest();
const safeEqual = (a, b) => timingSafeEqual(sha256(a), sha256(b));

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(new HttpError(413, `Body is larger than the ${limit} byte limit`));
    }
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        req.resume();
        return reject(new HttpError(413, `Body is larger than the ${limit} byte limit`));
      }
      chunks.push(chunk);
    });
    req.on('end', () => !done && resolve(Buffer.concat(chunks)));
    req.on('error', (err) => !done && reject(err));
  });
}

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

export function createApp(config) {
  const db = openDatabase(config);
  const log = config.quiet ? () => {} : (msg) => console.log(`[onehook] ${msg}`);
  const relay = createRelay({ db, config, log });

  // --- secrets -----------------------------------------------------------
  let adminPassword = config.adminPassword;
  let passwordWasGenerated = false;
  if (!adminPassword) {
    adminPassword = db.getSetting('generated_admin_password');
    if (!adminPassword) {
      adminPassword = randomBytes(12).toString('base64url');
      db.setSetting('generated_admin_password', adminPassword);
    }
    passwordWasGenerated = true;
  }
  let sessionSecret = config.sessionSecret || db.getSetting('session_secret');
  if (!sessionSecret) {
    sessionSecret = randomBytes(32).toString('base64url');
    db.setSetting('session_secret', sessionSecret);
  }
  // Changing the password signs everyone out.
  const sessionKey = sha256(`${sessionSecret}\n${adminPassword}`);

  const signSession = (expires) => createHmac('sha256', sessionKey).update(String(expires)).digest('base64url');
  function isSignedIn(req) {
    const cookie = (req.headers.cookie || '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
    if (!cookie) return false;
    const [expires, signature] = cookie.slice(SESSION_COOKIE.length + 1).split('.');
    if (!expires || !signature || !/^\d+$/.test(expires)) return false;
    if (Number(expires) < Date.now()) return false;
    return safeEqual(signature, signSession(expires));
  }

  // --- request context ---------------------------------------------------
  const forwarded = (req, name) => (config.trustProxy ? String(req.headers[name] || '').split(',')[0].trim() : '');
  const clientIp = (req) => forwarded(req, 'x-forwarded-for') || req.socket.remoteAddress || '';
  const isHttps = (req) => (forwarded(req, 'x-forwarded-proto') || (req.socket.encrypted ? 'https' : 'http')) === 'https';
  function baseUrl(req) {
    if (config.publicBaseUrl) return config.publicBaseUrl;
    const host = forwarded(req, 'x-forwarded-host') || req.headers.host || `localhost:${config.port}`;
    return `${isHttps(req) ? 'https' : 'http'}://${host}`;
  }

  const loginAttempts = new Map();
  function checkLoginRate(ip) {
    const now = Date.now();
    const entry = loginAttempts.get(ip);
    if (!entry || entry.resetAt < now) {
      loginAttempts.set(ip, { count: 1, resetAt: now + 15 * 60_000 });
      return;
    }
    entry.count += 1;
    if (entry.count > 10) throw new HttpError(429, 'Too many sign-in attempts. Try again in 15 minutes.');
  }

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
  const eventView = (e) => ({
    id: e.id,
    method: e.method,
    query: e.query,
    body_size: e.body_size,
    content_type: e.content_type,
    source_ip: e.source_ip,
    is_test: !!e.is_test,
    received_at: e.received_at,
    deliveries: db.listDeliveriesForEvent(e.id).map(deliveryView),
  });

  // --- ingest: the universal link ----------------------------------------
  function acceptEvent(hub, { method, query, headers, body, sourceIp, isTest }) {
    const destinations = db.listDestinations(hub.id).filter((d) => d.enabled);
    const eventId = db.recordEvent({
      hubId: hub.id,
      method,
      query,
      headers,
      body,
      contentType: String(headers['content-type'] || ''),
      sourceIp,
      isTest,
      destinations,
    });
    relay.kick();
    return { eventId, destinationCount: destinations.length };
  }

  async function handleIngest(req, res, token, url) {
    const cors = { 'access-control-allow-origin': '*' };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        'access-control-allow-methods': 'POST, PUT, PATCH, DELETE, GET',
        'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
        'access-control-max-age': '86400',
      });
      return res.end();
    }
    const hub = TOKEN_PATTERN.test(token) ? db.getHubByToken(token) : null;
    if (!hub) return sendJson(res, 404, { ok: false, error: 'Unknown webhook link' }, cors);
    if (req.method === 'HEAD') {
      res.writeHead(200, cors);
      return res.end();
    }
    if (!INGEST_METHODS.has(req.method)) {
      return sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { ...cors, allow: 'POST, PUT, PATCH, DELETE, GET' });
    }
    if (!hub.enabled) return sendJson(res, 503, { ok: false, error: 'This webhook link is paused' }, cors);
    const hops = Number.parseInt(req.headers['x-onehook-hops'] ?? '0', 10) || 0;
    if (hops >= MAX_HOPS) return sendJson(res, 508, { ok: false, error: 'Loop detected: this call has already passed through OneHook several times' }, cors);

    const body = await readBody(req, config.maxBodyBytes);
    const { eventId, destinationCount } = acceptEvent(hub, {
      method: req.method,
      query: url.search.replace(/^\?/, ''),
      headers: req.headers,
      body,
      sourceIp: clientIp(req),
      isTest: false,
    });
    sendJson(res, 200, { ok: true, event_id: eventId, destinations: destinationCount }, cors);
  }

  // --- dashboard API -----------------------------------------------------
  async function readJson(req) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
      throw new HttpError(415, 'Send JSON with Content-Type: application/json');
    }
    const raw = await readBody(req, 64 * 1024);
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
  const requireHub = (id) => {
    const hub = db.getHub(id);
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

  async function handleApi(req, res, path) {
    const method = req.method;
    let m;

    if (path === '/api/login' && method === 'POST') {
      checkLoginRate(clientIp(req));
      const { password } = await readJson(req);
      if (typeof password !== 'string' || !safeEqual(password, adminPassword)) {
        throw new HttpError(401, 'Wrong password');
      }
      loginAttempts.delete(clientIp(req));
      const expires = Date.now() + SESSION_TTL_MS;
      const secure = isHttps(req) || config.publicBaseUrl.startsWith('https://') ? '; Secure' : '';
      return sendJson(res, 200, { ok: true }, {
        'set-cookie': `${SESSION_COOKIE}=${expires}.${signSession(expires)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}${secure}`,
      });
    }
    if (path === '/api/logout' && method === 'POST') {
      return sendJson(res, 200, { ok: true }, { 'set-cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    if (path === '/api/me' && method === 'GET') {
      return sendJson(res, 200, { signed_in: isSignedIn(req) });
    }

    if (!isSignedIn(req)) throw new HttpError(401, 'Sign in first');

    if (path === '/api/hubs' && method === 'GET') {
      return sendJson(res, 200, { hubs: db.listHubs().map((h) => hubView(req, h)) });
    }
    if (path === '/api/hubs' && method === 'POST') {
      const { name } = await readJson(req);
      const hub = db.createHub(cleanText(name, 80) || 'Untitled link');
      return sendJson(res, 201, { hub: hubView(req, { ...hub, destination_count: 0 }) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)$/))) {
      const hub = requireHub(m[1]);
      if (method === 'GET') {
        const destinations = db.listDestinations(hub.id);
        return sendJson(res, 200, {
          hub: hubView(req, { ...hub, destination_count: destinations.length }),
          destinations: destinations.map(destinationView),
        });
      }
      if (method === 'PATCH') {
        const data = await readJson(req);
        const updated = db.updateHub(hub.id, {
          name: data.name === undefined ? hub.name : cleanText(data.name, 80) || hub.name,
          enabled: data.enabled === undefined ? !!hub.enabled : !!data.enabled,
        });
        return sendJson(res, 200, { hub: hubView(req, { ...updated, destination_count: db.countDestinations(hub.id) }) });
      }
      if (method === 'DELETE') {
        db.deleteHub(hub.id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/rotate$/)) && method === 'POST') {
      const hub = db.rotateHubToken(requireHub(m[1]).id);
      return sendJson(res, 200, { hub: hubView(req, { ...hub, destination_count: db.countDestinations(hub.id) }) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/destinations$/)) && method === 'POST') {
      const hub = requireHub(m[1]);
      if (db.countDestinations(hub.id) >= config.maxDestinationsPerHub) {
        throw new HttpError(400, `A link can have at most ${config.maxDestinationsPerHub} rows`);
      }
      const data = await readJson(req);
      const destination = db.createDestination(hub.id, { label: cleanText(data.label, 80), url: checkUrl(data.url) });
      return sendJson(res, 201, { destination: destinationView(destination) });
    }

    if ((m = path.match(/^\/api\/destinations\/([\w-]+)$/))) {
      const destination = db.getDestination(m[1]);
      if (!destination) throw new HttpError(404, 'That row no longer exists');
      if (method === 'PATCH') {
        const data = await readJson(req);
        const updated = db.updateDestination(destination.id, {
          label: data.label === undefined ? destination.label : cleanText(data.label, 80),
          url: data.url === undefined ? destination.url : checkUrl(data.url),
          enabled: data.enabled === undefined ? !!destination.enabled : !!data.enabled,
        });
        return sendJson(res, 200, { destination: destinationView(updated) });
      }
      if (method === 'DELETE') {
        db.deleteDestination(destination.id);
        return sendJson(res, 200, { ok: true });
      }
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/events$/)) && method === 'GET') {
      const hub = requireHub(m[1]);
      return sendJson(res, 200, { events: db.listEvents(hub.id, 30).map(eventView) });
    }

    if ((m = path.match(/^\/api\/hubs\/([\w-]+)\/test$/)) && method === 'POST') {
      const hub = requireHub(m[1]);
      if (!hub.enabled) throw new HttpError(400, 'This link is paused. Resume it to send a test.');
      const body = Buffer.from(JSON.stringify({
        event: 'onehook.test',
        message: 'Test call from the OneHook dashboard',
        link_name: hub.name,
        sent_at: new Date().toISOString(),
      }));
      const { eventId, destinationCount } = acceptEvent(hub, {
        method: 'POST',
        query: '',
        headers: { 'content-type': 'application/json', 'user-agent': 'OneHook-Test/0.1' },
        body,
        sourceIp: clientIp(req),
        isTest: true,
      });
      return sendJson(res, 200, { ok: true, event_id: eventId, destinations: destinationCount });
    }

    if ((m = path.match(/^\/api\/events\/([\w-]+)$/)) && method === 'GET') {
      const event = db.getEvent(m[1]);
      if (!event) throw new HttpError(404, 'That call is no longer stored');
      const headers = JSON.parse(event.headers);
      for (const name of Object.keys(headers)) {
        if (MASKED_HEADERS.has(name.toLowerCase())) headers[name] = `${String(headers[name]).slice(0, 6)}… (hidden)`;
      }
      return sendJson(res, 200, { event: { ...eventView(event), headers, body: bodyPreview(event) } });
    }

    if ((m = path.match(/^\/api\/deliveries\/([\w-]+)\/retry$/)) && method === 'POST') {
      const delivery = db.getDelivery(m[1]);
      if (!delivery) throw new HttpError(404, 'That delivery is no longer stored');
      if (delivery.status === 'sending' || delivery.status === 'pending') {
        throw new HttpError(409, 'This delivery is already queued');
      }
      db.requeueDelivery(delivery.id);
      relay.kick();
      return sendJson(res, 200, { ok: true });
    }

    throw new HttpError(404, 'Not found');
  }

  // --- static files ------------------------------------------------------
  async function handleStatic(req, res, path) {
    const entry = STATIC_FILES[path];
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const content = await readFile(join(PUBLIC_DIR, entry[0]));
    res.writeHead(200, {
      'content-type': entry[1],
      'content-length': content.length,
      'cache-control': 'no-cache',
      'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
    });
    res.end(req.method === 'HEAD' ? undefined : content);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url.replace(/^\/+/, '/'), 'http://localhost');
      const path = url.pathname;
      const ingest = path.match(/^\/h\/([^/]+)\/?$/);
      if (ingest) return await handleIngest(req, res, ingest[1], url);
      if (path === '/healthz') return sendJson(res, 200, { ok: true });
      if (path.startsWith('/api/')) return await handleApi(req, res, path);
      return await handleStatic(req, res, path);
    } catch (err) {
      if (res.headersSent) return res.destroy();
      if (err instanceof HttpError) return sendJson(res, err.status, { ok: false, error: err.message });
      console.error('[onehook] unexpected error:', err);
      sendJson(res, 500, { ok: false, error: 'Something went wrong on the server' });
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  return {
    server,
    db,
    relay,
    adminPassword,
    passwordWasGenerated,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          relay.start();
          resolve(server.address());
        });
      });
    },
    async close() {
      await relay.stop();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      db.close();
    },
  };
}
