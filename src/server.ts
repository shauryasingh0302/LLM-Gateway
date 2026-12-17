import { loadConfig } from './config';
import { makeDb } from './db';
import { makeProviders } from './providers';
import { createApp } from './app';

const config = loadConfig();
const { db, pool } = makeDb(config);
const server = createApp(db, config, makeProviders(config)).listen(config.PORT, () => { process.stdout.write(`Gateway listening on ${config.PORT}\n`); });
let closing = false;
async function shutdown() {
  if (closing) return; closing = true;
  server.close(async () => { await pool.end(); process.exit(0); });
  setTimeout(() => process.exit(1), 15000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
