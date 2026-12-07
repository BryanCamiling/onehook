// Runs the app on fetch-style serverless platforms (Vercel Functions):
// a function that takes a web Request and returns a web Response.

import { loadConfig } from './config.js';
import { createApp, HttpError } from './app.js';

// vercel.json rewrites every route to one function and passes the original route in
// these query parameters. They are routing plumbing, never part of the sender's message.
const ROUTE_PARAM = '__route';
const TOKEN_PARAM = '__token';
const PATH_PARAM = '__path';

export function resolveRoute(url) {
  const route = url.searchParams.get(ROUTE_PARAM);
  let path = url.pathname;
  if (route === 'hook') path = `/h/${url.searchParams.get(TOKEN_PARAM) || ''}`;
  else if (route === 'api') path = `/api/${url.searchParams.get(PATH_PARAM) || ''}`;
  else if (route === 'health') path = '/healthz';

  // Filter the raw query string piece by piece so everything else is forwarded exactly as sent.
  const hook = path.match(/^\/h\/([^/]+)/);
  const decode = (text) => {
    try { return decodeURIComponent(text.replace(/\+/g, ' ')); } catch { return text; }
  };
  const kept = url.search.replace(/^\?/, '').split('&').filter((piece) => {
    if (!piece) return false;
    const eq = piece.indexOf('=');
    const name = decode(eq === -1 ? piece : piece.slice(0, eq));
    const value = eq === -1 ? '' : decode(piece.slice(eq + 1));
    if (name === ROUTE_PARAM || name === TOKEN_PARAM || name === PATH_PARAM) return false;
    // Belt and braces: the link's own token must never travel on to a destination.
    if (hook && value === hook[1]) return false;
    return true;
  });
  return { path, search: kept.length ? `?${kept.join('&')}` : '' };
}

export function createWebHandler({ waitUntil, getDeadline, config: overrides } = {}) {
  let appPromise = null;
  const getApp = () => {
    if (!appPromise) {
      const config = loadConfig({ serverless: true, ...overrides });
      appPromise = createApp(config, { waitUntil, getDeadline }).catch((err) => {
        appPromise = null; // try again on the next request
        throw err;
      });
    }
    return appPromise;
  };

  async function handler(request) {
    let app;
    try {
      app = await getApp();
    } catch (err) {
      console.error('[onehook] could not start:', err);
      const reason = /DATABASE_URL is not set/.test(err.message) ? err.message : 'Check DATABASE_URL and the function logs.';
      return Response.json({ ok: false, error: `OneHook could not start. ${reason}` }, { status: 500 });
    }

    const url = new URL(request.url);
    const { path, search } = resolveRoute(url);
    const headers = Object.fromEntries(request.headers);
    const first = (name) => String(headers[name] || '').split(',')[0].trim();

    let cached = null;
    const readBody = async (limit) => {
      const tooBig = () => new HttpError(413, `Body is larger than the ${limit} byte limit`);
      const declared = Number.parseInt(headers['content-length'] ?? '', 10);
      if (Number.isFinite(declared) && declared > limit) throw tooBig();
      cached ??= Buffer.from(await request.arrayBuffer());
      if (cached.length > limit) throw tooBig();
      return cached;
    };

    const result = await app.handle({
      method: request.method,
      path,
      search,
      headers,
      host: first('x-forwarded-host') || headers.host || url.host,
      https: (first('x-forwarded-proto') || url.protocol.replace(':', '')) === 'https',
      ip: first('x-real-ip') || first('x-forwarded-for'),
      readBody,
    });

    if (!result) return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
    const noBody = result.body == null || request.method === 'HEAD' || result.status === 204;
    return new Response(noBody ? null : result.body, { status: result.status, headers: result.headers });
  }

  handler.app = getApp; // for tests and scripts
  return handler;
}
