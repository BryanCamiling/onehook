// Postgres backend. Written for Supabase's transaction pooler (port 6543), which is
// why prepared statements are off, but it works with any Postgres 13+.

import postgres from 'postgres';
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

function sslFor(config, url) {
  if (config.databaseSsl === 'false') return false;
  if (config.databaseSsl === 'true') return 'require';
  let host = '';
  try { host = new URL(url).hostname; } catch { /* postgres will report the bad URL */ }
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '' ? false : 'require';
}

export async function openPostgres(config) {
  const schema = config.databaseSchema;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) {
    throw new Error('DATABASE_SCHEMA must be lowercase letters, digits and underscores');
  }

  const sql = postgres(config.databaseUrl, {
    prepare: false, // required by transaction-mode poolers
    max: config.serverless ? 3 : 10,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: sslFor(config, config.databaseUrl),
    onnotice: false,
    // int8 (timestamps in ms, counts) fits a JS number comfortably.
    types: { int8AsNumber: { from: [20], parse: (x) => Number(x) } },
  });

  const t = (name) => sql(`${schema}.${name}`);
  const T = {
    settings: t('settings'),
    hubs: t('hubs'),
    destinations: t('destinations'),
    events: t('events'),
    deliveries: t('deliveries'),
    logins: t('login_attempts'),
  };
  const now = () => Date.now();
  const first = (rows) => rows[0] ?? null;

  // Create the tables on first use. One cheap lookup on later starts.
  const [{ present, current }] = await sql`
    select to_regclass(${`"${schema}".login_attempts`}) is not null as present,
           to_regclass(${`"${schema}".deliveries_destination_idx`}) is not null as current`;
  if (!present) await sql.unsafe(schemaSql(schema));
  // Installs from before 0.3 lack this index. Adding it is safe to repeat.
  else if (!current) await sql.unsafe(`create index if not exists deliveries_destination_idx on "${schema}".deliveries (destination_id, updated_at)`);

  const api = {
    kind: 'postgres',
    close: () => sql.end({ timeout: 5 }),

    async getSetting(key) {
      return first(await sql`select value from ${T.settings} where key = ${key}`)?.value ?? null;
    },
    async setSetting(key, value) {
      await sql`insert into ${T.settings} (key, value) values (${key}, ${String(value)})
        on conflict (key) do update set value = excluded.value`;
    },
    async setSettingIfAbsent(key, value) {
      await sql`insert into ${T.settings} (key, value) values (${key}, ${String(value)}) on conflict (key) do nothing`;
      return (await sql`select value from ${T.settings} where key = ${key}`)[0].value;
    },

    listHubs: () => sql`
      select h.*,
        (select count(*) from ${T.destinations} d where d.hub_id = h.id) as destination_count,
        (select max(received_at) from ${T.events} e where e.hub_id = h.id) as last_event_at
      from ${T.hubs} h order by h.created_at asc`,
    getHub: async (id) => first(await sql`select * from ${T.hubs} where id = ${id}`),
    getHubByToken: async (token) => first(await sql`select * from ${T.hubs} where token = ${token}`),
    createHub: async (name) => first(await sql`
      insert into ${T.hubs} (id, name, token, enabled, created_at)
      values (${newId()}, ${name}, ${newToken()}, 1, ${now()}) returning *`),
    updateHub: async (id, { name, enabled }) => first(await sql`
      update ${T.hubs} set name = ${name}, enabled = ${enabled ? 1 : 0} where id = ${id} returning *`),
    rotateHubToken: async (id) => first(await sql`
      update ${T.hubs} set token = ${newToken()} where id = ${id} returning *`),
    async deleteHub(id) {
      await sql`delete from ${T.hubs} where id = ${id}`;
    },

    listDestinations: (hubId) => sql`
      select * from ${T.destinations} where hub_id = ${hubId} order by position asc, created_at asc`,
    getDestination: async (id) => first(await sql`select * from ${T.destinations} where id = ${id}`),
    countDestinations: async (hubId) =>
      (await sql`select count(*) as n from ${T.destinations} where hub_id = ${hubId}`)[0].n,
    createDestination: async (hubId, { label, url }) => first(await sql`
      insert into ${T.destinations} (id, hub_id, label, url, enabled, position, created_at)
      values (${newId()}, ${hubId}, ${label}, ${url}, 1,
        (select coalesce(max(position), 0) + 1 from ${T.destinations} where hub_id = ${hubId}), ${now()})
      returning *`),
    updateDestination: async (id, { label, url, enabled }) => first(await sql`
      update ${T.destinations} set label = ${label}, url = ${url}, enabled = ${enabled ? 1 : 0}
      where id = ${id} returning *`),
    async deleteDestination(id) {
      await sql`delete from ${T.destinations} where id = ${id}`;
    },

    async recordEvent({ hubId, method, query, headers, body, contentType, sourceIp, isTest, destinations }) {
      const eventId = newId();
      const ts = now();
      const payload = body && body.length ? body : null;
      await sql.begin(async (tx) => {
        await tx`
          insert into ${T.events} (id, hub_id, method, query, headers, body, body_size, content_type, source_ip, is_test, received_at)
          values (${eventId}, ${hubId}, ${method}, ${query}, ${JSON.stringify(headers)}, ${payload},
            ${body ? body.length : 0}, ${contentType}, ${sourceIp}, ${isTest ? 1 : 0}, ${ts})`;
        if (destinations.length) {
          const rows = destinations.map((d) => ({
            id: newId(), event_id: eventId, destination_id: d.id, destination_label: d.label, destination_url: d.url,
            status: 'pending', attempts: 0, next_attempt_at: ts, created_at: ts, updated_at: ts,
          }));
          await tx`insert into ${T.deliveries} ${tx(rows)}`;
        }
      });
      return eventId;
    },
    getEvent: async (id) => first(await sql`select * from ${T.events} where id = ${id}`),
    listEvents: (hubId, limit) => sql`
      select id, hub_id, method, query, body_size, content_type, source_ip, is_test, received_at
      from ${T.events} where hub_id = ${hubId} order by received_at desc limit ${limit}`,
    pruneEventsBefore: async (ts) => (await sql`delete from ${T.events} where received_at < ${ts}`).count,
    async pruneLoginAttempts() {
      await sql`delete from ${T.logins} where reset_at < ${now()}`;
    },

    getDelivery: async (id) => first(await sql`select * from ${T.deliveries} where id = ${id}`),
    listDeliveriesForEvent: (eventId) => sql`
      select * from ${T.deliveries} where event_id = ${eventId} order by created_at asc, id asc`,
    async listDeliveriesForEvents(eventIds) {
      if (eventIds.length === 0) return [];
      return sql`select * from ${T.deliveries} where event_id in ${sql(eventIds)} order by created_at asc, id asc`;
    },
    // Several function instances may run at once; SKIP LOCKED makes sure each delivery is taken by only one.
    claimDue: (limit) => sql`
      update ${T.deliveries} d set status = 'sending', updated_at = ${now()}
      where d.id in (
        select id from ${T.deliveries}
        where status = 'pending' and next_attempt_at <= ${now()}
        order by next_attempt_at asc limit ${limit}
        for update skip locked
      )
      returning d.*`,
    hasDue: async () =>
      (await sql`select 1 from ${T.deliveries} where status = 'pending' and next_attempt_at <= ${now()} limit 1`).length > 0,
    async finishDelivery(id, r) {
      await sql`
        update ${T.deliveries} set status = ${r.status}, attempts = ${r.attempts}, status_code = ${r.statusCode ?? null},
          error = ${r.error ?? null}, response_snippet = ${r.responseSnippet ?? null}, duration_ms = ${r.durationMs ?? null},
          next_attempt_at = ${r.nextAttemptAt ?? null}, destination_label = ${r.label}, destination_url = ${r.url},
          updated_at = ${now()}
        where id = ${id}`;
    },
    requeueDelivery: async (id) => (await sql`
      update ${T.deliveries} set status = 'pending', next_attempt_at = ${now()}, updated_at = ${now()}
      where id = ${id} and status <> 'sending'`).count === 1,
    recoverStale: async (cutoff) => (await sql`
      update ${T.deliveries} set status = 'pending', next_attempt_at = ${now()}
      where status = 'sending' and updated_at <= ${cutoff}`).count,

    lastPerDestination: (hubId) => sql`
      select d.destination_id, d.status, d.status_code, d.error, d.attempts, d.updated_at
      from ${T.deliveries} d
      where d.destination_id in (select id from ${T.destinations} where hub_id = ${hubId})
        and d.updated_at = (select max(x.updated_at) from ${T.deliveries} x where x.destination_id = d.destination_id)`,
    async hubStats(hubId, since) {
      const [[counts], statuses] = await Promise.all([
        sql`select count(*) as total, coalesce(sum(is_test), 0) as tests,
              coalesce(sum(case when received_at >= ${since} then 1 else 0 end), 0) as recent
            from ${T.events} where hub_id = ${hubId}`,
        sql`select d.status, count(*) as n from ${T.deliveries} d join ${T.events} e on e.id = d.event_id
            where e.hub_id = ${hubId} and e.received_at >= ${since} group by d.status`,
      ]);
      return {
        calls: Number(counts.recent), total: Number(counts.total), tests: Number(counts.tests),
        byStatus: Object.fromEntries(statuses.map((r) => [r.status, Number(r.n)])),
      };
    },

    async loginAttempt(ip, windowMs) {
      const ts = now();
      const [row] = await sql`
        insert into ${T.logins} as la (ip, count, reset_at) values (${ip}, 1, ${ts + windowMs})
        on conflict (ip) do update set
          count = case when la.reset_at < ${ts} then 1 else la.count + 1 end,
          reset_at = case when la.reset_at < ${ts} then excluded.reset_at else la.reset_at end
        returning count`;
      return row.count;
    },
    async clearLoginAttempts(ip) {
      await sql`delete from ${T.logins} where ip = ${ip}`;
    },
  };
  return api;
}
