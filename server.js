import { loadConfig } from './src/config.js';
import { createApp } from './src/app.js';
import { createNodeServer } from './src/node.js';

const config = loadConfig({ serverless: false });
const app = await createApp(config);
const node = createNodeServer(app);

const address = await node.listen();
console.log(`[onehook] dashboard: ${config.publicBaseUrl || `http://localhost:${address.port}`}`);
console.log(`[onehook] storage: ${app.db.kind === 'postgres' ? 'Postgres' : `SQLite in ${config.dataDir}`}`);
if (app.passwordWasGenerated) {
  console.log(`[onehook] no ADMIN_PASSWORD set — generated dashboard password: ${app.adminPassword}`);
  console.log('[onehook] set ADMIN_PASSWORD in your environment to choose your own.');
}
if (config.allowPrivateDestinations) {
  console.log('[onehook] warning: ALLOW_PRIVATE_DESTINATIONS is on — rows may point at private network addresses.');
}

let closing = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    if (closing) return;
    closing = true;
    console.log(`[onehook] ${signal} received, finishing in-flight deliveries…`);
    await node.close();
    process.exit(0);
  });
}
