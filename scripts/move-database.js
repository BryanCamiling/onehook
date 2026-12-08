#!/usr/bin/env node
// Moves OneHook's data to a database of its own.
//
//   FROM_DATABASE_URL=postgres://...  TO_DATABASE_URL=postgres://...  node scripts/move-database.js
//   ... node scripts/move-database.js --check     only count what is on each side; copies nothing
//
// FROM_SCHEMA and TO_SCHEMA default to "onehook". The old database is only read, never changed, and the
// copy is safe to run again: it brings over whatever is not there yet. Connection strings are read from
// the environment so they never end up in your shell history.

import { compareDatabases, copyDatabase } from '../src/move.js';

const env = process.env;
const options = {
  fromUrl: env.FROM_DATABASE_URL || '',
  toUrl: env.TO_DATABASE_URL || '',
  fromSchema: env.FROM_SCHEMA || 'onehook',
  toSchema: env.TO_SCHEMA || 'onehook',
  log: (line) => console.log(`  ${line}`),
};
if (!options.fromUrl || !options.toUrl) {
  console.error('Set FROM_DATABASE_URL (where OneHook is now) and TO_DATABASE_URL (its new database).');
  process.exit(2);
}

const checkOnly = process.argv.includes('--check');
try {
  console.log(checkOnly ? 'Counting both sides. Nothing is copied.' : 'Copying. The old database is only read.');
  const result = checkOnly ? await compareDatabases(options) : await copyDatabase(options);
  if (checkOnly) for (const t of result.tables) console.log(`  ${t.table}: ${t.target} in the new database, ${t.source} in the old one`);
  console.log(result.complete ? 'Everything in the old database is in the new one.' : 'Not everything is across yet. Run the copy again.');
  process.exit(result.complete ? 0 : 1);
} catch (err) {
  console.error(`Stopped: ${err.message}`);
  process.exit(1);
}
