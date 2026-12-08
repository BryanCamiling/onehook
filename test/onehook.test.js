// Runs against SQLite by default. Set TEST_DATABASE_URL to run the same suite against Postgres.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createHmac, randomBytes } from 'node:crypto';

import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { createNodeServer } from '../src/node.js';
import { createWebHandler, resolveRoute } from '../src/web.js';
import { isPrivateAddress, sendRequest, validateDestinationUrl } from '../src/net.js';
import { buildTargetUrl, forwardableHeaders, storableHeaders } from '../src/relay.js';

const PASSWORD = 'test-password';
const PG_URL = process.env.TEST_DATABASE_URL || '';
const schemas = [];

// Each app gets its own Postgres schema so tests cannot see each other's rows.
function testConfig(overrides = {}) {
  const databaseSchema = `onehook_t_${randomBytes(5).toString('hex')}`;
  if (PG_URL) schemas.push(databaseSchema);
  return loadConfig({
    serverless: false,
    dataDir: ':memory:',
    databaseUrl: PG_URL,
    databaseSchema,
    adminPassword: PASSWORD,
    sessionSecret: '',
    cronSecret: '',
    allowPrivateDestinations: true,
    trustProxy: false,
    retryDelaysSec: [0],
    // Alerts and automatic pausing are switched on by the tests that are about them.
    alertAfterFailures: 0,
    pauseAfterFailures: 0,
    pauseMinFailingMs: 0,
    workerIntervalMs: 20,
    quiet: true,
    publicBaseUrl: '',
    ...overrides,
  });
}

// A throwaway webhook receiver that records what it was sent.
const receivers = [];
function receiver(respond = () => 200) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const call = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
      calls.push(call);
      const status = respond(call, calls.length);
      res.writeHead(status, status >= 300 && status < 400 ? { location: 'https://example.com/moved' } : {});
      res.end(status === 200 ? 'ok' : 'nope');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const r = { calls, url: `http://127.0.0.1:${server.address().port}/hook`, close: () => server.close() };
      receivers.push(r);
      resolve(r);
    });
  });
}

async function startApp(overrides = {}) {
  const app = await createApp(testConfig(overrides));
  const node = createNodeServer(app);
  const { port } = await node.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  let cookie = '';
  const api = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json() };
  };
  const login = () => api('POST', '/api/login', { password: PASSWORD });
  return { app, base, api, login, close: () => node.close() };
}

let ctx;
before(async () => {
  ctx = await startApp();
  await ctx.login();
});
after(async () => {
  await ctx.close();
  for (const r of receivers) r.close();
  if (PG_URL && schemas.length) {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: PG_URL });
    await client.connect();
    for (const schema of schemas) await client.query(`drop schema if exists "${schema}" cascade`);
    await client.end();
  }
});

test(`storage backend under test: ${PG_URL ? 'postgres' : 'sqlite'}`, async () => {
  const res = await fetch(`${ctx.base}/healthz`);
  assert.deepEqual(await res.json(), { ok: true, storage: PG_URL ? 'postgres' : 'sqlite', mode: 'server' });
});

test('one call to the universal link reaches every row, byte for byte', async () => {
  const [a, b, c] = await Promise.all([receiver(), receiver(), receiver()]);
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Shared leads' });
  for (const [label, r] of [['Company A', a], ['Company B', b], ['Company C', c]]) {
    const res = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label, url: r.url });
    assert.equal(res.status, 201);
  }

  const payload = '{"lead":"Jane",  "amount": 1200}'; // odd spacing must survive untouched
  const res = await fetch(`${hub.url}?source=form`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': 'sha256=abc123', cookie: 'secret=1' },
    body: payload,
  });
  assert.equal(res.status, 200);
  const ack = await res.json();
  assert.equal(ack.ok, true);
  assert.equal(ack.destinations, 3);

  await ctx.app.relay.idle();
  for (const r of [a, b, c]) {
    assert.equal(r.calls.length, 1);
    const call = r.calls[0];
    assert.equal(call.method, 'POST');
    assert.equal(call.body, payload);
    assert.equal(call.url, '/hook?source=form');
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.headers['x-signature'], 'sha256=abc123');
    assert.equal(call.headers['x-onehook-event-id'], ack.event_id);
    assert.equal(call.headers.cookie, undefined, 'cookies are never forwarded');
  }

  const { data } = await ctx.api('GET', `/api/hubs/${hub.id}/events`);
  assert.equal(data.events.length, 1);
  assert.deepEqual(data.events[0].deliveries.map((d) => d.status), ['delivered', 'delivered', 'delivered']);
  assert.deepEqual(data.events[0].deliveries.map((d) => d.label).sort(), ['Company A', 'Company B', 'Company C']);

  const detail = await ctx.api('GET', `/api/events/${ack.event_id}`);
  assert.equal(detail.data.event.body.text, payload);
  assert.equal(detail.data.event.headers['x-signature'], 'sha256=abc123');
});

test('binary bodies survive storage and delivery', async () => {
  const chunks = [];
  const server = http.createServer((req, res) => {
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => res.end('ok'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Binary' });
    await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Bin', url: `http://127.0.0.1:${server.address().port}/` });
    const bytes = Buffer.from([0, 255, 1, 254, 0, 128, 10, 13, 0]);
    await fetch(hub.url, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: bytes });
    await ctx.app.relay.idle();
    assert.deepEqual(Buffer.concat(chunks), bytes);
  } finally {
    server.close();
  }
});

test('a failing row is retried without holding up the others', async () => {
  const flaky = await receiver((_call, n) => (n < 3 ? 500 : 200));
  const steady = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Retry' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Flaky', url: flaky.url });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Steady', url: steady.url });

  await fetch(hub.url, { method: 'POST', body: 'hello' });
  await ctx.app.relay.idle();

  assert.equal(steady.calls.length, 1);
  assert.equal(flaky.calls.length, 3);
  assert.equal(flaky.calls[2].headers['x-onehook-attempt'], '3');
  const { data } = await ctx.api('GET', `/api/hubs/${hub.id}/events`);
  const byLabel = Object.fromEntries(data.events[0].deliveries.map((d) => [d.label, d]));
  assert.equal(byLabel.Flaky.status, 'delivered');
  assert.equal(byLabel.Flaky.attempts, 3);
  assert.equal(byLabel.Steady.attempts, 1);
});

