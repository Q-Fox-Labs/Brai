// ABOUTME: Загружает локальную конфигурацию копии и отдельные ключи транспорта из защищённых файлов.
// ABOUTME: Канал, машина, каталог программ и полномочия NATS не принимаются от издателя и личного агента.
import {lstatSync, readFileSync, realpathSync} from 'node:fs';
import {isAbsolute,resolve,sep} from 'node:path';
import {requireUpdate as check} from './policy.mjs';

function protectedPath(path,secret) {
  check(typeof path==='string' && isAbsolute(path) && resolve(path)===path && realpathSync(path)===path,'UNSAFE_PATH');
  const info = lstatSync(path);
  check(info.isFile() && [process.getuid(),0].includes(info.uid) &&
    !(info.mode & (secret ? 0o077 : 0o022)),'UNSAFE_MODE');
  return path;
}

const file = (path,secret=false)=>readFileSync(protectedPath(path,secret),'utf8');
const separate = (a,b)=>a!==b && !a.startsWith(b+sep) && !b.startsWith(a+sep);

/** Считать параметры администратора из одного закрытого JSON. Номера установки сверяются с регистрацией. */
export function configuration(path) {
  const input = JSON.parse(file(path,true));
  const {journal,programRoot,hooks,origin,installationId,platform,recipe,channel,nats} = input;
  check(['tree-v1','compose-v1'].includes(recipe) && ['PROD','RELEASE'].includes(channel) &&
    platform===process.platform+'-'+process.arch,'INCOMPATIBLE');
  const directories = [journal,programRoot,hooks,...(recipe==='compose-v1'?[input.projects]:[])];
  directories.forEach((a,i)=>{
    check(typeof a==='string' && isAbsolute(a) && a!==sep && resolve(a)===a &&
      directories.slice(0,i).every(b=>separate(a,b)),'UNSAFE_PATH');
  });
  const sources = [path,input.credentialFile,input.rootPublic,input.caFile,nats?.credsFile,nats?.caFile].filter(Boolean);
  check(sources.every(source=>separate(source,programRoot) && separate(source,journal)),'UNSAFE_PATH');
  const credential = JSON.parse(file(input.credentialFile,true));
  check(credential.installationId===installationId,'WRONG_INSTALLATION');
  check(nats && Array.isArray(nats.servers) && nats.servers.length &&
    nats.servers.every(value=>{
      const url = new URL(value);
      return !url.username && !url.password && ['nats:','tls:'].includes(url.protocol) &&
        (['localhost','127.0.0.1','[::1]'].includes(url.hostname) || Boolean(nats.caFile));
    }),'INVALID_TRANSPORT');
  if (nats.credsFile) protectedPath(nats.credsFile,true);
  if (nats.caFile) protectedPath(nats.caFile,false);
  check([input.pollMs,input.confirmationTtlMs,input.timeoutMs,nats.timeoutMs].every(n=>
    Number.isSafeInteger(n) && n>0 && n<=2**31-1) && Number.isSafeInteger(input.maxResponseBytes) &&
    input.maxResponseBytes>0,'INVALID_ARGUMENT');
  const machineId = readFileSync('/etc/machine-id','utf8').trim();
  check(/^[a-f0-9]{32}$/.test(machineId) && !/^0+$/.test(machineId),'NO_MACHINE_ID');
  return {journal,programRoot,hooks,origin,installationId,platform,recipe,channel,nats,machineId,
    projects:input.projects,programs:input.programs,pollMs:input.pollMs,confirmationTtlMs:input.confirmationTtlMs,
    timeoutMs:input.timeoutMs,maxResponseBytes:input.maxResponseBytes,root:file(input.rootPublic),
    ca:input.caFile?file(input.caFile):undefined,token:credential.token};
}

/** Входной документ принятой установки или подтверждение оператора передаются отдельным файлом. */
export function receipt(path) {
  return JSON.parse(file(path));
}
