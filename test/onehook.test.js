import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { isPrivateAddress, sendRequest, validateDestinationUrl } from '../src/net.js';
import { buildTargetUrl, forwardableHeaders } from '../src/relay.js';

const PASSWORD = 'test-password';

// A throwaway webhook receiver that records what it was sent.
function startReceiver(respond = () => 200) {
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
      resolve({ calls, url: `http://127.0.0.1:${server.address().port}/hook`, close: () => server.close() });
    });
  });
}

async function startApp(overrides = {}) {
  const app = createApp(loadConfig({
    dataDir: ':memory:',
    adminPassword: PASSWORD,
    allowPrivateDestinations: true,
    retryDelaysSec: [0],
    workerIntervalMs: 20,
    quiet: true,
    publicBaseUrl: '',
    ...overrides,
  }));
  const { port } = await app.listen(0, '127.0.0.1');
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
  return { app, base, api, login };
}

let ctx;
const receivers = [];
before(async () => {
  ctx = await startApp();
  await ctx.login();
});
after(async () => {
  await ctx.app.close();
  for (const r of receivers) r.close();
});
const receiver = async (respond) => {
  const r = await startReceiver(respond);
  receivers.push(r);
  return r;
};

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

  let { data } = await ctx.api('GET', `/api/hubs/${hub.id}/events`);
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

test('regenerating the link kills the old one', async () => {
  const { data: { hub } } = await ctx.api('POST', '/api/hubs', { name: 'Rotate' });
  const { data } = await ctx.api('POST', `/api/hubs/${hub.id}/rotate`);
  assert.notEqual(data.hub.url, hub.url);
  assert.equal((await fetch(hub.url, { method: 'POST', body: 'x' })).status, 404);
  assert.equal((await fetch(data.hub.url, { method: 'POST', body: 'x' })).status, 200);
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
    await small.app.close();
  }
});

test('the dashboard API needs a signed-in session', async () => {
  const anonymous = await fetch(`${ctx.base}/api/hubs`);
  assert.equal(anonymous.status, 401);
  const wrong = await fetch(`${ctx.base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'nope' }),
  });
  assert.equal(wrong.status, 401);
  const forged = await fetch(`${ctx.base}/api/hubs`, { headers: { cookie: `onehook_session=${Date.now() + 99999}.forged` } });
  assert.equal(forged.status, 401);
  // A cross-site form post cannot send JSON, so it is refused before anything happens.
  const form = await fetch(`${ctx.base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${PASSWORD}`,
  });
  assert.equal(form.status, 415);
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
    await strict.app.close();
  }
});

test('address and URL helpers', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  assert.equal(validateDestinationUrl('  https://example.com/a#frag '), 'https://example.com/a');
  assert.equal(buildTargetUrl('https://example.com/a?key=1', 'b=2&b=3'), 'https://example.com/a?key=1&b=2&b=3');
  assert.deepEqual(
    forwardableHeaders({ Host: 'x', 'Content-Length': '3', 'X-Forwarded-For': '1.2.3.4', 'Stripe-Signature': 't=1', 'x-onehook-hops': '2' }),
    { 'stripe-signature': 't=1' },
  );
});

test('a hostname that resolves to a private address is refused at connection time', async () => {
  const target = await receiver();
  const viaName = target.url.replace('127.0.0.1', 'localhost');
  await assert.rejects(
    sendRequest({ url: viaName, method: 'POST', body: Buffer.from('x') }),
    (err) => err.code === 'EPRIVATE',
  );
  await assert.rejects(
    sendRequest({ url: target.url, method: 'POST', body: Buffer.from('x') }),
    (err) => err.code === 'EPRIVATE',
  );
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