test('gives up after the attempt limit, and a manual retry sends again', async () => {
  const down = await receiver(() => 503);
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Down' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Down', url: down.url });
  await fetch(hub.url, { method: 'POST', body: 'x' });
  await ctx.app.relay.idle();
  assert.equal(down.calls.length, 5);

  const { data } = await ctx.api('GET', `/api/hubs/${hub.id}/events`);
  const delivery = data.events[0].deliveries[0];
  assert.equal(delivery.status, 'failed');
  assert.equal(delivery.status_code, 503);

  // A manual retry starts the delivery over, with a full set of attempts.
  const retry = await ctx.api('POST', `/api/deliveries/${delivery.id}/retry`);
  assert.equal(retry.status, 200);
  await ctx.app.relay.idle();
  assert.equal(down.calls.length, 10);
});

test('a 4xx answer or a redirect is not retried', async () => {
  const rejects = await receiver(() => 400);
  const moved = await receiver(() => 301);
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'No retry' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Rejects', url: rejects.url });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Moved', url: moved.url });
  await fetch(hub.url, { method: 'POST', body: 'x' });
  await ctx.app.relay.idle();
  assert.equal(rejects.calls.length, 1);
  assert.equal(moved.calls.length, 1);
  const { data } = await ctx.api('GET', `/api/hubs/${hub.id}/events`);
  const byLabel = Object.fromEntries(data.events[0].deliveries.map((d) => [d.label, d]));
  assert.equal(byLabel.Rejects.status, 'failed');
  assert.match(byLabel.Moved.error, /redirected to https:\/\/example\.com\/moved/);
});

test('rows that are off are skipped; a paused link answers 503', async () => {
  const on = await receiver();
  const off = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Toggle' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'On', url: on.url });
  const { data: { destination } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Off', url: off.url });
  await ctx.api('PATCH', `/api/destinations/${destination.id}`, { enabled: false });

  const res = await fetch(hub.url, { method: 'PUT', body: 'x' });
  assert.equal((await res.json()).destinations, 1);
  await ctx.app.relay.idle();
  assert.equal(on.calls.length, 1);
  assert.equal(on.calls[0].method, 'PUT');
  assert.equal(off.calls.length, 0);

  await ctx.api('PATCH', `/api/hubs/${hub.id}`, { enabled: false });
  assert.equal((await fetch(hub.url, { method: 'POST', body: 'x' })).status, 503);
});

test('regenerating the link kills the old one; deleting a link removes its history', async () => {
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Rotate' });
  const { data } = await ctx.api('POST', `/api/hubs/${hub.id}/rotate`);
  assert.notEqual(data.hub.url, hub.url);
  assert.equal((await fetch(hub.url, { method: 'POST', body: 'x' })).status, 404);
  const ack = await (await fetch(data.hub.url, { method: 'POST', body: 'x' })).json();
  assert.equal(ack.ok, true);
  await ctx.app.relay.idle();

  assert.equal((await ctx.api('DELETE', `/api/hubs/${hub.id}`)).status, 200);
  assert.equal((await ctx.api('GET', `/api/events/${ack.event_id}`)).status, 404);
  assert.equal((await fetch(data.hub.url, { method: 'POST', body: 'x' })).status, 404);
});

test('the link refuses oversized bodies, loops and unknown tokens', async () => {
  const small = await startApp({ maxBodyBytes: 100 });
  try {
    await small.login();
    const { data: { hub } } = await small.api('POST', '/api/hubs', { name: 'Limits' });
    assert.equal((await fetch(hub.url, { method: 'POST', body: 'x'.repeat(500) })).status, 413);
    assert.equal((await fetch(hub.url, { method: 'POST', body: 'x', headers: { 'x-onehook-hops': '3' } })).status, 508);
    assert.equal((await fetch(`${small.base}/h/${'a'.repeat(32)}`, { method: 'POST', body: 'x' })).status, 404);
    assert.equal((await fetch(hub.url, { method: 'OPTIONS' })).status, 204);
  } finally {
    await small.close();
  }
});

test('the dashboard API needs a signed-in session, and sign-in attempts are limited', async () => {
  const fresh = await startApp();
  try {
    const post = (body, type = 'application/json') => fetch(`${fresh.base}/api/login`, { method: 'POST', headers: { 'content-type': type }, body });
    assert.equal((await fetch(`${fresh.base}/api/hubs`)).status, 401);
    const forged = await fetch(`${fresh.base}/api/hubs`, { headers: { cookie: `onehook_session=${Date.now() + 99999}.forged` } });
    assert.equal(forged.status, 401);
    // A cross-site form post cannot send JSON, so it is refused before anything happens.
    assert.equal((await post(`password=${PASSWORD}`, 'application/x-www-form-urlencoded')).status, 415);
    for (let i = 0; i < 8; i += 1) assert.equal((await post(JSON.stringify({ password: 'nope' }))).status, 401);
    assert.equal((await post(JSON.stringify({ password: 'nope' }))).status, 401); // attempt 10
    assert.equal((await post(JSON.stringify({ password: PASSWORD }))).status, 429, 'locked out, even with the right password');
  } finally {
    await fresh.close();
  }
});

test('private network destinations are blocked unless explicitly allowed', async () => {
  const strict = await startApp({ allowPrivateDestinations: false });
  try {
    await strict.login();
    const { data: { hub } } = await strict.api('POST', '/api/hubs', { name: 'Strict' });
    for (const url of ['http://127.0.0.1:8080/x', 'http://localhost/x', 'http://169.254.169.254/latest/meta-data', 'http://[::1]/x', 'http://10.0.0.5/x', 'http://2130706433/x', 'ftp://example.com/x', 'not a url']) {
      const res = await strict.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Bad', url });
      assert.equal(res.status, 400, `${url} should be refused`);
    }
    const ok = await strict.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Good', url: 'https://example.com/webhook' });
    assert.equal(ok.status, 201);
  } finally {
    await strict.close();
  }
});

test('a hostname that resolves to a private address is refused at connection time', async () => {
  const target = await receiver();
  const viaName = target.url.replace('127.0.0.1', 'localhost');
  await assert.rejects(sendRequest({ url: viaName, method: 'POST', body: Buffer.from('x') }), (err) => err.code === 'EPRIVATE');
  await assert.rejects(sendRequest({ url: target.url, method: 'POST', body: Buffer.from('x') }), (err) => err.code === 'EPRIVATE');
  assert.equal(target.calls.length, 0);
  const allowed = await sendRequest({ url: target.url, method: 'POST', body: Buffer.from('x'), allowPrivate: true });
  assert.equal(allowed.status, 200);
});

test('a slow destination times out and is reported', async () => {
  const slow = http.createServer(() => { /* never answers */ });
  await new Promise((r) => slow.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      sendRequest({ url: `http://127.0.0.1:${slow.address().port}/`, method: 'POST', body: Buffer.from('x'), allowPrivate: true, timeoutMs: 150 }),
      /No response within/,
    );
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});

test('two workers never take the same delivery, and stranded ones are put back', async () => {
  // Its own app: this test stops the worker, and the shared app's worker has to stay running for the others.
  const mine = await startApp();
  const { db } = mine.app;
  const hub = await db.createHub('Claims');
  const destinations = [];
  for (let i = 0; i < 12; i += 1) destinations.push(await db.createDestination(hub.id, { label: `D${i}`, url: 'http://127.0.0.1:9/x' }));

  const other = await createApp(testConfig({ databaseSchema: mine.app.config.databaseSchema }));
  try {
    if (!PG_URL) return; // SQLite in memory is private to one process; the race only exists on a shared database
    await mine.app.relay.stop(); // keep the app's own worker away while we work the queue by hand
    const event = await db.recordEvent({ hubId: hub.id, method: 'POST', query: '', headers: {}, body: null, contentType: '', sourceIp: '', isTest: false, destinations });
    const [first, second] = await Promise.all([db.claimDue(8), other.db.claimDue(8)]);
    const ids = [...first, ...second].map((d) => d.id);
    assert.equal(ids.length, 12);
    assert.equal(new Set(ids).size, 12, 'no delivery claimed twice');
    assert.equal(await db.recoverStale(Date.now() - 60_000), 0, 'fresh claims are left alone');
    assert.equal(await db.recoverStale(Date.now() + 1000), 12, 'overdue claims go back in the queue');
    assert.equal((await db.claimDue(50)).length, 12);
    assert.equal((await db.listDeliveriesForEvent(event)).length, 12);
  } finally {
    await other.close();
    await mine.close();
  }
});

test('serverless: the same app behind a fetch handler, with retries on the scheduled tick', async () => {
  const pending = [];
  const handler = createWebHandler({
    waitUntil: (promise) => pending.push(promise),
    config: testConfig({ serverless: true, trustProxy: true, cronSecret: 'tick-secret', retryDelaysSec: [1] }),
  });
  const settle = async () => { while (pending.length) await pending.shift(); };
  const origin = 'https://onehook.example';
  let cookie = '';
  const call = async (method, path, body, headers = {}) => {
    const res = await handler(new Request(origin + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), 'x-real-ip': '203.0.113.9', ...headers },
      body: body ? JSON.stringify(body) : undefined,
    }));
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: res.status === 204 ? null : await res.json() };
  };

  try {
    // Routes arrive the way vercel.json rewrites them.
    assert.deepEqual((await call('GET', '/api/index?__route=health')).data, { ok: true, storage: PG_URL ? 'postgres' : 'sqlite', mode: 'serverless' });
    assert.equal((await call('GET', '/api/index?__route=api&__path=hubs')).status, 401);
    const login = await call('POST', '/api/index?__route=api&__path=login', { password: PASSWORD });
    assert.equal(login.status, 200);
    assert.match(cookie, /^onehook_session=/);

    const steady = await receiver();
    const flaky = await receiver((_call, n) => (n < 2 ? 500 : 200));
    const { data: { hub } } = await call('POST', '/api/index?__route=api&__path=hubs', { name: 'Serverless' });
    assert.match(hub.url, /^https:\/\/onehook\.example\/h\//);
    for (const [label, r] of [['Steady', steady], ['Flaky', flaky]]) {
      const added = await call('POST', `/api/index?__route=api&__path=hubs/${hub.id}/destinations`, { label, url: r.url });
      assert.equal(added.status, 201);
    }
    const token = hub.url.split('/h/')[1];

    const ack = await call('POST', `/api/index?__route=hook&__token=${token}&source=ad%20form&a=1+2`, { lead: 'Sam' }, { 'x-vercel-oidc-token': 'secret-platform-token', 'x-vercel-signature': 'keep-me' });
    assert.equal(ack.status, 200);
    assert.equal(ack.data.destinations, 2);
    await settle();

    assert.equal(steady.calls.length, 1);
    assert.equal(steady.calls[0].url, '/hook?source=ad%20form&a=1+2', 'routing parameters and the token are stripped, the rest is untouched');
    assert.equal(steady.calls[0].body, '{"lead":"Sam"}');
    assert.equal(steady.calls[0].headers['x-vercel-oidc-token'], undefined, 'platform credentials are not forwarded');
    assert.equal(steady.calls[0].headers['x-vercel-signature'], 'keep-me');
    assert.equal(flaky.calls.length, 1, 'the retry waits for the next tick');

    const detail = await call('GET', `/api/index?__route=api&__path=events/${ack.data.event_id}`);
    assert.equal(detail.data.event.headers['x-vercel-oidc-token'], undefined, 'platform credentials are not stored');
    assert.equal(detail.data.event.source_ip, '203.0.113.9');

    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await call('POST', '/api/index?__route=api&__path=cron/tick')).status, 401);
    assert.equal((await call('POST', '/api/index?__route=api&__path=cron/tick', null, { authorization: 'Bearer wrong' })).status, 401);
    const tick = await call('POST', '/api/index?__route=api&__path=cron/tick', null, { authorization: 'Bearer tick-secret' });
    assert.equal(tick.status, 202);
    await settle();
    assert.equal(flaky.calls.length, 2);
    assert.equal(steady.calls.length, 1);

    // The plain paths work too, for platforms that pass the original URL through.
    const direct = await call('POST', `/h/${token}`, { lead: 'Direct' });
    assert.equal(direct.status, 200);
    await settle();
    assert.equal(steady.calls.length, 2);
    assert.equal(steady.calls[1].url, '/hook');
  } finally {
    await settle();
    await (await handler.app()).close();
  }
});

