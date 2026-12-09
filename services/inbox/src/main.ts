// ABOUTME: Starts the Inbox runtime. Migrations use a separate owner process.
import { readFileSync } from 'node:fs';
import { connect } from 'nats';
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { createService } from './domain.js';
import { serve } from './nats.js';
import { createStore } from './storage.js';

async function main() {
  const config = loadConfig();
  const options = JSON.parse(readFileSync(config.natsOptionsFile, 'utf8'));
  const pool = new Pool({ application_name: 'service_inbox', connectionString: config.databaseUrl });
  pool.on('error', () => console.error('INBOX_DB_CONNECTION_FAILED'));
  try {
    const nc = await connect({ ...options, servers: config.natsUrl, name: 'service_inbox', maxReconnectAttempts: -1 });
    try {
      const server = await serve(nc, createService(createStore(pool), config.callers), config.callers);
      let stopping: Promise<void> | undefined;
      const stop = () => {
        stopping ??= server.close().then(() => nc.drain()).catch(async () => {
          await nc.close();
          process.exitCode = 1;
        });
      };
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
      try {
        await nc.closed();
        if (stopping) await stopping;
        else await server.close();
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    } finally {
      await nc.close();
    }
  } finally {
    await pool.end();
  }
}

main().catch(() => {
  console.error('INBOX_RUNTIME_FAILED');
  process.exitCode = 1;
});
