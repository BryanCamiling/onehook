// Copies everything OneHook keeps (links, rows, call history, settings) from one Postgres database to
// another. Used to give OneHook a database of its own.
//
// The source is only ever read. The copy can be run again at any time: rows that are already in the
// target are left as they are, so a second run only brings over what arrived since the first.

import pg from 'pg';
import { loadConfig } from './config.js';
import { connectionSettings, openPostgres } from './db-postgres.js';

// Parents before children, so every row finds the row it belongs to. `key` is the column each table is walked by.
// Sign-in attempt counters are left behind on purpose: they are short-lived and mean nothing in a new home.
const TABLES = [
  { name: 'settings', key: 'key' },
  { name: 'hubs', key: 'id' },
  { name: 'destinations', key: 'id' },
  { name: 'events', key: 'id' },
  { name: 'deliveries', key: 'id' },
];
const BATCH = 200;
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

const connect = async (databaseUrl) => {
  const client = new pg.Client({
    ...connectionSettings(loadConfig({ databaseUrl })),
    // Each batch is read back out as it was stored: int8 as a number is fine, bytea stays a Buffer.
    types: { getTypeParser: (oid, format) => (oid === 20 && format !== 'binary' ? Number : pg.types.getTypeParser(oid, format)) },
  });
  await client.connect();
  return client;
};

const columnsOf = async (client, schema, table) => (await client.query(
  'select column_name from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position', [schema, table],
)).rows.map((r) => r.column_name);

const countOf = async (client, schema, table) => Number((await client.query(`select count(*) as n from "${schema}"."${table}"`)).rows[0].n);

// Counts every table on both sides. Nothing is written.
export async function compareDatabases({ fromUrl, fromSchema = 'onehook', toUrl, toSchema = 'onehook' }) {
  for (const schema of [fromSchema, toSchema]) if (!SCHEMA_NAME.test(schema)) throw new Error('A schema name must be lowercase letters, digits and underscores');
  const from = await connect(fromUrl);
  const to = await connect(toUrl);
  try {
    const tables = [];
    for (const { name } of TABLES) tables.push({ table: name, source: await countOf(from, fromSchema, name), target: await countOf(to, toSchema, name) });
    return { tables, complete: tables.every((t) => t.target >= t.source) };
  } finally {
    await from.end();
    await to.end();
  }
}

export async function copyDatabase({ fromUrl, fromSchema = 'onehook', toUrl, toSchema = 'onehook', log = () => {} }) {
  for (const schema of [fromSchema, toSchema]) if (!SCHEMA_NAME.test(schema)) throw new Error('A schema name must be lowercase letters, digits and underscores');
  if (fromUrl === toUrl && fromSchema === toSchema) throw new Error('The source and the target are the same place');

  // Opening the target the way the app does makes its tables, exactly as a first start would.
  const fresh = await openPostgres(loadConfig({ databaseUrl: toUrl, databaseSchema: toSchema }));
  await fresh.close();

  const from = await connect(fromUrl);
  const to = await connect(toUrl);
  try {
    const tables = [];
    for (const { name, key } of TABLES) {
      const theirs = await columnsOf(from, fromSchema, name);
      if (theirs.length === 0) throw new Error(`The source has no "${name}" table in the schema "${fromSchema}". Is that the right database and schema?`);
      const ours = new Set(await columnsOf(to, toSchema, name));
      // An older source may lack newer columns; those keep their defaults in the target.
      const columns = theirs.filter((c) => ours.has(c));
      const list = columns.map((c) => `"${c}"`).join(', ');
      let after = null;
      let copied = 0;
      for (;;) {
        const { rows } = await from.query(
          `select ${list} from "${fromSchema}"."${name}" ${after === null ? '' : `where "${key}" > $2`} order by "${key}" asc limit $1`,
          after === null ? [BATCH] : [BATCH, after],
        );
        if (rows.length === 0) break;
        const values = [];
        const places = rows.map((row, r) => `(${columns.map((c, i) => { values.push(row[c]); return `$${r * columns.length + i + 1}`; }).join(', ')})`);
        const done = await to.query(`insert into "${toSchema}"."${name}" (${list}) values ${places.join(', ')} on conflict do nothing`, values);
        copied += done.rowCount;
        after = rows[rows.length - 1][key];
        if (rows.length < BATCH) break;
      }
      const result = { table: name, source: await countOf(from, fromSchema, name), target: await countOf(to, toSchema, name), copied };
      tables.push(result);
      log(`${name}: ${result.copied} copied, ${result.target} in the new database, ${result.source} in the old one`);
    }
    return { tables, complete: tables.every((t) => t.target >= t.source) };
  } finally {
    await from.end();
    await to.end();
  }
}