test('serverless: sign-in is refused until a password is configured', async () => {
  const handler = createWebHandler({ config: testConfig({ serverless: true, adminPassword: '' }) });
  try {
    const res = await handler(new Request('https://onehook.example/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"password":""}',
    }));
    assert.equal(res.status, 503);
    assert.match((await res.json()).error, /ADMIN_PASSWORD/);
  } finally {
    await (await handler.app()).close();
  }
});

test('row health, link numbers, a single-row test and the problems filter', async () => {
  const own = await startApp();
  try {
    await own.login();
    const good = await receiver();
    const bad = await receiver(() => 400);
    const quiet = await receiver();
    const { data: { hub } } = await own.api('POST', '/api/hubs', { name: 'Health' });
    const add = async (label, r) => (await own.api('POST', `/api/hubs/${hub.id}/destinations`, { label, url: r.url })).data.destination;
    const [g, b, q] = [await add('Good', good), await add('Bad', bad), await add('Quiet', quiet)];
    await own.api('PATCH', `/api/destinations/${q.id}`, { enabled: false });

    let detail = (await own.api('GET', `/api/hubs/${hub.id}`)).data;
    assert.deepEqual(detail.destinations.map((d) => d.last), [null, null, null]);
    assert.deepEqual(detail.stats, { calls: 0, delivered: 0, failed: 0, held: 0, retrying: 0, has_test: false, has_real_call: false });

    // A test aimed at one row reaches only that row, even while the row is switched off.
    const single = await own.api('POST', `/api/destinations/${q.id}/test`);
    assert.equal(single.status, 200);
    await own.app.relay.idle();
    assert.equal(quiet.calls.length, 1);
    assert.match(quiet.calls[0].body, /onehook\.test/);
    assert.equal(good.calls.length + bad.calls.length, 0);

    await fetch(hub.url, { method: 'POST', body: 'real' });
    await own.app.relay.idle();
    assert.equal(quiet.calls.length, 1, 'a switched-off row gets no real calls');

    detail = (await own.api('GET', `/api/hubs/${hub.id}`)).data;
    const last = Object.fromEntries(detail.destinations.map((d) => [d.label, d.last]));
    assert.equal(last.Good.status, 'delivered');
    assert.equal(last.Bad.status, 'failed');
    assert.equal(last.Bad.status_code, 400);
    assert.equal(last.Quiet.status, 'delivered');
    assert.deepEqual(detail.stats, { calls: 2, delivered: 2, failed: 1, held: 0, retrying: 0, has_test: true, has_real_call: true });

    const all = (await own.api('GET', `/api/hubs/${hub.id}/events`)).data.events;
    const problems = (await own.api('GET', `/api/hubs/${hub.id}/events?filter=problems`)).data.events;
    assert.equal(all.length, 2);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].is_test, false);
    assert.ok(g.id && b.id);
  } finally {
    await own.close();
  }
});

