// ABOUTME: Запускает NATS API Понимания и возобновляет сохранённые задачи.
// ABOUTME: Не запускает миграции и не выводит содержание сообщений в журнал.
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { verifyMediaParser } from './media-client.js';
import { connectBroker, publisher, register, requestFrom } from './nats.js';
import { assertReady } from './store.js';
import { runWorker } from './worker.js';

async function main() {
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: config.requestTimeoutMs });
  pool.on('error', () => console.error('UNDERSTANDING_STORAGE_UNAVAILABLE'));
  const controller = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => controller.abort());
  let nc;
  try {
    await assertReady(pool);
    await verifyMediaParser(config);
    nc = await connectBroker(config);
    const api = await register(nc, pool, config);
    void nc.closed().then(() => controller.abort());
    await runWorker(pool, config, requestFrom(nc, config), publisher(nc, config), controller.signal);
    await api.stop();
  } finally {
    await nc?.close();
    await pool.end();
  }
}
try { await main(); }
catch { console.error('UNDERSTANDING_STARTUP_FAILED'); process.exitCode = 1; }
