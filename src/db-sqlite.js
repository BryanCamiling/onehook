import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { newId, newToken } from './ids.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hubs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS destinations (
  id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_destinations_hub ON destinations(hub_id, position);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  hub_id TEXT NOT NULL REFERENCES hubs(id) ON DELETE CASCADE,
  method TEXT NOT NULL,
  query TEXT NOT NULL DEFAULT '',
  headers TEXT NOT NULL DEFAULT '{}',
  body BLOB,
  body_size INTEGER NOT NULL DEFAULT 0,
  content_type TEXT NOT NULL DEFAULT '',
  source_ip TEXT NOT NULL DEFAULT '',
  is_test INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_hub ON events(hub_id, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  destination_id TEXT,
  destination_label TEXT NOT NULL DEFAULT '',
  destination_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  status_code INTEGER,
  error TEXT,
  response_snippet TEXT,
  duration_ms INTEGER,
  next_attempt_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_event ON deliveries(event_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_due ON deliveries(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_destination ON deliveries(destination_id, updated_at);

CREATE TABLE IF NOT EXISTS login_attempts (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);
`;

// Columns added after the first release. Each is added once, to databases that do not have it yet.
const ADDED_COLUMNS = [
  // Sender check: none, a secret header, or an HMAC signature of the body.
  ['hubs', 'guard_mode', "TEXT NOT NULL DEFAULT 'none'"],
  ['hubs', 'guard_header', "TEXT NOT NULL DEFAULT ''"],
  ['hubs', 'guard_secret', "TEXT NOT NULL DEFAULT ''"],
  ['hubs', 'rejected_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['hubs', 'last_rejected_at', 'INTEGER'],
  // Row health: how many attempts in a row have failed, and whether the row was paused because of it.
  ['destinations', 'fail_streak', 'INTEGER NOT NULL DEFAULT 0'],
  ['destinations', 'failing_since', 'INTEGER'],
  ['destinations', 'alerted', 'INTEGER NOT NULL DEFAULT 0'],
  ['destinations', 'paused_reason', 'TEXT'],
  ['destinations', 'paused_at', 'INTEGER'],
  // What kind of call it was, when the body says so (Housecall Pro's "event", for example).
  ['events', 'label', 'TEXT'],
  // Which kinds of call a row is sent: all, only the listed ones, or all except the listed ones.
  ['destinations', 'filter_mode', "TEXT NOT NULL DEFAULT 'all'"],
  ['destinations', 'filter_events', "TEXT NOT NULL DEFAULT ''"],
];

export function openSqlite(config) {
  let file = ':memory:';
  if (config.dataDir !== ':memory:') {
    mkdirSync(config.dataDir, { recursive: true });
    file = join(config.dataDir, 'onehook.db');
  }
  const sql = new DatabaseSync(file);
  sql.exec(SCHEMA);
  for (const [table, column, type] of ADDED_COLUMNS) {
    const has = sql.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
    if (!has) sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  const q = (text) => sql.prepare(text);
  const now = () => Date.now();

  const stmts = {
    getSetting: q('SELECT value FROM settings WHERE key = ?'),
    setSetting: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
    setSettingIfAbsent: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING'),

    listHubs: q(`SELECT h.*,
        (SELECT COUNT(*) FROM destinations d WHERE d.hub_id = h.id) AS destination_count,
        (SELECT MAX(received_at) FROM events e WHERE e.hub_id = h.id) AS last_event_at
      FROM hubs h ORDER BY h.created_at ASC`),
    getHub: q('SELECT * FROM hubs WHERE id = ?'),
    getHubByToken: q('SELECT * FROM hubs WHERE token = ?'),
    insertHub: q('INSERT INTO hubs (id, name, token, enabled, created_at) VALUES (?, ?, ?, 1, ?)'),
    updateHub: q('UPDATE hubs SET name = ?, enabled = ? WHERE id = ?'),
    rotateHub: q('UPDATE hubs SET token = ? WHERE id = ?'),
    updateHubGuard: q('UPDATE hubs SET guard_mode = ?, guard_header = ?, guard_secret = ? WHERE id = ?'),
    noteRejected: q('UPDATE hubs SET rejected_count = rejected_count + 1, last_rejected_at = ? WHERE id = ?'),
    deleteHub: q('DELETE FROM hubs WHERE id = ?'),

    listDestinations: q('SELECT * FROM destinations WHERE hub_id = ? ORDER BY position ASC, created_at ASC'),
    getDestination: q('SELECT * FROM destinations WHERE id = ?'),
    countDestinations: q('SELECT COUNT(*) AS n FROM destinations WHERE hub_id = ?'),
    insertDestination: q(`INSERT INTO destinations (id, hub_id, label, url, enabled, position, created_at)
      VALUES (?, ?, ?, ?, 1, (SELECT COALESCE(MAX(position), 0) + 1 FROM destinations WHERE hub_id = ?), ?)`),
    updateDestination: q('UPDATE destinations SET label = ?, url = ?, enabled = ? WHERE id = ?'),
    clearHealth: q('UPDATE destinations SET fail_streak = 0, failing_since = NULL, alerted = 0, paused_reason = NULL, paused_at = NULL WHERE id = ?'),
    noteFailure: q('UPDATE destinations SET fail_streak = fail_streak + 1, failing_since = COALESCE(failing_since, ?) WHERE id = ? AND enabled = 1'),
    noteSuccess: q('UPDATE destinations SET fail_streak = 0, failing_since = NULL WHERE id = ?'),
    clearAlerted: q('UPDATE destinations SET alerted = 0 WHERE id = ? AND alerted = 1'),
    updateDestinationFilter: q('UPDATE destinations SET filter_mode = ?, filter_events = ? WHERE id = ?'),
    markAlerted: q('UPDATE destinations SET alerted = 1 WHERE id = ? AND alerted = 0'),
    pauseDestination: q('UPDATE destinations SET enabled = 0, paused_reason = ?, paused_at = ? WHERE id = ? AND enabled = 1'),
    deleteDestination: q('DELETE FROM destinations WHERE id = ?'),

    insertEvent: q(`INSERT INTO events (id, hub_id, method, query, headers, body, body_size, content_type, source_ip, is_test, received_at, label)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getEvent: q('SELECT * FROM events WHERE id = ?'),
    listEvents: q(`SELECT id, hub_id, method, query, body_size, content_type, source_ip, is_test, received_at, label
      FROM events WHERE hub_id = ? ORDER BY received_at DESC LIMIT ?`),
    pruneEvents: q('DELETE FROM events WHERE received_at < ?'),
    pruneLogins: q('DELETE FROM login_attempts WHERE reset_at < ?'),

    insertDelivery: q(`INSERT INTO deliveries (id, event_id, destination_id, destination_label, destination_url, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`),
    getDelivery: q('SELECT * FROM deliveries WHERE id = ?'),
    listDeliveriesForEvent: q('SELECT * FROM deliveries WHERE event_id = ? ORDER BY created_at ASC, rowid ASC'),
    dueDeliveries: q(`SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`),
    claimDelivery: q(`UPDATE deliveries SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'pending'`),
    finishDelivery: q(`UPDATE deliveries SET status = ?, attempts = ?, status_code = ?, error = ?, response_snippet = ?, duration_ms = ?,
      next_attempt_at = ?, destination_label = ?, destination_url = ?, updated_at = ? WHERE id = ?`),
    requeueDelivery: q(`UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status != 'sending'`),
    requeueForDestination: q(`UPDATE deliveries SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ?
      WHERE destination_id = ? AND status IN ('failed', 'held') AND updated_at >= ?
        AND event_id IN (SELECT id FROM events WHERE is_test = 0)
        AND NOT EXISTS (SELECT 1 FROM deliveries n WHERE n.event_id = deliveries.event_id AND n.destination_id = deliveries.destination_id AND n.created_at > deliveries.created_at)`),
    resendableCounts: q(`SELECT d.destination_id, COUNT(*) AS n FROM deliveries d
      WHERE d.destination_id IN (SELECT id FROM destinations WHERE hub_id = ?) AND d.status IN ('failed', 'held') AND d.updated_at >= ?
        AND d.event_id IN (SELECT id FROM events WHERE is_test = 0)
        AND NOT EXISTS (SELECT 1 FROM deliveries n WHERE n.event_id = d.event_id AND n.destination_id = d.destination_id AND n.created_at > d.created_at)
      GROUP BY d.destination_id`),
    recoverStale: q(`UPDATE deliveries SET status = 'pending', next_attempt_at = ? WHERE status = 'sending' AND updated_at <= ?`),

    lastPerDestination: q(`SELECT d.destination_id, d.status, d.status_code, d.error, d.attempts, d.updated_at, d.response_snippet
      FROM deliveries d
      WHERE d.destination_id IN (SELECT id FROM destinations WHERE hub_id = ?)
        AND d.updated_at = (SELECT MAX(x.updated_at) FROM deliveries x WHERE x.destination_id = d.destination_id)`),
    statusCounts: q(`SELECT d.status, COUNT(*) AS n FROM deliveries d JOIN events e ON e.id = d.event_id
      WHERE e.hub_id = ? AND e.received_at >= ? GROUP BY d.status`),
    eventCounts: q(`SELECT COUNT(*) AS total, COALESCE(SUM(is_test), 0) AS tests,
      COALESCE(SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END), 0) AS recent FROM events WHERE hub_id = ?`),

    loginAttempt: q(`INSERT INTO login_attempts AS la (ip, count, reset_at) VALUES (?, 1, ?)
      ON CONFLICT(ip) DO UPDATE SET
        count = CASE WHEN la.reset_at < ? THEN 1 ELSE la.count + 1 END,
        reset_at = CASE WHEN la.reset_at < ? THEN excluded.reset_at ELSE la.reset_at END
      RETURNING count`),
    clearLogin: q('DELETE FROM login_attempts WHERE ip = ?'),
  };

  const transaction = (fn) => {
    sql.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      sql.exec('COMMIT');
      return out;
    } catch (err) {
      sql.exec('ROLLBACK');
      throw err;
    }
  };

  const sync = {
    close: () => sql.close(),

    getSetting: (key) => stmts.getSetting.get(key)?.value ?? null,
    setSetting: (key, value) => void stmts.setSetting.run(key, String(value)),
    // Stores the value only if the key is new, and returns whatever is stored.
    setSettingIfAbsent(key, value) {
      stmts.setSettingIfAbsent.run(key, String(value));
      return stmts.getSetting.get(key).value;
    },

    listHubs: () => stmts.listHubs.all(),
    getHub: (id) => stmts.getHub.get(id) ?? null,
    getHubByToken: (token) => stmts.getHubByToken.get(token) ?? null,
    createHub(name) {
      const id = newId();
      stmts.insertHub.run(id, name, newToken(), now());
      return stmts.getHub.get(id);
    },
    updateHub(id, { name, enabled }) {
      stmts.updateHub.run(name, enabled ? 1 : 0, id);
      return stmts.getHub.get(id);
    },
    rotateHubToken(id) {
      stmts.rotateHub.run(newToken(), id);
      return stmts.getHub.get(id);
    },
    deleteHub: (id) => void stmts.deleteHub.run(id),
    updateHubGuard(id, { mode, header, secret }) {
      stmts.updateHubGuard.run(mode, header, secret, id);
      return stmts.getHub.get(id);
    },
    noteRejected: (id) => void stmts.noteRejected.run(now(), id),

    listDestinations: (hubId) => stmts.listDestinations.all(hubId),
    getDestination: (id) => stmts.getDestination.get(id) ?? null,
    countDestinations: (hubId) => stmts.countDestinations.get(hubId).n,
    createDestination(hubId, { label, url }) {
      const id = newId();
      stmts.insertDestination.run(id, hubId, label, url, hubId, now());
      return stmts.getDestination.get(id);
    },
    // `fresh` forgets the row's failure count and any automatic pause: it is being switched by hand.
    updateDestination(id, { label, url, enabled, fresh = false }) {
      stmts.updateDestination.run(label, url, enabled ? 1 : 0, id);
      if (fresh) stmts.clearHealth.run(id);
      return stmts.getDestination.get(id);
    },
    updateDestinationFilter(id, mode, events) {
      stmts.updateDestinationFilter.run(mode, events, id);
      return stmts.getDestination.get(id);
    },
    // One more failed attempt in a row. Returns the row as it now stands, or nothing if the row is off
    // (an attempt that was already on its way when the row was paused does not add to the count).
    noteFailure(id) {
      if (stmts.noteFailure.run(now(), id).changes === 0) return null;
      return stmts.getDestination.get(id) ?? null;
    },
    // Clears the failure count. True for exactly one caller if an alert was out for this row, so "answering again" is said once.
    noteSuccess(id) {
      const wasAlerted = stmts.clearAlerted.run(id).changes === 1;
      stmts.noteSuccess.run(id);
      return wasAlerted;
    },
    // True for exactly one caller, so an alert about a failing row is sent once.
    markAlerted: (id) => stmts.markAlerted.run(id).changes === 1,
    // Switches a row off because it keeps failing. True for exactly one caller.
    pauseDestination: (id, reason) => stmts.pauseDestination.run(reason, now(), id).changes === 1,
    deleteDestination: (id) => void stmts.deleteDestination.run(id),

    // Stores the incoming call and one pending delivery per destination, atomically.
    recordEvent({ hubId, method, query, headers, body, contentType, sourceIp, isTest, label, destinations }) {
      const eventId = newId();
      const t = now();
      transaction(() => {
        stmts.insertEvent.run(
          eventId, hubId, method, query, JSON.stringify(headers),
          body && body.length ? body : null, body ? body.length : 0,
          contentType, sourceIp, isTest ? 1 : 0, t, label || null,
        );
        for (const d of destinations) {
          stmts.insertDelivery.run(newId(), eventId, d.id, d.label, d.url, t, t, t);
        }
      });
      return eventId;
    },
    // Queues a stored call again for the given rows, as new deliveries beside the old ones.
    addDeliveries(eventId, destinations) {
      const t = now();
      transaction(() => {
        for (const d of destinations) stmts.insertDelivery.run(newId(), eventId, d.id, d.label, d.url, t, t, t);
      });
      return destinations.length;
    },
    getEvent: (id) => stmts.getEvent.get(id) ?? null,
    listEvents: (hubId, limit) => stmts.listEvents.all(hubId, limit),
    pruneEventsBefore: (ts) => stmts.pruneEvents.run(ts).changes,
    pruneLoginAttempts: () => void stmts.pruneLogins.run(now()),

    getDelivery: (id) => stmts.getDelivery.get(id) ?? null,
    listDeliveriesForEvent: (eventId) => stmts.listDeliveriesForEvent.all(eventId),
    listDeliveriesForEvents(eventIds) {
      if (eventIds.length === 0) return [];
      const marks = eventIds.map(() => '?').join(', ');
      return sql.prepare(`SELECT * FROM deliveries WHERE event_id IN (${marks}) ORDER BY created_at ASC, rowid ASC`).all(...eventIds);
    },
    // Takes up to `limit` due deliveries and marks them as being sent, in one step.
    claimDue(limit) {
      return transaction(() => {
        const t = now();
        const claimed = [];
        for (const row of stmts.dueDeliveries.all(t, limit)) {
          if (stmts.claimDelivery.run(t, row.id).changes === 1) claimed.push({ ...row, status: 'sending' });
        }
        return claimed;
      });
    },
    hasDue: () => stmts.dueDeliveries.all(now(), 1).length > 0,
    finishDelivery(id, r) {
      stmts.finishDelivery.run(
        r.status, r.attempts, r.statusCode ?? null, r.error ?? null, r.responseSnippet ?? null,
        r.durationMs ?? null, r.nextAttemptAt ?? null, r.label, r.url, now(), id,
      );
    },
    requeueDelivery: (id) => stmts.requeueDelivery.run(now(), now(), id).changes === 1,
    // Puts every failed or held delivery of a real call for one row, since `since`, back in the queue.
    // Test calls are left alone, and so is a delivery that the same call has already been sent again after.
    requeueForDestination: (destinationId, since) => stmts.requeueForDestination.run(now(), now(), destinationId, since).changes,
    // How many deliveries each row of a link could be sent again.
    resendableCounts: (hubId, since) => stmts.resendableCounts.all(hubId, since),
    // Puts back deliveries left as "sending" by a process that died mid-flight.
    recoverStale: (cutoff) => stmts.recoverStale.run(now(), cutoff).changes,

    // The most recent delivery result for each row of a link.
    lastPerDestination: (hubId) => stmts.lastPerDestination.all(hubId),
    // Numbers for the dashboard: calls and delivery results since `since`, plus all-time call counts.
    hubStats(hubId, since) {
      const counts = stmts.eventCounts.get(since, hubId);
      const byStatus = Object.fromEntries(stmts.statusCounts.all(hubId, since).map((r) => [r.status, r.n]));
      return { calls: counts.recent, total: counts.total, tests: counts.tests, byStatus };
    },

    // Counts a sign-in attempt and returns how many this address has made in the window.
    loginAttempt(ip, windowMs) {
      const t = now();
      return stmts.loginAttempt.get(ip, t + windowMs, t, t).count;
    },
    clearLoginAttempts: (ip) => void stmts.clearLogin.run(ip),
  };

  // Same shape as the Postgres backend: every call returns a promise.
  const api = Object.fromEntries(Object.entries(sync).map(([name, fn]) => [name, async (...args) => fn(...args)]));
  api.kind = 'sqlite';
  return api;
}