// Stands between the app and Postgres and writes down the type of every message the app sends.
function wiretap(target) {
  const sessions = [];
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port) || 5432, target.hostname);
    const session = { types: '', dead: false };
    sessions.push(session);
    let pending = Buffer.alloc(0);
    let started = false;
    client.on('data', (chunk) => {
      if (session.dead) return; // swallowed: what a connection looks like after its other end has gone away quietly
      upstream.write(chunk);
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        if (!started) { // the first message has no type byte: length, then protocol version
          if (pending.length < 8) return;
          const length = pending.readInt32BE(0);
          if (pending.length < length) return;
          started = pending.readInt32BE(4) === 196608;
          pending = pending.subarray(length);
          continue;
        }
        if (pending.length < 5) return;
        const length = pending.readInt32BE(1);
        if (pending.length < length + 1) return;
        session.types += String.fromCharCode(pending[0]);
        pending = pending.subarray(length + 1);
      }
    });
    upstream.on('data', (chunk) => client.write(chunk));
    const end = () => { client.destroy(); upstream.destroy(); };
    client.on('error', end); upstream.on('error', end); client.on('close', end); upstream.on('close', end);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, sessions, close: () => server.close() })));
}

// A transaction pooler (Supabase's port 6543, PgBouncer) lends one database connection to many clients,
// swapping between queries. A query sent in two steps (Parse and Describe, wait, then Bind and Execute)
// can strand that shared connection half-finished, and the next client to get it waits for ever. This
// went wrong in production once. Every query must leave in one step that ends in a Sync.
test('sender check: a secret header lets the sender in and keeps everyone else out', async () => {
  const company = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Guarded' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Company', url: company.url });
  assert.equal(hub.guard.mode, 'none');

  const set = await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'header' });
  assert.equal(set.status, 200);
  const { header, secret } = set.data.hub.guard;
  assert.equal(header, 'X-OneHook-Secret');
  assert.ok(secret.length >= 24, 'a secret is made when none is given');

  const post = (headers) => fetch(hub.url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"n":1}' });
  const missing = await post({});
  assert.equal(missing.status, 401);
  assert.match((await missing.json()).error, /header is missing/);
  assert.equal((await post({ 'X-OneHook-Secret': 'not-the-secret' })).status, 401);
  await ctx.app.relay.idle();
  assert.equal(company.calls.length, 0, 'a refused call is not passed on');
  assert.equal((await ctx.api('GET', `/api/hubs/${hub.id}/events`)).data.events.length, 0, 'or stored');

  assert.equal((await post({ 'X-OneHook-Secret': secret, 'x-other': 'kept' })).status, 200);
  await ctx.app.relay.idle();
  assert.equal(company.calls.length, 1);
  assert.equal(company.calls[0].headers['x-onehook-secret'], undefined, 'the secret itself is never passed on');
  assert.equal(company.calls[0].headers['x-other'], 'kept');

  const detail = await ctx.api('GET', `/api/hubs/${hub.id}`);
  assert.equal(detail.data.hub.rejected_count, 2);
  assert.ok(detail.data.hub.last_rejected_at);

  // The same secret in an Authorization header, with or without "Bearer".
  await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'header', header: 'Authorization', secret: 'a-long-enough-secret' });
  assert.equal((await post({ authorization: 'Bearer a-long-enough-secret' })).status, 200);
  assert.equal((await post({ authorization: 'Bearer something-else-entirely' })).status, 401);

  // The dashboard's own test call is not a sender and is not checked.
  assert.equal((await ctx.api('POST', `/api/hubs/${hub.id}/test`)).status, 200);

  assert.equal((await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'header', secret: 'short' })).status, 400);
  assert.equal((await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'header', header: 'Bad Name' })).status, 400);
  assert.equal((await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'none' })).data.hub.guard.secret, '');
  assert.equal((await post({})).status, 200, 'switched off again, anyone with the link can send');
});

test('sender check: a signature of the body, in hex or base64', async () => {
  const company = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Signed' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Company', url: company.url });
  const secret = 'shared-signing-secret';
  await ctx.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'hmac', header: 'X-Hub-Signature-256', secret });
  const body = '{"order":42,"note":"café"}';
  const sign = (text, encoding) => createHmac('sha256', secret).update(text).digest(encoding);
  const post = (signature, sent = body) => fetch(hub.url, { method: 'POST', headers: { 'x-hub-signature-256': signature }, body: sent });

  assert.equal((await post(`sha256=${sign(body, 'hex')}`)).status, 200);
  assert.equal((await post(sign(body, 'base64'))).status, 200);
  assert.equal((await post(sign(body, 'hex').toUpperCase())).status, 200);
  assert.equal((await post(`sha256=${sign(body, 'hex')}`, `${body} `)).status, 401, 'one changed byte breaks the signature');
  assert.equal((await post('sha256=0000')).status, 401);
  assert.equal((await fetch(hub.url, { method: 'POST', body })).status, 401);
  await ctx.app.relay.idle();
  assert.equal(company.calls.length, 3);
  assert.equal(company.calls[0].headers['x-hub-signature-256'], `sha256=${sign(body, 'hex')}`, 'the signature travels on, so the company can check it too');
  assert.equal(company.calls[0].body, body);
});

