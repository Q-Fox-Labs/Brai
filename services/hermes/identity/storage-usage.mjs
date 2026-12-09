// ABOUTME: Получает счётчик XFS у локального оператора по подтверждённому профилю DEV.
// ABOUTME: Права на выбор владельца проверяет вызывающий административный или персональный вход.
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export function storageUsage(profile) {
  const script = fileURLToPath(new URL('./storage_usage.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const proc = execFile('/usr/bin/python3', ['-I', '-B', script], (error, stdout) => {
      if (error) return reject(new Error('SOURCE_UNAVAILABLE'));
      try {
        const value = JSON.parse(stdout);
        if (!Number.isSafeInteger(value.usedBytes) || value.usedBytes < 0 ||
            ![value.limitBytes, value.availableBytes].every(n => n === null || Number.isSafeInteger(n) && n >= 0) ||
            (value.limitBytes === null) !== (value.availableBytes === null) ||
            !Number.isFinite(Date.parse(value.measuredAt))) throw new Error('Invalid quota');
        resolve(value);
      } catch { reject(new Error('SOURCE_UNAVAILABLE')); }
    });
    proc.stdin.on('error', () => {});
    proc.stdin.end(JSON.stringify({userId: profile.userId, role: profile.role}));
  });
}

export async function* projectFiles(profile) {
  const script = fileURLToPath(new URL('./storage_usage.py', import.meta.url));
  const proc = spawn('/usr/bin/python3', ['-I','-B',script,'projects'], {stdio:['pipe','pipe','ignore']});
  const completion = once(proc,'close').catch(() => [-1]);
  proc.stdin.on('error', () => {});
  proc.stdin.end(JSON.stringify({userId:profile.userId,role:profile.role}));
  try {
    for await (const line of createInterface({input:proc.stdout,crlfDelay:Infinity})) yield JSON.parse(line);
    if ((await completion)[0] !== 0) throw new Error('SOURCE_UNAVAILABLE');
  } finally {
    if (proc.exitCode === null) proc.kill();
    await completion;
  }
}
