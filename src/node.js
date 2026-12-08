// Runs the app as an ordinary long-lived Node HTTP server, and serves the dashboard files.

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { HttpError } from './app.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
  '/fonts/jost.woff2': ['fonts/jost.woff2', 'font/woff2'],
  '/fonts/inter.woff2': ['fonts/inter.woff2', 'font/woff2'],
  '/fonts/plex-mono.woff2': ['fonts/plex-mono.woff2', 'font/woff2'],
  '/brand/nextgen-wordmark.svg': ['brand/nextgen-wordmark.svg', 'image/svg+xml'],
  '/demo': ['demo/index.html', 'text/html; charset=utf-8'],
  '/demo/': ['demo/index.html', 'text/html; charset=utf-8'],
  '/demo/demo.css': ['demo/demo.css', 'text/css; charset=utf-8'],
  '/demo/demo.js': ['demo/demo.js', 'application/javascript; charset=utf-8'],
  '/brand/nextgen-monogram.svg': ['brand/nextgen-monogram.svg', 'image/svg+xml'],
};
// Keep in step with the "headers" block in vercel.json.
export const STATIC_HEADERS = {
  'content-security-policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
};

function bodyReader(req) {
  return (limit) => new Promise((resolve, reject) => {
    const tooBig = () => new HttpError(413, `Body is larger than the ${limit} byte limit`);
    const declared = Number.parseInt(req.headers['content-length'] ?? '', 10);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      return reject(tooBig());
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
        return reject(tooBig());
      }
      chunks.push(chunk);
    });
    req.on('end', () => !done && resolve(Buffer.concat(chunks)));
    req.on('error', (err) => !done && reject(err));
  });
}

export function createNodeServer(app) {
  const { config } = app;
  const forwarded = (req, name) => (config.trustProxy ? String(req.headers[name] || '').split(',')[0].trim() : '');

  async function serveStatic(req, res, path) {
    const entry = STATIC_FILES[path];
    if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    const content = await readFile(join(PUBLIC_DIR, entry[0]));
    const cache = path.startsWith('/fonts/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, { 'content-type': entry[1], 'content-length': content.length, 'cache-control': cache, ...STATIC_HEADERS });
    res.end(req.method === 'HEAD' ? undefined : content);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url.replace(/^\/+/, '/'), 'http://localhost');
      const https = (forwarded(req, 'x-forwarded-proto') || (req.socket.encrypted ? 'https' : 'http')) === 'https';
      const result = await app.handle({
        method: req.method,
        path: url.pathname,
        search: url.search,
        headers: req.headers,
        host: forwarded(req, 'x-forwarded-host') || req.headers.host || `localhost:${config.port}`,
        https,
        ip: forwarded(req, 'x-forwarded-for') || req.socket.remoteAddress || '',
        readBody: bodyReader(req),
      });
      if (!result) return await serveStatic(req, res, url.pathname);
      const body = result.body == null ? null : Buffer.from(result.body);
      res.writeHead(result.status, { ...result.headers, ...(body ? { 'content-length': body.length } : {}) });
      res.end(body ?? undefined);
    } catch (err) {
      console.error('[onehook] unexpected error:', err);
      if (res.headersSent) return res.destroy();
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Something went wrong on the server' }));
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  return {
    server,
    listen(port = config.port, host = config.host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, async () => {
          try {
            await app.relay.start();
            resolve(server.address());
          } catch (err) {
            reject(err);
          }
        });
      });
    },
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      await app.close();
    },
  };
}
