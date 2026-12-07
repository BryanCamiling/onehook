import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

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
`;

export const newToken = () => randomBytes(24).toString('base64url');

export function openDatabase(config) {
  let file = ':memory:';
  if (config.dataDir !== ':memory:') {
    mkdirSync(config.dataDir, { recursive: true });
    file = join(config.dataDir, 'onehook.db');
  }
  const sql = new DatabaseSync(file);
  sql.exec(SCHEMA);

  const q = (text) => sql.prepare(text);
  const now = () => Date.now();

  const stmts = {
    getSetting: q('SELECT value FROM settings WHERE key = ?'),
    setSetting: q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),

    listHubs: q(`SELECT h.*,
        (SELECT COUNT(*) FROM destinations d WHERE d.hub_id = h.id) AS destination_count,
        (SELECT MAX(received_at) FROM events e WHERE e.hub_id = h.id) AS last_event_at
      FROM hubs h ORDER BY h.created_at ASC`),
    getHub: q('SELECT * FROM hubs WHERE id = ?'),
    getHubByToken: q('SELECT * FROM hubs WHERE token = ?'),
    insertHub: q('INSERT INTO hubs (id, name, token, enabled, created_at) VALUES (?, ?, ?, 1, ?)'),
    updateHub: q('UPDATE hubs SET name = ?, enabled = ? WHERE id = ?'),
    rotateHub: q('UPDATE hubs SET token = ? WHERE id = ?'),
    deleteHub: q('DELETE FROM hubs WHERE id = ?'),

    listDestinations: q('SELECT * FROM destinations WHERE hub_id = ? ORDER BY position ASC, created_at ASC'),
    getDestination: q('SELECT * FROM destinations WHERE id = ?'),
    countDestinations: q('SELECT COUNT(*) AS n, COALESCE(MAX(position), 0) AS max_pos FROM destinations WHERE hub_id = ?'),
    insertDestination: q('INSERT INTO destinations (id, hub_id, label, url, enabled, position, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)'),
    updateDestination: q('UPDATE destinations SET label = ?, url = ?, enabled = ? WHERE id = ?'),
    deleteDestination: q('DELETE FROM destinations WHERE id = ?'),

    insertEvent: q(`INSERT INTO events (id, hub_id, method, query, headers, body, body_size, content_type, source_ip, is_test, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    getEvent: q('SELECT * FROM events WHERE id = ?'),
    listEvents: q(`SELECT id, hub_id, method, query, body_size, content_type, source_ip, is_test, received_at
      FROM events WHERE hub_id = ? ORDER BY received_at DESC LIMIT ?`),
    pruneEvents: q('DELETE FROM events WHERE received_at < ?'),

    insertDelivery: q(`INSERT INTO deliveries (id, event_id, destination_id, destination_label, destination_url, status, attempts, next_attempt_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`),
    getDelivery: q('SELECT * FROM deliveries WHERE id = ?'),
    listDeliveriesForEvent: q('SELECT * FROM deliveries WHERE event_id = ? ORDER BY created_at ASC, rowid ASC'),
    dueDeliveries: q(`SELECT * FROM deliveries WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`),
    claimDelivery: q(`UPDATE deliveries SET status = 'sending', updated_at = ? WHERE id = ? AND status = 'pending'`),
    finishDelivery: q(`UPDATE deliveries SET status = ?, attempts = ?, status_code = ?, error = ?, response_snippet = ?, duration_ms = ?,
      next_attempt_at = ?, destination_label = ?, destination_url = ?, updated_at = ? WHERE id = ?`),
    requeueDelivery: q(`UPDATE deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ? WHERE id = ? AND status != 'sending'`),
    recoverSending: q(`UPDATE deliveries SET status = 'pending', next_attempt_at = ? WHERE status = 'sending'`),
    pendingCount: q(`SELECT COUNT(*) AS n FROM deliveries WHERE status IN ('pending', 'sending')`),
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

  return {
    close: () => sql.close(),
    transaction,

    getSetting: (key) => stmts.getSetting.get(key)?.value ?? null,
    setSetting: (key, value) => void stmts.setSetting.run(key, String(value)),

    listHubs: () => stmts.listHubs.all(),
    getHub: (id) => stmts.getHub.get(id) ?? null,
    getHubByToken: (token) => stmts.getHubByToken.get(token) ?? null,
    createHub(name) {
      const id = randomUUID();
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

    listDestinations: (hubId) => stmts.listDestinations.all(hubId),
    getDestination: (id) => stmts.getDestination.get(id) ?? null,
    countDestinations: (hubId) => stmts.countDestinations.get(hubId).n,
    createDestination(hubId, { label, url }) {
      const id = randomUUID();
      const { max_pos } = stmts.countDestinations.get(hubId);
      stmts.insertDestination.run(id, hubId, label, url, max_pos + 1, now());
      return stmts.getDestination.get(id);
    },
    updateDestination(id, { label, url, enabled }) {
      stmts.updateDestination.run(label, url, enabled ? 1 : 0, id);
      return stmts.getDestination.get(id);
    },
    deleteDestination: (id) => void stmts.deleteDestination.run(id),

    // Stores the incoming call and one pending delivery per destination, atomically.
    recordEvent({ hubId, method, query, headers, body, contentType, sourceIp, isTest, destinations }) {
      const eventId = randomUUID();
      const t = now();
      transaction(() => {
        stmts.insertEvent.run(
          eventId, hubId, method, query, JSON.stringify(headers),
          body && body.length ? body : null, body ? body.length : 0,
          contentType, sourceIp, isTest ? 1 : 0, t,
        );
        for (const d of destinations) {
          stmts.insertDelivery.run(randomUUID(), eventId, d.id, d.label, d.url, t, t, t);
        }
      });
      return eventId;
    },
    getEvent: (id) => stmts.getEvent.get(id) ?? null,
    listEvents: (hubId, limit) => stmts.listEvents.all(hubId, limit),
    pruneEventsBefore: (ts) => stmts.pruneEvents.run(ts).changes,

    getDelivery: (id) => stmts.getDelivery.get(id) ?? null,
    listDeliveriesForEvent: (eventId) => stmts.listDeliveriesForEvent.all(eventId),
    dueDeliveries: (limit) => stmts.dueDeliveries.all(now(), limit),
    claimDelivery: (id) => stmts.claimDelivery.run(now(), id).changes === 1,
    finishDelivery(id, r) {
      stmts.finishDelivery.run(
        r.status, r.attempts, r.statusCode ?? null, r.error ?? null, r.responseSnippet ?? null,
        r.durationMs ?? null, r.nextAttemptAt ?? null, r.label, r.url, now(), id,
      );
    },
    requeueDelivery: (id) => stmts.requeueDelivery.run(now(), now(), id).changes === 1,
    recoverInterrupted: () => stmts.recoverSending.run(now()).changes,
    pendingCount: () => stmts.pendingCount.get().n,
  };
}
