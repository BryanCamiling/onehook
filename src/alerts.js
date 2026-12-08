// Tells the people who run OneHook when a row stops answering, is paused, or comes back.
// An alert is one JSON POST to an address they choose. The body has a `text` field, which is all a
// Slack incoming webhook needs, plus the same facts as separate fields for n8n, Make, Zapier or a script.

import { sendRequest, validateDestinationUrl } from './net.js';

const SETTINGS_KEY = 'alerts';
const clampCount = (value, fallback, max = 1000) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, max) : fallback;
};

export function createAlerts({ db, config, log = () => {} }) {
  let cached = null;
  let cachedAt = 0;

  const defaults = () => ({
    url: config.alertWebhookUrl || '',
    alertAfter: config.alertAfterFailures ?? 3,
    pauseAfter: config.pauseAfterFailures ?? 10,
  });

  // What is in force right now: the saved settings, or the environment's starting values.
  async function settings() {
    if (cached && Date.now() - cachedAt < 15_000) return cached;
    let saved = {};
    try {
      saved = JSON.parse((await db.getSetting(SETTINGS_KEY)) || '{}') || {};
    } catch { saved = {}; }
    const base = defaults();
    cached = {
      url: typeof saved.url === 'string' ? saved.url : base.url,
      alertAfter: clampCount(saved.alertAfter, base.alertAfter),
      pauseAfter: clampCount(saved.pauseAfter, base.pauseAfter),
    };
    cachedAt = Date.now();
    return cached;
  }

  // Throws a DestinationError if the address is not one alerts may be sent to.
  async function save(next) {
    const current = await settings();
    const url = next.url === undefined ? current.url : String(next.url || '').trim();
    const stored = {
      url: url ? validateDestinationUrl(url, { allowPrivate: config.allowPrivateDestinations }) : '',
      alertAfter: clampCount(next.alertAfter, current.alertAfter),
      pauseAfter: clampCount(next.pauseAfter, current.pauseAfter),
    };
    await db.setSetting(SETTINGS_KEY, JSON.stringify(stored));
    cached = null;
    return settings();
  }

  async function send(kind, text, details = {}) {
    const { url } = await settings();
    if (!url) return { sent: false, reason: 'No alert address is set' };
    const body = Buffer.from(JSON.stringify({
      text,
      source: 'onehook',
      kind,
      ...details,
      dashboard: config.publicBaseUrl || null,
      at: new Date().toISOString(),
    }));
    try {
      const res = await sendRequest({
        url,
        method: 'POST',
        headers: { 'content-type': 'application/json', 'user-agent': 'OneHook-Alerts/0.5' },
        body,
        timeoutMs: Math.min(config.deliveryTimeoutMs, 10_000),
        allowPrivate: config.allowPrivateDestinations,
      });
      const ok = res.status >= 200 && res.status < 300;
      if (!ok) log(`alert (${kind}) was not accepted: the alert address answered ${res.status}`);
      return ok ? { sent: true, status: res.status } : { sent: false, status: res.status, reason: `The alert address answered ${res.status}` };
    } catch (err) {
      log(`alert (${kind}) could not be sent: ${err.message}`);
      return { sent: false, reason: err.message };
    }
  }

  // The names an alert needs, read at the moment it is sent.
  async function about(row) {
    const hub = await db.getHub(row.hub_id);
    return {
      rowName: row.label || row.url,
      linkName: hub ? hub.name : 'a link',
      details: { link: hub ? { id: hub.id, name: hub.name } : null, row: { id: row.id, label: row.label, url: row.url }, failures: row.fail_streak },
    };
  }
  const tries = (n) => `${n} failed ${n === 1 ? 'attempt' : 'attempts'} in a row`;

  return {
    settings,
    save,
    async rowFailing(row, lastError) {
      const { rowName, linkName, details } = await about(row);
      return send('row_failing', `OneHook: "${rowName}" on the link "${linkName}" is not answering. ${tries(row.fail_streak)}. Last error: ${lastError}. Its calls are still being retried.`, { ...details, last_error: lastError });
    },
    async rowPaused(row, lastError) {
      const { rowName, linkName, details } = await about(row);
      return send('row_paused', `OneHook: "${rowName}" on the link "${linkName}" was paused after ${tries(row.fail_streak)}. Last error: ${lastError}. New calls for it are being held. Open the dashboard to resume it and send what it missed.`, { ...details, last_error: lastError });
    },
    async rowRecovered(row) {
      const { rowName, linkName, details } = await about(row);
      return send('row_recovered', `OneHook: "${rowName}" on the link "${linkName}" is answering again.`, { ...details, failures: 0 });
    },
    test: () => send('test', 'OneHook: this is a test alert. If you can read it, alerts are set up correctly.'),
  };
}