test('a row that keeps failing raises an alert, is paused, holds its calls, and gets them on resume', async () => {
  const alarm = await receiver();
  let up = false;
  const flaky = await receiver(() => (up ? 200 : 503));
  const steady = await receiver();
  const one = await startApp({ alertAfterFailures: 2, pauseAfterFailures: 4, alertWebhookUrl: alarm.url });
  try {
    await one.login();
    const { data: { hub } } = await one.api('POST', '/api/hubs', { name: 'Clinic' });
    const { data: { destination: bad } } = await one.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Flaky CRM', url: flaky.url });
    await one.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Steady', url: steady.url });

    // A failing test call says nothing about the row: a real service often rejects a made-up body.
    await one.api('POST', `/api/destinations/${bad.id}/test`);
    await one.app.relay.idle();
    assert.equal(alarm.calls.length, 0);
    const testTries = flaky.calls.length;

    await fetch(hub.url, { method: 'POST', body: 'first' });
    await one.app.relay.idle();
    assert.equal(steady.calls.length, 1, 'the row that works is not held up');
    assert.equal(flaky.calls.length - testTries, 4, 'the failing row stops being tried once it is paused');
    assert.deepEqual(alarm.calls.map((c) => JSON.parse(c.body).kind), ['row_failing', 'row_paused']);
    const failing = JSON.parse(alarm.calls[0].body);
    assert.match(failing.text, /"Flaky CRM" on the link "Clinic" is not answering\. 2 failed attempts in a row\. Last error: Destination answered 503/);
    assert.equal(failing.row.label, 'Flaky CRM');
    assert.equal(failing.link.name, 'Clinic');
    assert.match(JSON.parse(alarm.calls[1].body).text, /was paused after 4 failed attempts in a row/);

    // While it is paused, new calls are kept for it instead of being lost or tried.
    const second = await (await fetch(hub.url, { method: 'POST', body: 'second' })).json();
    assert.equal(second.destinations, 1, 'the sender is told how many rows are getting it now');
    await one.app.relay.idle();
    assert.equal(steady.calls.length, 2);
    assert.equal(flaky.calls.length - testTries, 4);
    assert.equal(alarm.calls.length, 2, 'no more alerts while it stays paused');

    let detail = (await one.api('GET', `/api/hubs/${hub.id}`)).data;
    let row = detail.destinations.find((d) => d.id === bad.id);
    assert.equal(row.enabled, false);
    assert.equal(row.paused, true);
    assert.equal(row.resendable, 2);
    assert.equal(detail.stats.held, 2);
    const log = (await one.api('GET', `/api/hubs/${hub.id}/events`)).data.events;
    assert.deepEqual(log.filter((e) => !e.is_test).map((e) => e.deliveries.find((d) => d.label === 'Flaky CRM').status), ['held', 'held']);
    assert.equal((await one.api('GET', `/api/hubs/${hub.id}/events?filter=problems`)).data.events.filter((e) => !e.is_test).length, 2, 'held calls count as problems');

    // The company fixes its side. Resume sends everything it missed, in full.
    up = true;
    const resumed = await one.api('POST', `/api/destinations/${bad.id}/resume`);
    assert.equal(resumed.data.resent, 2);
    await one.app.relay.idle();
    assert.deepEqual(flaky.calls.slice(-2).map((c) => c.body).sort(), ['first', 'second']);
    detail = (await one.api('GET', `/api/hubs/${hub.id}`)).data;
    row = detail.destinations.find((d) => d.id === bad.id);
    assert.deepEqual([row.enabled, row.paused, row.resendable, row.fail_streak], [true, false, 0, 0]);
    assert.equal(detail.stats.held, 0);
    assert.equal(JSON.parse(alarm.calls.at(-1).body).kind, 'row_recovered', 'whoever got the pause alert is told the row is back');
    assert.equal(alarm.calls.filter((c) => JSON.parse(c.body).kind === 'row_recovered').length, 1);
  } finally {
    await one.close();
  }
});

test('a row that recovers on its own says so, and switching a row by hand clears its record', async () => {
  const alarm = await receiver();
  const wobbly = await receiver((call, n) => (n <= 2 ? 500 : 200));
  const one = await startApp({ alertAfterFailures: 2, pauseAfterFailures: 0, alertWebhookUrl: alarm.url });
  try {
    await one.login();
    const { data: { hub } } = await one.api('POST', '/api/hubs', { name: 'Shop' });
    const { data: { destination } } = await one.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Wobbly', url: wobbly.url });
    await fetch(hub.url, { method: 'POST', body: 'x' });
    await one.app.relay.idle();
    assert.equal(wobbly.calls.length, 3);
    assert.deepEqual(alarm.calls.map((c) => JSON.parse(c.body).kind), ['row_failing', 'row_recovered']);
    assert.match(JSON.parse(alarm.calls[1].body).text, /"Wobbly" on the link "Shop" is answering again/);
    assert.equal((await one.api('GET', `/api/hubs/${hub.id}`)).data.destinations[0].fail_streak, 0);

    // Never pausing is a choice: with the limit at 0 a dead row is only ever alerted about.
    const dead = await receiver(() => 503);
    const { data: { destination: d2 } } = await one.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Dead', url: dead.url });
    await fetch(hub.url, { method: 'POST', body: 'y' });
    await one.app.relay.idle();
    let row = (await one.api('GET', `/api/hubs/${hub.id}`)).data.destinations.find((d) => d.id === d2.id);
    assert.deepEqual([row.enabled, row.paused, row.fail_streak, row.resendable], [true, false, 5, 1]);
    await one.api('PATCH', `/api/destinations/${d2.id}`, { enabled: false });
    row = (await one.api('GET', `/api/hubs/${hub.id}`)).data.destinations.find((d) => d.id === d2.id);
    assert.deepEqual([row.enabled, row.paused, row.fail_streak], [false, false, 0]);
    assert.equal((await one.api('POST', `/api/destinations/${d2.id}/resend`)).status, 400, 'a row that is off is not sent anything');
    void destination;
  } finally {
    await one.close();
  }

  // A short outage in a busy minute pauses nothing: the row must also have been failing for a while.
  const blip = await receiver(() => 503);
  const two = await startApp({ pauseAfterFailures: 2, pauseMinFailingMs: 60_000 });
  try {
    await two.login();
    const { data: { hub } } = await two.api('POST', '/api/hubs', { name: 'Busy' });
    await two.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Blip', url: blip.url });
    await fetch(hub.url, { method: 'POST', body: 'z' });
    await two.app.relay.idle();
    const row = (await two.api('GET', `/api/hubs/${hub.id}`)).data.destinations[0];
    assert.deepEqual([row.enabled, row.paused, row.fail_streak], [true, false, 5]);
  } finally {
    await two.close();
  }
});

