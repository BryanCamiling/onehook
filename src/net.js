// Outbound HTTP with a guard against private-network destinations (SSRF).
// The address check runs inside the DNS lookup used for the actual connection,
// so a hostname cannot pass validation and then resolve somewhere else.

import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(prefix, bits, 'ipv4');
for (const [prefix, bits] of [
  ['::', 127], // :: and ::1
  ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
]) blocked.addSubnet(prefix, bits, 'ipv6');

export function isPrivateAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, '').split('%')[0];
  const family = net.isIP(ip);
  if (family === 4) return blocked.check(ip, 'ipv4');
  if (family === 6) {
    const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    if (/^::ffff:/i.test(ip)) return true; // hex-form IPv4-mapped: refuse rather than decode
    return blocked.check(ip, 'ipv6');
  }
  return true; // not an IP at all
}

export class DestinationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DestinationError';
  }
}

// Checks a destination URL when it is saved. Returns the normalised URL string.
export function validateDestinationUrl(raw, { allowPrivate = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) throw new DestinationError('Enter a webhook URL.');
  if (text.length > 2048) throw new DestinationError('That URL is too long (2,048 characters max).');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new DestinationError('That is not a valid URL. It should start with https://');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new DestinationError('The URL must start with https:// or http://');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivate) {
    const lower = host.toLowerCase();
    if (lower === 'localhost' || lower.endsWith('.localhost') || lower.endsWith('.local') || lower.endsWith('.internal')) {
      throw new DestinationError('That URL points to a private network address, which is blocked.');
    }
    if (net.isIP(host) && isPrivateAddress(host)) {
      throw new DestinationError('That URL points to a private network address, which is blocked.');
    }
  }
  url.hash = '';
  return url.toString();
}

function guardedLookup(allowPrivate) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') {
      callback = options;
      options = {};
    }
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err);
      if (!allowPrivate) {
        const bad = addresses.find((a) => isPrivateAddress(a.address));
        if (bad) {
          const e = new Error(`${hostname} resolves to a private network address (${bad.address}), which is blocked`);
          e.code = 'EPRIVATE';
          return callback(e);
        }
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

// Sends one request. Never follows redirects. Resolves with { status, snippet, location, durationMs }.
export function sendRequest({ url, method = 'POST', headers = {}, body = null, timeoutMs = 15000, allowPrivate = false, maxSnippetBytes = 2048 }) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error('Invalid destination URL'));
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    // IP literals skip the DNS lookup, so check them here.
    if (!allowPrivate && net.isIP(host) && isPrivateAddress(host)) {
      const e = new Error(`${host} is a private network address, which is blocked`);
      e.code = 'EPRIVATE';
      return reject(e);
    }

    const outHeaders = { ...headers };
    const hasBody = body && body.length > 0 && method !== 'GET' && method !== 'HEAD';
    if (hasBody) outHeaders['content-length'] = String(body.length);
    else if (method !== 'GET' && method !== 'HEAD') outHeaders['content-length'] = '0';

    const options = {
      method,
      headers: outHeaders,
      agent: false,
      lookup: guardedLookup(allowPrivate),
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (target.username) {
      options.auth = `${decodeURIComponent(target.username)}:${decodeURIComponent(target.password)}`;
    }

    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, options, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        if (size < maxSnippetBytes) {
          chunks.push(chunk.subarray(0, maxSnippetBytes - size));
          size += chunk.length;
        }
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          snippet: Buffer.concat(chunks).toString('utf8').replace(/\u0000/g, ''),
          location: res.headers.location || null,
          durationMs: Date.now() - started,
        });
      });
      res.on('error', reject);
    });
    req.on('error', (err) => {
      if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR') {
        return reject(new Error(`No response within ${Math.round(timeoutMs / 1000)}s`));
      }
      reject(err);
    });
    if (hasBody) req.write(body);
    req.end();
  });
}
