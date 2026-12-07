import { loadConfig } from './src/config.js';
import { createApp } from './src/app.js';

const config = loadConfig();
const app = createApp(config);

const address = await app.listen();
const local = `http://localhost:${address.port}`;
console.log(`[onehook] dashboard: ${config.publicBaseUrl || local}`);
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
    await app.close();
    process.exit(0);
  });
}
