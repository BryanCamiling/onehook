// Postgres backend, written for Supabase's transaction pooler (port 6543). It works with any Postgres 13+.
//
// One rule matters more than any other here: every query goes out as a single step that ends in a Sync.
// A transaction pooler hands the same database connection to different clients between queries. A driver
// that asks "what types does this query take?" first and sends the values in a second step can leave a
// connection half-finished if the function is frozen or stopped in between, and the next client to be
// given that connection waits for an answer that never comes. node-postgres (`pg`) sends the query text
// and its values together, so that cannot happen. For the same reason nothing here opens a multi-step
// transaction: a call and its deliveries are written by one statement.

import pg from 'pg';
import { newId, newToken } from './ids.js';

// Everything lives in its own schema, away from `public`, so Supabase's auto-generated
// REST API never exposes it. Row level security is switched on as a second lock.
function schemaSql(s) {
  const tables = ['settings', 'hubs', 'destinations', 'events', 'deliveries', 'login_attempts'];
  return `
select pg_advisory_xact_lock(74110001);
create schema if not exists "${s}";

create table if not exists "${s}".settings (
  key text primary key,
  value text not null
);

create table if not exists "${s}".hubs (
  id text primary key,
  name text not null,
  token text not null unique,
  enabled smallint not null default 1,
  created_at bigint not null
);

create table if not exists "${s}".destinations (
  id text primary key,
  hub_id text not null references "${s}".hubs(id) on delete cascade,
  label text not null default '',
  url text not null,
  enabled smallint not null default 1,
  position integer not null default 0,
  created_at bigint not null
);
create index if not exists destinations_hub_idx on "${s}".destinations (hub_id, position);

create table if not exists "${s}".events (
  id text primary key,
  hub_id text not null references "${s}".hubs(id) on delete cascade,
  method text not null,
  query text not null default '',
  headers text not null default '{}',
  body bytea,
  body_size integer not null default 0,
  content_type text not null default '',
  source_ip text not null default '',
  is_test smallint not null default 0,
  received_at bigint not null
);
create index if not exists events_hub_idx on "${s}".events (hub_id, received_at desc);
create index if not exists events_received_idx on "${s}".events (received_at);

create table if not exists "${s}".deliveries (
  id text primary key,
  event_id text not null references "${s}".events(id) on delete cascade,
  destination_id text,
  destination_label text not null default '',
  destination_url text not null default '',
  status text not null default 'pending',
  attempts integer not null default 0,
  status_code integer,
  error text,
  response_snippet text,
  duration_ms integer,
  next_attempt_at bigint,
  created_at bigint not null,
  updated_at bigint not null
);
create index if not exists deliveries_event_idx on "${s}".deliveries (event_id);
create index if not exists deliveries_due_idx on "${s}".deliveries (next_attempt_at) where status = 'pending';
create index if not exists deliveries_sending_idx on "${s}".deliveries (updated_at) where status = 'sending';
create index if not exists deliveries_destination_idx on "${s}".deliveries (destination_id, updated_at);

create table if not exists "${s}".login_attempts (
  ip text primary key,
  count integer not null,
  reset_at bigint not null
);

${tables.map((t) => `alter table "${s}".${t} enable row level security;`).join('\n')}

do $$
declare r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on schema %I from %I', '${s}', r);
      execute format('revoke all on all tables in schema %I from %I', '${s}', r);
    end if;
  end loop;
end $$;
`;
}

// Columns added after the first release. Safe to run again: each statement does nothing if its work is already done.
function upgradeSql(s) {
  return `
select pg_advisory_xact_lock(74110002);
alter table "${s}".hubs add column if not exists guard_mode text not null default 'none';
alter table "${s}".hubs add column if not exists guard_header text not null default '';
alter table "${s}".hubs add column if not exists guard_secret text not null default '';
alter table "${s}".hubs add column if not exists rejected_count integer not null default 0;
alter table "${s}".hubs add column if not exists last_rejected_at bigint;
alter table "${s}".destinations add column if not exists fail_streak integer not null default 0;
alter table "${s}".destinations add column if not exists failing_since bigint;
alter table "${s}".destinations add column if not exists alerted smallint not null default 0;
alter table "${s}".destinations add column if not exists paused_reason text;
alter table "${s}".destinations add column if not exists paused_at bigint;
create index if not exists deliveries_destination_idx on "${s}".deliveries (destination_id, updated_at);
alter table "${s}".events add column if not exists label text;
alter table "${s}".destinations add column if not exists filter_mode text not null default 'all';
alter table "${s}".destinations add column if not exists filter_events text not null default '';
`;
}

