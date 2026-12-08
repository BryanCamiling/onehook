// Runs against SQLite by default. Set TEST_DATABASE_URL to run the same suite against Postgres.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';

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

  const retry = await ctx.api('POST', `/api/deliveries/${delivery.id}/retry`);
  assert.equal(retry.status, 200);
  await ctx.app.relay.idle();
  assert.equal(down.calls.length, 6);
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
  const { db } = ctx.app;
  const hub = await db.createHub('Claims');
  const destinations = [];
  for (let i = 0; i < 12; i += 1) destinations.push(await db.createDestination(hub.id, { label: `D${i}`, url: 'http://127.0.0.1:9/x' }));

  const other = await createApp(testConfig({ databaseSchema: ctx.app.config.databaseSchema }));
  try {
    if (!PG_URL) return; // SQLite in memory is private to one process; the race only exists on a shared database
    await ctx.app.relay.stop(); // keep the app's own worker away while we work the queue by hand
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
    assert.deepEqual(detail.stats, { calls: 0, delivered: 0, failed: 0, retrying: 0, has_test: false, has_real_call: false });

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
    assert.deepEqual(detail.stats, { calls: 2, delivered: 2, failed: 1, retrying: 0, has_test: true, has_real_call: true });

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
