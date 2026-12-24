// ABOUTME: Получает счётчик XFS у локального оператора по подтверждённому профилю.
// ABOUTME: Права на выбор владельца проверяет вызывающий административный или персональный вход.
import {fileURLToPath} from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { spawn, execFile } from 'node:child_process';
export const projectInstance = process.env.BRAI_IDENTITY_INSTANCE ?? 'dev';
export const operator = ['dev','release'].includes(projectInstance)
  ? `/opt/brai-identity/${projectInstance}/operator/owner_catalog.py` : null;

export function storageUsage(profile) {
  return new Promise((resolve, reject) => {
    const proc = execFile('/usr/bin/python3', ['-I', '-B', operator], (error, stdout) => {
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

export async function* projectFiles(profile, retained=false) {
  yield* operatorRows(['-I','-B',operator,retained && profile.role === 'guest' ? 'archived-projects' : 'projects'], profile);
}

export async function* managedFiles(profile, admin=false) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  yield* operatorRows(['-I','-B','-c',
    "import sys,runpy; sys.path.insert(0,sys.argv[1]); runpy.run_module('identity.storage_managed',run_name='__main__')",root], profile, admin);
}

async function* operatorRows(argv,profile,admin=false) {
  const proc = spawn('/usr/bin/python3', argv, {stdio:['pipe','pipe','ignore']});
  const completion = once(proc,'close').catch(() => [-1]);
  proc.stdin.on('error', () => {});
  proc.stdin.end(JSON.stringify({userId:profile.userId,role:profile.role,profileId:profile.profileId,generation:profile.appliedGeneration ?? profile.generation,...(admin ? {admin:true} : {})}));
  try {
    for await (const line of createInterface({input:proc.stdout,crlfDelay:Infinity})) yield JSON.parse(line);
    if ((await completion)[0] !== 0) throw new Error('SOURCE_UNAVAILABLE');
  } finally {
    if (proc.exitCode === null) proc.kill();
    await completion;
  }
}