// Turns DATABASE_URL into explicit settings, so that TLS is decided here and not by URL parameters.
export function connectionSettings(config) {
  const url = new URL(config.databaseUrl);
  const host = decodeURIComponent(url.hostname);
  const local = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === '';
  const mode = url.searchParams.get('sslmode');
  let secure = !local && mode !== 'disable';
  if (config.databaseSsl === 'false') secure = false;
  if (config.databaseSsl === 'true') secure = true;
  return {
    host: host.replace(/^\[|\]$/g, '') || 'localhost',
    port: Number(url.port) || 5432,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: decodeURIComponent(url.pathname.slice(1)) || 'postgres',
    // Encrypted, without checking the certificate chain: the same as `sslmode=require`.
    ssl: secure ? { rejectUnauthorized: false } : false,
  };
}

export async function openPostgres(config) {
  const schema = config.databaseSchema;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error('DATABASE_SCHEMA must be lowercase letters, digits and underscores');
  }

  const settings = {
    ...connectionSettings(config),
    max: config.serverless ? 3 : 10,
    idleTimeoutMillis: 20_000,
    connectionTimeoutMillis: 10_000,
    // A query that gets no answer fails after this long and its connection is thrown away,
    // so one bad connection can never hold a request until the host gives up on it.
    query_timeout: config.databaseQueryTimeoutMs || 15_000,
    keepAlive: true,
    allowExitOnIdle: true,
    types: {
      // int8 (timestamps in ms, counts) fits a JS number comfortably.
      getTypeParser: (oid, format) => (oid === 20 && format !== 'binary' ? Number : pg.types.getTypeParser(oid, format)),
    },
  };
  const openPool = () => {
    const made = new pg.Pool(settings);
    // A connection that drops while idle must not take the process down with it.
    made.on('error', (err) => console.error(`[onehook] database connection lost: ${err.message}`));
    return made;
  };
  let pool = openPool();
  let closing = null;
  let lastUse = Date.now();
  // Swaps in a new set of connections and lets the old set finish what it is doing and close.
  const retire = (old) => {
    if (pool === old) pool = openPool();
    old.end().catch(() => {});
  };

  // Runs one statement. If the connection itself let us down, it is asked once more on a new one:
  //  - the connection dropped or went silent. A serverless function that was frozen for a while can wake up
  //    holding dead connections, so after a quiet spell it starts with new ones instead of finding out the slow way;
  //  - Postgres answered "statement cancelled" at once, which is what a pooler connection says when an earlier
  //    client left it half-finished. That answer also clears it, so the second ask goes through.
  // Rows are written with ids chosen before the first try, so asking twice cannot store a row twice.
  async function run(text, values) {
    const quietFor = Date.now() - lastUse;
    lastUse = Date.now();
    if (config.serverless && quietFor > 25_000) retire(pool);
    const using = pool;
    const started = Date.now();
    try {
      return await using.query(text, values);
    } catch (err) {
      const fromPostgres = /^[0-9A-Z]{5}$/.test(String(err.code || ''));
      const leftover = err.code === '57014' && Date.now() - started < 3000;
      if (closing || (fromPostgres && !leftover)) throw err;
      if (!fromPostgres) retire(using);
      return await pool.query(text, values);
    } finally {
      lastUse = Date.now();
    }
  }
  const rows = async (text, values) => (await run(text, values)).rows;
  const first = async (text, values) => (await rows(text, values))[0] ?? null;
  const changed = async (text, values) => (await run(text, values)).rowCount;

  const T = Object.fromEntries(
    Object.entries({ settings: 'settings', hubs: 'hubs', destinations: 'destinations', events: 'events', deliveries: 'deliveries', logins: 'login_attempts' })
      .map(([key, table]) => [key, `"${schema}".${table}`]),
  );
  const now = () => Date.now();

  try {
    // Create the tables on first use, and add what later versions need. One cheap lookup on later starts.
    const { present, current } = await first(
      `select to_regclass($1::text) is not null as present,
              exists (select 1 from information_schema.columns where table_schema = $2 and table_name = 'destinations' and column_name = 'filter_events') as current`,
      [`"${schema}".login_attempts`, schema],
    );
    if (!present) await run(schemaSql(schema));
    if (!present || !current) await run(upgradeSql(schema));
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }

  const api = {
    kind: 'postgres',
    close: () => (closing ??= pool.end()),

    async getSetting(key) {
      return (await first(`select value from ${T.settings} where key = $1`, [key]))?.value ?? null;
    },
    async setSetting(key, value) {
      await run(`insert into ${T.settings} (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value`, [key, String(value)]);
    },
    // One statement: store the value unless one is already there, and return whichever is stored.
    async setSettingIfAbsent(key, value) {
      const row = await first(`
        with added as (insert into ${T.settings} (key, value) values ($1, $2) on conflict (key) do nothing returning value)
        select value from added union all select value from ${T.settings} where key = $1 limit 1`, [key, String(value)]);
      // Another instance may have stored it in the same instant; in that case it is there by now.
      return row ? row.value : (await first(`select value from ${T.settings} where key = $1`, [key])).value;
    },

    listHubs: () => rows(`
      select h.*,
        (select count(*) from ${T.destinations} d where d.hub_id = h.id) as destination_count,
        (select max(received_at) from ${T.events} e where e.hub_id = h.id) as last_event_at
      from ${T.hubs} h order by h.created_at asc`),
    getHub: (id) => first(`select * from ${T.hubs} where id = $1`, [id]),
    getHubByToken: (token) => first(`select * from ${T.hubs} where token = $1`, [token]),
    createHub: (name) => first(
      `insert into ${T.hubs} (id, name, token, enabled, created_at) values ($1, $2, $3, 1, $4) returning *`,
      [newId(), name, newToken(), now()]),
    updateHub: (id, { name, enabled }) => first(
      `update ${T.hubs} set name = $1, enabled = $2 where id = $3 returning *`, [name, enabled ? 1 : 0, id]),
    rotateHubToken: (id) => first(`update ${T.hubs} set token = $1 where id = $2 returning *`, [newToken(), id]),
    updateHubGuard: (id, { mode, header, secret }) => first(
      `update ${T.hubs} set guard_mode = $1, guard_header = $2, guard_secret = $3 where id = $4 returning *`, [mode, header, secret, id]),
    async noteRejected(id) {
      await run(`update ${T.hubs} set rejected_count = rejected_count + 1, last_rejected_at = $1 where id = $2`, [now(), id]);
    },
    async deleteHub(id) {
      await run(`delete from ${T.hubs} where id = $1`, [id]);
    },

    listDestinations: (hubId) => rows(`select * from ${T.destinations} where hub_id = $1 order by position asc, created_at asc`, [hubId]),
    getDestination: (id) => first(`select * from ${T.destinations} where id = $1`, [id]),
    countDestinations: async (hubId) => (await first(`select count(*) as n from ${T.destinations} where hub_id = $1`, [hubId])).n,
    createDestination: (hubId, { label, url }) => first(`
      insert into ${T.destinations} (id, hub_id, label, url, enabled, position, created_at)
      values ($1, $2, $3, $4, 1, (select coalesce(max(position), 0) + 1 from ${T.destinations} where hub_id = $2), $5)
      returning *`, [newId(), hubId, label, url, now()]),
    // `fresh` forgets the row's failure count and any automatic pause: it is being switched by hand.
    updateDestination: (id, { label, url, enabled, fresh = false }) => first(`
      update ${T.destinations} set label = $1, url = $2, enabled = $3,
        fail_streak = case when $5 then 0 else fail_streak end,
        failing_since = case when $5 then null else failing_since end,
        alerted = case when $5 then 0 else alerted end,
        paused_reason = case when $5 then null else paused_reason end,
        paused_at = case when $5 then null else paused_at end
      where id = $4 returning *`, [label, url, enabled ? 1 : 0, id, !!fresh]),
    updateDestinationFilter: (id, mode, events) => first(
      `update ${T.destinations} set filter_mode = $1, filter_events = $2 where id = $3 returning *`, [mode, events, id]),
    // One more failed attempt in a row. Returns the row as it now stands, or nothing if the row is off
    // (an attempt that was already on its way when the row was paused does not add to the count).
    noteFailure: (id) => first(
      `update ${T.destinations} set fail_streak = fail_streak + 1, failing_since = coalesce(failing_since, $1) where id = $2 and enabled = 1 returning *`, [now(), id]),
    // Clears the failure count. True for exactly one caller if an alert was out for this row, so "answering again" is said once.
    async noteSuccess(id) {
      const wasAlerted = (await changed(`update ${T.destinations} set alerted = 0 where id = $1 and alerted = 1`, [id])) === 1;
      await run(`update ${T.destinations} set fail_streak = 0, failing_since = null where id = $1`, [id]);
      return wasAlerted;
    },
    // True for exactly one caller, so an alert about a failing row is sent once.
    markAlerted: async (id) => (await changed(`update ${T.destinations} set alerted = 1 where id = $1 and alerted = 0`, [id])) === 1,
    // Switches a row off because it keeps failing. True for exactly one caller.
    pauseDestination: async (id, reason) => (await changed(
      `update ${T.destinations} set enabled = 0, paused_reason = $1, paused_at = $2 where id = $3 and enabled = 1`, [reason, now(), id])) === 1,
    async deleteDestination(id) {
      await run(`delete from ${T.destinations} where id = $1`, [id]);
    },

    // The call and one delivery per row are written by a single statement, so they are saved together or not at all.
    async recordEvent({ hubId, method, query, headers, body, contentType, sourceIp, isTest, label, destinations }) {
      const eventId = newId();
      const ts = now();
      const payload = body && body.length ? body : null;
      await run(`
        with e as (
          insert into ${T.events} (id, hub_id, method, query, headers, body, body_size, content_type, source_ip, is_test, received_at, label)
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::bigint, $16)
          returning id
        )
        insert into ${T.deliveries}
          (id, event_id, destination_id, destination_label, destination_url, status, attempts, next_attempt_at, created_at, updated_at)
        select d.id, e.id, d.destination_id, d.label, d.url, 'pending', 0, $11::bigint, $11::bigint, $11::bigint
        from e, unnest($12::text[], $13::text[], $14::text[], $15::text[]) as d(id, destination_id, label, url)`,
      [
        eventId, hubId, method, query, JSON.stringify(headers), payload, body ? body.length : 0, contentType, sourceIp, isTest ? 1 : 0, ts,
        destinations.map(() => newId()), destinations.map((d) => d.id), destinations.map((d) => d.label), destinations.map((d) => d.url),
        label || null,
      ]);
      return eventId;
    },
    // Queues a stored call again for the given rows, as new deliveries beside the old ones.
    async addDeliveries(eventId, destinations) {
      if (destinations.length === 0) return 0;
      const ts = now();
      return changed(`
        insert into ${T.deliveries}
          (id, event_id, destination_id, destination_label, destination_url, status, attempts, next_attempt_at, created_at, updated_at)
        select d.id, $1, d.destination_id, d.label, d.url, 'pending', 0, $2::bigint, $2::bigint, $2::bigint
        from unnest($3::text[], $4::text[], $5::text[], $6::text[]) as d(id, destination_id, label, url)`,
      [eventId, ts, destinations.map(() => newId()), destinations.map((d) => d.id), destinations.map((d) => d.label), destinations.map((d) => d.url)]);
    },
    getEvent: (id) => first(`select * from ${T.events} where id = $1`, [id]),
    listEvents: (hubId, limit) => rows(`
      select id, hub_id, method, query, body_size, content_type, source_ip, is_test, received_at, label
      from ${T.events} where hub_id = $1 order by received_at desc limit $2`, [hubId, limit]),
    pruneEventsBefore: (ts) => changed(`delete from ${T.events} where received_at < $1`, [ts]),
    async pruneLoginAttempts() {
      await run(`delete from ${T.logins} where reset_at < $1`, [now()]);
    },

    getDelivery: (id) => first(`select * from ${T.deliveries} where id = $1`, [id]),
    listDeliveriesForEvent: (eventId) => rows(`select * from ${T.deliveries} where event_id = $1 order by created_at asc, id asc`, [eventId]),
    async listDeliveriesForEvents(eventIds) {
      if (eventIds.length === 0) return [];
      return rows(`select * from ${T.deliveries} where event_id = any($1::text[]) order by created_at asc, id asc`, [eventIds]);
    },
    // Several function instances may run at once; SKIP LOCKED makes sure each delivery is taken by only one.
    claimDue: (limit) => rows(`
      update ${T.deliveries} d set status = 'sending', updated_at = $1
      where d.id in (
        select id from ${T.deliveries}
        where status = 'pending' and next_attempt_at <= $1
        order by next_attempt_at asc limit $2
        for update skip locked
      )
      returning d.*`, [now(), limit]),
    hasDue: async () => (await rows(`select 1 from ${T.deliveries} where status = 'pending' and next_attempt_at <= $1 limit 1`, [now()])).length > 0,
    async finishDelivery(id, r) {
      await run(`
        update ${T.deliveries} set status = $1, attempts = $2, status_code = $3, error = $4, response_snippet = $5,
          duration_ms = $6, next_attempt_at = $7, destination_label = $8, destination_url = $9, updated_at = $10
        where id = $11`,
      [r.status, r.attempts, r.statusCode ?? null, r.error ?? null, r.responseSnippet ?? null, r.durationMs ?? null,
        r.nextAttemptAt ?? null, r.label, r.url, now(), id]);
    },
    requeueDelivery: async (id) => (await changed(
      `update ${T.deliveries} set status = 'pending', attempts = 0, next_attempt_at = $1, updated_at = $1 where id = $2 and status <> 'sending'`, [now(), id])) === 1,
    // Puts every failed or held delivery of a real call for one row, since `since`, back in the queue.
    // Test calls are left alone, and so is a delivery that the same call has already been sent again after.
    requeueForDestination: (destinationId, since) => changed(`
      update ${T.deliveries} d set status = 'pending', attempts = 0, next_attempt_at = $1, updated_at = $1
      where d.destination_id = $2 and d.status in ('failed', 'held') and d.updated_at >= $3
        and d.event_id in (select id from ${T.events} where is_test = 0)
        and not exists (select 1 from ${T.deliveries} n where n.event_id = d.event_id and n.destination_id = d.destination_id and n.created_at > d.created_at)`, [now(), destinationId, since]),
    // How many deliveries each row of a link could be sent again.
    resendableCounts: (hubId, since) => rows(`
      select d.destination_id, count(*) as n from ${T.deliveries} d
      where d.destination_id in (select id from ${T.destinations} where hub_id = $1) and d.status in ('failed', 'held') and d.updated_at >= $2
        and d.event_id in (select id from ${T.events} where is_test = 0)
        and not exists (select 1 from ${T.deliveries} n where n.event_id = d.event_id and n.destination_id = d.destination_id and n.created_at > d.created_at)
      group by d.destination_id`, [hubId, since]),
    recoverStale: (cutoff) => changed(
      `update ${T.deliveries} set status = 'pending', next_attempt_at = $1 where status = 'sending' and updated_at <= $2`, [now(), cutoff]),

    lastPerDestination: (hubId) => rows(`
      select d.destination_id, d.status, d.status_code, d.error, d.attempts, d.updated_at, d.response_snippet
      from ${T.deliveries} d
      where d.destination_id in (select id from ${T.destinations} where hub_id = $1)
        and d.updated_at = (select max(x.updated_at) from ${T.deliveries} x where x.destination_id = d.destination_id)`, [hubId]),
    // Both counts in one statement and one trip to the database.
    async hubStats(hubId, since) {
      const result = await rows(`
        select 'events' as kind, null as status, count(*) as n, coalesce(sum(is_test), 0) as tests,
               coalesce(sum(case when received_at >= $2 then 1 else 0 end), 0) as recent
          from ${T.events} where hub_id = $1
        union all
        select 'deliveries', d.status, count(*), 0, 0
          from ${T.deliveries} d join ${T.events} e on e.id = d.event_id
          where e.hub_id = $1 and e.received_at >= $2 group by d.status`, [hubId, since]);
      const counts = result.find((r) => r.kind === 'events');
      return {
        calls: Number(counts.recent), total: Number(counts.n), tests: Number(counts.tests),
        byStatus: Object.fromEntries(result.filter((r) => r.kind === 'deliveries').map((r) => [r.status, Number(r.n)])),
      };
    },

    async loginAttempt(ip, windowMs) {
      const ts = now();
      const row = await first(`
        insert into ${T.logins} as la (ip, count, reset_at) values ($1, 1, $2)
        on conflict (ip) do update set
          count = case when la.reset_at < $3 then 1 else la.count + 1 end,
          reset_at = case when la.reset_at < $3 then excluded.reset_at else la.reset_at end
        returning count`, [ip, ts + windowMs, ts]);
      return row.count;
    },
    async clearLoginAttempts(ip) {
      await run(`delete from ${T.logins} where ip = $1`, [ip]);
    },
  };
  return api;
}
