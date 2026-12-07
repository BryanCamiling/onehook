// Picks the storage backend. Both expose the same async interface.
//   DATABASE_URL set  -> Postgres (Supabase, Neon, your own server)
//   otherwise         -> a local SQLite file, no setup needed

export async function openDatabase(config) {
  if (config.databaseUrl) {
    const { openPostgres } = await import('./db-postgres.js');
    return openPostgres(config);
  }
  if (config.serverless && config.dataDir !== ':memory:') {
    // Serverless hosts have no disk that lasts between requests, so a local file cannot work there.
    throw new Error('DATABASE_URL is not set. Serverless mode needs a Postgres connection string.');
  }
  const { openSqlite } = await import('./db-sqlite.js');
  return openSqlite(config);
}