test('alert settings: saved from the dashboard, checked, and testable', async () => {
  const alarm = await receiver();
  const one = await startApp({});
  try {
    await one.login();
    assert.deepEqual((await one.api('GET', '/api/settings')).data.alerts, { url: '', alert_after: 0, pause_after: 0, pause_min_minutes: 0 });
    const noAddress = await one.api('POST', '/api/settings/alerts/test');
    assert.equal(noAddress.status, 400);
    assert.match(noAddress.data.error, /No alert address is set/);
    assert.equal((await one.api('PUT', '/api/settings', { alerts: { url: 'not a url' } })).status, 400);
    assert.equal((await one.api('PUT', '/api/settings', { alerts: { url: 'ftp://example.com/x' } })).status, 400);

    const saved = await one.api('PUT', '/api/settings', { alerts: { url: alarm.url, alert_after: 3, pause_after: 12 } });
    assert.deepEqual(saved.data.alerts, { url: alarm.url, alert_after: 3, pause_after: 12, pause_min_minutes: 0 });
    assert.deepEqual((await one.api('GET', '/api/settings')).data.alerts, saved.data.alerts);
    assert.equal((await one.api('POST', '/api/settings/alerts/test')).status, 200);
    const sent = JSON.parse(alarm.calls[0].body);
    assert.equal(sent.kind, 'test');
    assert.equal(sent.source, 'onehook');
    assert.match(sent.text, /this is a test alert/);
    assert.match(alarm.calls[0].headers['content-type'], /application\/json/);

    // Saving one thing leaves the others alone; clearing the address switches alerts off.
    assert.deepEqual((await one.api('PUT', '/api/settings', { alerts: { pause_after: 0 } })).data.alerts, { url: alarm.url, alert_after: 3, pause_after: 0, pause_min_minutes: 0 });
    assert.equal((await one.api('PUT', '/api/settings', { alerts: { url: '' } })).data.alerts.url, '');
  } finally {
    await one.close();
  }
});

test('a stored call can be sent again, to every row or to one', async () => {
  const a = await receiver();
  const b = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Again' });
  const { data: { destination: rowA } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'A', url: a.url });
  const { data: { destination: rowB } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'B', url: b.url });
  const ack = await (await fetch(`${hub.url}?ref=7`, { method: 'PUT', headers: { 'content-type': 'text/plain', 'x-trace': 't-1' }, body: 'the original body' })).json();
  await ctx.app.relay.idle();

  const all = await ctx.api('POST', `/api/events/${ack.event_id}/replay`, {});
  assert.deepEqual([all.status, all.data.destinations], [200, 2]);
  await ctx.app.relay.idle();
  assert.equal(a.calls.length, 2);
  assert.equal(b.calls.length, 2);
  for (const key of ['method', 'url', 'body']) assert.equal(a.calls[1][key], a.calls[0][key], `${key} is the same the second time`);
  assert.equal(a.calls[1].headers['x-trace'], 't-1');
  assert.equal(a.calls[1].headers['x-onehook-event-id'], ack.event_id);
  assert.notEqual(a.calls[1].headers['x-onehook-delivery-id'], a.calls[0].headers['x-onehook-delivery-id']);

  assert.equal((await ctx.api('POST', `/api/events/${ack.event_id}/replay`, { destination_id: rowB.id })).data.destinations, 1);
  await ctx.app.relay.idle();
  assert.deepEqual([a.calls.length, b.calls.length], [2, 3]);
  const stored = (await ctx.api('GET', `/api/events/${ack.event_id}`)).data.event;
  assert.equal(stored.deliveries.length, 5, 'each send is kept beside the earlier ones');
  assert.ok(stored.deliveries.every((d) => d.status === 'delivered'));

  await ctx.api('PATCH', `/api/destinations/${rowA.id}`, { enabled: false });
  assert.equal((await ctx.api('POST', `/api/events/${ack.event_id}/replay`, { destination_id: rowA.id })).status, 400);
  assert.equal((await ctx.api('POST', `/api/events/${ack.event_id}/replay`, {})).data.destinations, 1, 'only rows that are on');
  assert.equal((await ctx.api('POST', '/api/events/no-such-call/replay', {})).status, 404);
  await ctx.app.relay.idle();

  // A call that failed for a row and was then sent to it again no longer counts as one it is missing.
  const picky = await receiver((call, n) => (n === 1 ? 400 : 200));
  const { data: { destination: rowC } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'C', url: picky.url });
  const later = await (await fetch(hub.url, { method: 'POST', body: 'second' })).json();
  await ctx.app.relay.idle();
  const missing = async () => (await ctx.api('GET', `/api/hubs/${hub.id}`)).data.destinations.find((d) => d.id === rowC.id).resendable;
  assert.equal(await missing(), 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await ctx.api('POST', `/api/events/${later.event_id}/replay`, { destination_id: rowC.id });
  await ctx.app.relay.idle();
  assert.equal(picky.calls.length, 2);
  assert.equal(await missing(), 0);
  assert.equal((await ctx.api('POST', `/api/destinations/${rowC.id}/resend`)).data.resent, 0);
});

test('postgres: every query is sent in one step, so a shared pooler connection is never left half-finished', { skip: !PG_URL }, async () => {
  const target = new URL(PG_URL);
  const tap = await wiretap(target);
  const through = new URL(PG_URL);
  through.hostname = '127.0.0.1';
  through.port = String(tap.port);
  const one = await startApp({ databaseUrl: through.href, serverless: true });
  try {
    await one.login();
    const { data: { hub } } = await one.api('POST', '/api/hubs', { name: 'Through a pooler' });
    const [a, b] = await Promise.all([receiver(), receiver(() => 500)]);
    for (const [label, r] of [['A', a], ['B', b]]) await one.api('POST', `/api/hubs/${hub.id}/destinations`, { label, url: r.url });
    const hit = await fetch(hub.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"n":1}' });
    assert.equal(hit.status, 200);
    await one.app.relay.tick(2000);
    // The dashboard asks for several things at once, more than the three connections a function may hold.
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      one.api('GET', i % 3 === 0 ? '/api/hubs' : i % 3 === 1 ? `/api/hubs/${hub.id}` : `/api/hubs/${hub.id}/events`)));
    assert.ok(answers.every((r) => r.status === 200));
    const detail = answers[1].data;
    assert.equal(detail.stats.calls, 1);
    assert.equal(detail.destinations.length, 2);
    assert.equal(detail.destinations[0].last.status, 'delivered');
    assert.equal((await one.api('POST', `/api/hubs/${hub.id}/test`)).status, 200);
    await one.app.relay.tick(2000);
    assert.equal((await one.api('DELETE', `/api/hubs/${hub.id}`)).status, 200);

    const sent = tap.sessions.map((s) => s.types.replace(/^p+/, '')); // p: password exchange at sign-on
    assert.ok(sent.length >= 2 && sent.join('').length > 60, 'the app talked to Postgres through the tap');
    for (const types of sent) {
      assert.ok(!types.includes('H'), `a Flush was sent, which means a query went out in two steps: ${types}`);
      // Q is a plain query. P B D E S is Parse, Bind, Describe, Execute, Sync: text and values together. X closes.
      assert.match(types, /^(?:Q|PBDES)*X?$/, `unexpected message order: ${types}`);
    }
  } finally {
    await one.close();
    tap.close();
  }
});

