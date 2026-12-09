// ABOUTME: Checks the Inbox runtime status using its real NATS reply contract.
import { readFileSync } from 'node:fs';
import { connect } from 'nats';
import { loadConfig } from './config.js';
import { encodeResult } from './contracts.js';

try {
  const config = loadConfig();
  const options = JSON.parse(readFileSync(config.natsOptionsFile, 'utf8'));
  const nc = await connect({
    ...options, servers: config.natsUrl, name: 'service_inbox_health', timeout: 1000, reconnect: false,
  });
  try {
    const response = await nc.request('brai.inbox.v1.status', Buffer.from('{}'), { timeout: 1000 });
    if (response.headers?.get('Nats-Service-Error-Code')) throw new Error('INBOX_STATUS_ERROR');
    encodeResult('status', JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.data)));
  } finally {
    await nc.close();
  }
} catch {
  console.error('INBOX_NOT_READY');
  process.exitCode = 1;
}
