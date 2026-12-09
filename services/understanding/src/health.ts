// ABOUTME: Проверяет доступность БД и работающего NATS endpoint Понимания.
// ABOUTME: Не вызывает платную модель, OCR или транскрибацию.
import { Pool } from 'pg';
import { loadConfig } from './config.js';
import { subjects } from './contract.js';
import { connectBroker, requestFrom } from './nats.js';
import { assertReady } from './store.js';

try {
  const config = loadConfig();
  const pool = new Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: config.requestTimeoutMs });
  try {
    await assertReady(pool);
    const nc = await connectBroker(config);
    try {
      const status = await requestFrom(nc, config)(subjects.status, {});
      if (JSON.stringify(status) !== '{"ready":true}') throw Error();
    } finally { await nc.close(); }
  } finally { await pool.end(); }
} catch { console.error('UNDERSTANDING_NOT_READY'); process.exitCode = 1; }