test('postgres: connections that have gone silent cost one short wait, not a stuck request', { skip: !PG_URL }, async () => {
  const tap = await wiretap(new URL(PG_URL));
  const through = new URL(PG_URL);
  through.hostname = '127.0.0.1';
  through.port = String(tap.port);
  const one = await startApp({ databaseUrl: through.href, serverless: true, databaseQueryTimeoutMs: 300 });
  try {
    await one.login();
    await one.api('POST', '/api/hubs', { name: 'Still here' });
    await Promise.all(Array.from({ length: 6 }, () => one.api('GET', '/api/hubs'))); // open every connection it may hold
    for (const session of tap.sessions) session.dead = true;

    const started = Date.now();
    const res = await one.api('GET', '/api/hubs');
    assert.equal(res.status, 200, 'the request is answered from a new connection');
    assert.equal(res.data.hubs.length, 1);
    assert.ok(Date.now() - started < 3000, `answered in ${Date.now() - started} ms`);
    assert.equal((await one.api('GET', '/api/hubs')).status, 200);
  } finally {
    await one.close();
    tap.close();
  }
});

test('postgres: everything moves to a database of its own, and the copy can be run twice', { skip: !PG_URL }, async () => {
  const { copyDatabase, compareDatabases } = await import('../src/move.js');
  const company = await receiver();
  const broken = await receiver(() => 400);
  const old = await startApp({ alertAfterFailures: 0 });
  const fromSchema = old.app.config.databaseSchema;
  const toSchema = `onehook_t_${randomBytes(5).toString('hex')}`;
  schemas.push(toSchema);
  let moved;
  try {
    await old.login();
    const { data: { hub } } = await old.api('POST', '/api/hubs', { name: 'Moving day' });
    await old.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Company', url: company.url });
    await old.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Broken', url: broken.url });
    await old.api('PUT', `/api/hubs/${hub.id}/guard`, { mode: 'header', secret: 'a-long-enough-secret' });
    await old.api('PUT', '/api/settings', { alerts: { url: company.url, alert_after: 4, pause_after: 9 } });
    const bytes = Buffer.from([0, 255, 1, 254, 10, 13, 0]);
    const send = (body, type) => fetch(hub.url, { method: 'POST', headers: { 'content-type': type, 'x-onehook-secret': 'a-long-enough-secret' }, body });
    const first = await (await send(bytes, 'application/octet-stream')).json();
    await send('{"n":2}', 'application/json');
    await old.app.relay.idle();

    const where = { fromUrl: PG_URL, fromSchema, toUrl: PG_URL, toSchema };
    const run = await copyDatabase(where);
    assert.ok(run.complete);
    // Two settings: the alert settings and the key that signs dashboard sessions, so nobody is signed out by the move.
    assert.deepEqual(run.tables.map((t) => [t.table, t.copied]), [['settings', 2], ['hubs', 1], ['destinations', 2], ['events', 2], ['deliveries', 4]]);

    // A call that arrives after the first copy comes across on the second, and nothing is copied twice.
    await send('{"n":3}', 'application/json');
    await old.app.relay.idle();
    assert.equal((await compareDatabases(where)).complete, false);
    const again = await copyDatabase(where);
    assert.deepEqual(again.tables.map((t) => t.copied), [0, 0, 0, 1, 2]);
    assert.ok((await compareDatabases(where)).complete);
    await assert.rejects(copyDatabase({ ...where, toSchema: fromSchema }), /same place/);

    // The app started on the new database sees the same links, rows, settings and history.
    moved = await startApp({ databaseSchema: toSchema });
    schemas.pop(); // startApp noted a schema name of its own that was never used
    await moved.login();
    const before = (await old.api('GET', `/api/hubs/${hub.id}`)).data;
    const after = (await moved.api('GET', `/api/hubs/${hub.id}`)).data;
    assert.deepEqual(after.hub.guard, before.hub.guard);
    assert.equal(new URL(after.hub.url).pathname, new URL(before.hub.url).pathname, 'the shared link is the same link');
    assert.deepEqual(after.destinations.map((d) => [d.label, d.url, d.enabled, d.resendable]), before.destinations.map((d) => [d.label, d.url, d.enabled, d.resendable]));
    assert.deepEqual(after.stats, before.stats);
    assert.deepEqual((await moved.api('GET', '/api/settings')).data.alerts, (await old.api('GET', '/api/settings')).data.alerts);
    const stored = await moved.app.db.getEvent(first.event_id);
    assert.ok(Buffer.from(stored.body).equals(bytes), 'a binary body arrives byte for byte');

    // And it works there: the same link takes a call and passes it on.
    const calls = company.calls.length;
    const res = await fetch(`${moved.base}${new URL(after.hub.url).pathname}`, { method: 'POST', headers: { 'x-onehook-secret': 'a-long-enough-secret' }, body: 'hello from the new home' });
    assert.equal(res.status, 200);
    await moved.app.relay.idle();
    assert.equal(company.calls.length, calls + 1);
  } finally {
    await old.close();
    if (moved) await moved.close();
  }
});

