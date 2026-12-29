// ABOUTME: Готовит неизменяемое дерево программ рядом с действующим, без распаковки архивов и команд из сети.
// ABOUTME: Проверяет все файлы и переключает только одну ссылку. Данные и настройки лежат отдельно.
import {createHash, randomUUID} from 'node:crypto';
import {constants as fs} from 'node:fs';
import {copyFile, chmod, link, lstat, mkdir, open, readdir, readlink, realpath,
  rename, rm, statfs, symlink, unlink} from 'node:fs/promises';
import {dirname, isAbsolute, join, normalize} from 'node:path';
import {requireUpdate as check} from './policy.mjs';
import {validateFiles} from './trust.mjs';

const mode = item=>item.executable ? 0o555 : 0o444;
const key = item=>item.sha256 + '-' + mode(item);
const name = digest=>{
  check(typeof digest==='string' && /^[a-f0-9]{64}$/.test(digest),'INVALID_BUILD');
  return join('releases',digest);
};

async function exists(path) {
  try { await lstat(path); return true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
}

async function sync(path) {
  const fd = await open(path,fs.O_RDONLY | fs.O_NOFOLLOW);
  try { await fd.sync(); } finally { await fd.close(); }
}

/** Каталоги исполнения и состояния принадлежат установщику, без ссылок и групповой записи. */
export async function trustedDirectory(path) {
  check(isAbsolute(path) && normalize(path)===path && await realpath(path)===path, 'UNSAFE_ROOT');
  const stat = await lstat(path);
  check(stat.isDirectory() && stat.uid===process.getuid() && !(stat.mode & 0o022), 'UNSAFE_ROOT');
}

async function verifyFile(path,item,immutable) {
  const fd = await open(path,fs.O_RDONLY | fs.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    check(stat.isFile() && stat.size===item.size && Boolean(stat.mode & 0o111)===item.executable,
      'FILE_CHANGED');
    if (immutable) check((stat.mode & 0o7777)===mode(item) && stat.uid===process.getuid(),'UNSAFE_MODE');
    const hash = createHash('sha256');
    for await (const chunk of fd.createReadStream({autoClose:false})) hash.update(chunk);
    check(hash.digest('hex')===item.sha256,'WRONG_HASH');
  } finally {
    await fd.close();
  }
}

/** Сверить точную опись, включая лишние файлы, типы путей и права исполнения. */
export async function verifyTree(directory,build,immutable=true) {
  validateFiles(build.files);
  const pending = new Map(build.files.map(item=>[item.path,item]));
  if (immutable) await trustedDirectory(directory);
  else check((await lstat(directory)).isDirectory() && await realpath(directory)===directory,'UNSAFE_ROOT');
  async function visit(parent) {
    const names = await readdir(join(directory,parent));
    check(names.length,'EMPTY_DIRECTORY');
    for (const entry of names) {
      const relative = parent ? parent+'/'+entry : entry;
      const file = join(directory,relative);
      const info = await lstat(file);
      if (info.isDirectory()) {
        if (immutable) await trustedDirectory(file);
        await visit(relative);
      } else {
        const item = pending.get(relative);
        check(item && info.isFile(),'EXTRA_FILE');
        await verifyFile(file,item,immutable);
        pending.delete(relative);
      }
    }
  }
  await visit('');
  check(!pending.size,'MISSING_FILE');
}

/** Прочитать фактическую цель ссылки. Не считать её доказательством успешной приёмки. */
export async function currentDigest(root) {
  await trustedDirectory(root);
  const link = await readlink(join(root,'current'));
  const digest = /^releases\/([a-f0-9]{64})$/.exec(link)?.[1];
  check(digest,'UNSAFE_LINK');
  return digest;
}

/** Исключить расхождение локальной квитанции и программы до подготовки или после переключения. */
export async function verifyCurrent(root,build) {
  check(await currentDigest(root) === build.digest,'SOURCE_CHANGED');
  await verifyTree(join(root,name(build.digest)),build);
}

/** Готовить недостающие файлы один раз, разделяя неизменные байты с тем же режимом через жёсткие ссылки. */
export async function stage(root,target,source,download) {
  await trustedDirectory(root);
  const store = join(root,'releases');
  await mkdir(store,{recursive:true,mode:0o755});
  await trustedDirectory(store);
  // Служба запускается с umask 0077. Доступ к готовым программам нужен и их владельцам.
  await chmod(store,0o755);
  validateFiles(target.files);
  const destination = join(root,name(target.digest));
  if (source) await verifyCurrent(root,source);
  if (await exists(destination)) {
    await verifyTree(destination,target);
    return {bytes:0,reused:target.files.length};
  }
  const directory = join(store,'.partial-' + target.digest);
  if (await exists(directory)) {
    await trustedDirectory(directory);
    await rm(directory,{recursive:true});
  }
  const available = new Map((source?.files ?? []).map(item=>[key(item),join(root,name(source.digest),item.path)]));
  const required = new Map(target.files.filter(item=>!available.has(key(item))).map(item=>[key(item),BigInt(item.size)]));
  const space = await statfs(store,{bigint:true});
  check([...required.values()].reduce((a,b)=>a+b,0n)<=space.bavail*space.bsize,'NO_SPACE');
  await mkdir(directory,{mode:0o700});
  let bytes = 0, reused = 0;
  const parents = new Set([directory]);
  for (const item of target.files) {
    const file = join(directory,item.path);
    const folder = dirname(file);
    await mkdir(folder,{recursive:true,mode:0o755});
    for (let path=folder; !parents.has(path); path=dirname(path)) parents.add(path);
    if (available.has(key(item))) {
      await link(available.get(key(item)),file);
      reused++;
    } else {
      await download(item,file);
      await chmod(file,mode(item));
      await sync(file);
      available.set(key(item),file);
      bytes += item.size;
    }
  }
  await verifyTree(directory,target);
  for (const path of [...parents].sort((a,b)=>b.length-a.length)) {
    await chmod(path,0o755);
    await sync(path);
  }
  await rename(directory,destination);
  await sync(store);
  return {bytes,reused};
}

/** Сменить ровно одну ссылку после повторной проверки. Прежнее дерево останется для возврата. */
export async function switchTo(root,target,expected,beforeRename) {
  await trustedDirectory(root);
  const current = join(root,'current');
  const destination = name(target.digest);
  await verifyTree(join(root,destination),target);
  if (expected === null) check(!await exists(current),'ALREADY_REGISTERED');
  else check(await currentDigest(root)===expected,'SOURCE_CHANGED');
  const next = join(root,'.next-'+randomUUID());
  await symlink(destination,next);
  try {
    if (beforeRename) await beforeRename();
    await rename(next,current);
    await sync(root);
  } finally {
    await unlink(next).catch(error=>{if (error.code!=='ENOENT') throw error;});
  }
}

/** При подключении копии взять фактически проверенный экспорт, не скачивая неизвестную исходную версию. */
export async function seed(root,source,initial) {
  await trustedDirectory(root);
  await verifyTree(source,initial,false);
  await stage(root,initial,null,(item,file)=>copyFile(join(source,item.path),file,fs.COPYFILE_EXCL));
  if (await exists(join(root,'current'))) return verifyCurrent(root,initial);
  await switchTo(root,initial,null);
  return verifyCurrent(root,initial);
}