test('a call shows what kind it is, and a company can say whether it acted on it', async () => {
  // Answers like an n8n workflow that only starts on one kind of event.
  const picky = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let event = '';
      try { event = JSON.parse(Buffer.concat(chunks).toString('utf8')).event || ''; } catch { /* not JSON */ }
      const reply = event === 'estimate.completed'
        ? { acted: true, did: 'estimate run started' }
        : { acted: false, reason: `This workflow does not start on ${event || 'this call'}` };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => picky.listen(0, '127.0.0.1', resolve));
  receivers.push({ close: () => picky.close() });
  const plain = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Verdicts' });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Workflow', url: `http://127.0.0.1:${picky.address().port}/hook` });
  await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Plain', url: plain.url });
  const send = (body, type = 'application/json') => fetch(hub.url, { method: 'POST', headers: { 'content-type': type }, body });

  await send('{"event":"estimate.updated","estimate":{"id":"x"}}');
  await ctx.app.relay.idle();
  let detail = (await ctx.api('GET', `/api/hubs/${hub.id}`)).data;
  const last = (label) => detail.destinations.find((d) => d.label === label).last;
  assert.deepEqual([last('Workflow').status, last('Workflow').acted, last('Workflow').reason], ['delivered', false, 'This workflow does not start on estimate.updated']);
  assert.deepEqual([last('Plain').status, last('Plain').acted], ['delivered', null], 'a reply that says nothing leaves it at delivered');

  await send('{"event":"estimate.completed","estimate":{"id":"x"}}');
  await send('not json at all', 'text/plain');
  await ctx.app.relay.idle();
  const log = (await ctx.api('GET', `/api/hubs/${hub.id}/events`)).data.events;
  assert.deepEqual(log.map((e) => e.label).reverse(), ['estimate.updated', 'estimate.completed', '']);
  const completed = log.find((e) => e.label === 'estimate.completed').deliveries.find((d) => d.label === 'Workflow');
  assert.deepEqual([completed.status, completed.acted, completed.reason], ['delivered', true, 'estimate run started']);
  // Being told "nothing to do" is not a failure: it is not a problem, it is not retried and it does not count against the row.
  assert.equal((await ctx.api('GET', `/api/hubs/${hub.id}/events?filter=problems`)).data.events.length, 0);
  detail = (await ctx.api('GET', `/api/hubs/${hub.id}`)).data;
  assert.equal(detail.destinations.find((d) => d.label === 'Workflow').fail_streak, 0);
  assert.equal(detail.stats.failed, 0);
});

test('a row can take only some kinds of call, or every kind but some', async () => {
  const nexgen = await receiver();
  const corporate = await receiver();
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Split' });
  const { data: { destination: a } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'NexGen', url: nexgen.url });
  const { data: { destination: b } } = await ctx.api('POST', `/api/hubs/${hub.id}/destinations`, { label: 'Corporate', url: corporate.url });
  assert.deepEqual(a.takes, { mode: 'all', events: [] });

  const only = await ctx.api('PATCH', `/api/destinations/${a.id}`, { takes: { mode: 'only', events: 'Estimate.Completed, estimate.option.approval_status_changed' } });
  assert.deepEqual(only.data.destination.takes, { mode: 'only', events: ['estimate.completed', 'estimate.option.approval_status_changed'] });
  await ctx.api('PATCH', `/api/destinations/${b.id}`, { takes: { mode: 'except', events: ['estimate.completed'] } });
  assert.equal((await ctx.api('PATCH', `/api/destinations/${b.id}`, { takes: { mode: 'only', events: '' } })).status, 400);
  assert.equal((await ctx.api('PATCH', `/api/destinations/${b.id}`, { takes: { mode: 'sometimes' } })).status, 400);

  const send = async (body, type = 'application/json') => {
    const ack = await (await fetch(hub.url, { method: 'POST', headers: { 'content-type': type }, body })).json();
    await ctx.app.relay.idle();
    return ack;
  };
  const counts = () => [nexgen.calls.length, corporate.calls.length];

  const completed = await send('{"event":"estimate.completed","estimate":{"id":"e1"}}');
  assert.equal(completed.destinations, 1);
  assert.deepEqual(counts(), [1, 0], 'a completed estimate goes to NexGen only');
  await send('{"event":"estimate.updated"}');
  assert.deepEqual(counts(), [1, 1], 'an update goes to Corporate only');
  await send('{"event":"estimate.option.approval_status_changed"}');
  assert.deepEqual(counts(), [2, 2], 'an approval goes to both: NexGen takes it and Corporate does not leave it out');
  await send('{"foo":"bar"}');
  await send('plain text', 'text/plain');
  assert.deepEqual(counts(), [2, 4], 'a call that does not name its kind only goes to the row that takes everything but a list');

  // A test from the dashboard checks the connection, so it goes to every row that is on.
  await ctx.api('POST', `/api/hubs/${hub.id}/test`);
  await ctx.app.relay.idle();
  assert.deepEqual(counts(), [3, 5]);

  // Sending a stored call again to every row follows the same rules; naming one row sends it there whatever the rule.
  assert.equal((await ctx.api('POST', `/api/events/${completed.event_id}/replay`, {})).data.destinations, 1);
  await ctx.app.relay.idle();
  assert.deepEqual(counts(), [4, 5]);
  await ctx.api('POST', `/api/events/${completed.event_id}/replay`, { destination_id: b.id });
  await ctx.app.relay.idle();
  assert.deepEqual(counts(), [4, 6]);

  const log = (await ctx.api('GET', `/api/hubs/${hub.id}/events`)).data.events;
  assert.deepEqual(log.find((e) => e.label === 'estimate.updated').deliveries.map((d) => d.label), ['Corporate']);

  // Back to everything.
  assert.deepEqual((await ctx.api('PATCH', `/api/destinations/${a.id}`, { takes: { mode: 'all' } })).data.destination.takes, { mode: 'all', events: [] });
  await send('{"event":"estimate.updated"}');
  assert.deepEqual(counts(), [5, 7]);
});

test('address, URL and routing helpers', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(validateDestinationUrl('  https://example.com/a#frag '), 'https://example.com/a');
  assert.equal(buildTargetUrl('https://example.com/a?key=1', 'b=2&b=3'), 'https://example.com/a?key=1&b=2&b=3');
  assert.deepEqual(
    forwardableHeaders({ Host: 'x', 'Content-Length': '3', 'X-Forwarded-For': '1.2.3.4', 'Stripe-Signature': 't=1', 'x-onehook-hops': '2', 'x-vercel-id': 'abc', 'cf-webhook-auth': 'k' }),
    { 'stripe-signature': 't=1', 'cf-webhook-auth': 'k' },
  );
  assert.deepEqual(storableHeaders({ 'x-onehook-hops': '2', 'x-vercel-oidc-token': 't', 'content-type': 'text/plain' }), { 'content-type': 'text/plain', 'x-onehook-hops': '2' });

  const route = (u) => resolveRoute(new URL(u, 'https://x.test'));
  assert.deepEqual(route('/h/abc?x=1'), { path: '/h/abc', search: '?x=1' });
  assert.deepEqual(route('/api/index?__route=hook&__token=abc&x=1&token=abc'), { path: '/h/abc', search: '?x=1' });
  assert.deepEqual(route('/api/index?__route=api&__path=hubs/1/events'), { path: '/api/hubs/1/events', search: '' });
  assert.deepEqual(route('/api/index?__route=health'), { path: '/healthz', search: '' });
});
