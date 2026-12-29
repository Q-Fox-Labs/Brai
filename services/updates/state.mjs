// ABOUTME: Сохраняет привязку машины, разрешения, журнал шагов и исходящие сообщения за пределами выпуска.
// ABOUTME: SQLite атомарно фиксирует переход и намерение сообщить о нём. Сеть внутри транзакции не вызывается.
import {createHash, randomUUID} from 'node:crypto';
import {chmodSync, existsSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync, backup} from 'node:sqlite';
import {requireUpdate as check} from './policy.mjs';
import {canonical, sha256, verifyCatalogue} from './trust.mjs';

/** Удерживать тот же замок при ручном обслуживании, восстановлении и работе фонового исполнителя. */
export async function exclusive(directory, run) {
  const guard = new DatabaseSync(join(directory,'maintenance.sqlite'));
  try {
    try { guard.exec('BEGIN EXCLUSIVE'); }
    catch (error) {
      if (error.errcode === 5) check(false,'BUSY');
      throw error;
    }
    return await run();
  } finally {
    guard.close();
  }
}

/** Открыть локальный журнал. Состояние между процессами меняется через короткие транзакции. */
export function openState(directory, {create = false} = {}) {
  const filename = join(directory,'updates.sqlite');
  check(create || existsSync(filename),'NOT_REGISTERED');
  const db = new DatabaseSync(filename);
  chmodSync(filename,0o600);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
  if (create) db.exec('CREATE TABLE IF NOT EXISTS journal (kind TEXT, id TEXT, value TEXT NOT NULL CHECK(json_valid(value)), PRIMARY KEY(kind,id)) STRICT');
  const get = db.prepare('SELECT value FROM journal WHERE kind=? AND id=?');
  const scan = db.prepare('SELECT value FROM journal WHERE kind=? ORDER BY rowid');
  const save = db.prepare('INSERT INTO journal (kind,id,value) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM journal WHERE kind=? AND id=?');
  const read = {
    get(kind,id='state') {
      const row = get.get(kind,String(id));
      return row && JSON.parse(row.value);
    },
    all(kind) { return scan.all(kind).map(row=>JSON.parse(row.value)); }
  };
  const writer = {
    ...read,
    clear(kind) {
      check(db.isTransaction,'WRITE_OUTSIDE_TRANSACTION');
      db.prepare('DELETE FROM journal WHERE kind=?').run(kind);
    },
    put(kind,value,id='state') {
      check(db.isTransaction,'WRITE_OUTSIDE_TRANSACTION');
      save.run(kind,String(id),JSON.stringify(value));
      return value;
    },
    delete(kind,id='state') {
      check(db.isTransaction,'WRITE_OUTSIDE_TRANSACTION');
      remove.run(kind,String(id));
    }
  };
  function write(fn,{recover = false} = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      check(recover || !read.get('recovery'),'RECOVERY_REQUIRED');
      const result = fn(writer);
      check(!result?.then,'ASYNC_TRANSACTION');
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    ...read, directory,write,
    verify() {
      check(db.prepare('PRAGMA integrity_check').all().every(row=>row.integrity_check==='ok'),'CORRUPT_STATE');
    },
    checkpoint() {
      const digest = createHash('sha256');
      // Время опроса само по себе не меняет приёмку, доверие, согласие или состояние доставки.
      const items = db.prepare("SELECT kind,id,value FROM journal WHERE kind NOT IN ('recovery','connection') ORDER BY kind,id");
      for (const row of items.iterate()) digest.update(canonical([row.kind,row.id,row.value])+'\n');
      return digest.digest('hex');
    },
    async snapshot(destination) {
      check(!existsSync(destination),'BACKUP_EXISTS');
      await backup(db,destination);
      chmodSync(destination,0o600);
    },
    close() {if (db.isOpen) db.close();}
  };
}

/** Привязать копию к машине, корню доверия и рецепту, сохранив возможность ротации токена. */
export function binding(config) {
  const {installationId,channel,root,machineId,origin,platform,recipe,programRoot} = config;
  check([installationId,channel,root,machineId,origin,platform,recipe,programRoot].every(x=>typeof x === 'string' && x.trim()));
  return {installationId,channel,platform,recipe,origin,programRoot,machine:sha256(machineId),anchor:sha256(root)};
}

/** Не обслуживать клон, неизвестное состояние и заменённые настройки установки. */
export function assertBinding(state,config) {
  check(canonical(state.get('binding')) === canonical(binding(config)),'WRONG_INSTALLATION');
  check(!state.get('recovery'),'RECOVERY_REQUIRED');
}

/** Сопоставить последнюю квитанцию с известным неизменяемым составом. */
export function build(state, digest = state.get('current')) {
  const value = state.get('catalogue')?.builds.find(item=>item.digest === digest);
  check(value,'UNRECOGNIZED_BUILD');
  return value;
}

/** Повтор с тем же ID и параметрами возвращает только сохранённую квитанцию. */
export function once(tx, id, facts, run) {
  const hash = sha256(canonical(facts));
  const saved = tx.get('applied',id);
  if (saved) {
    check(saved.hash === hash,'REPLAY_CONFLICT');
    return saved.result;
  }
  const result = run();
  tx.put('applied',{hash,result},id);
  return result;
}

/** Задать политику, требующую ручного согласия до явного решения администратора. */
export function manual(revision = 0) {
  return {revision,enabled:false,paused:false,deferred:null,window:null};
}

/** Отправлять центру только номер операции и состояние, без профилей и локальной диагностики. */
export function report(tx, operation, status, reason = null) {
  const {installationId} = tx.get('binding');
  const {version,digest} = build(tx);
  const sequence = tx.put('sequence',(tx.get('sequence') ?? 0)+1);
  const event = {installationId,operation,sequence,version,digest,at:new Date().toISOString(),status,reason};
  tx.put('events',event,sequence);
  return tx.put('reports',event,sequence);
}

/** Сохранить событие History до первой попытки передачи. Сетевой повтор использует прежний UUID. */
export function history(tx,type_id,object_id,data,actor_id=null) {
  const {installationId} = tx.get('binding');
  const id = randomUUID();
  tx.put('history',{id,type_id,scope_type:'system',scope_id:installationId,actor_id,
    object_type:'brai_update',object_id,data,occurred_at:new Date().toISOString()},id);
}

/** Закрепить проверенную исходную установку с независимо известным отпечатком и редакцией. */
export function adopt(state, config, document, source, floor) {
  check(Number.isSafeInteger(floor) && floor > 0,'NO_TRUST_FLOOR');
  return state.write(tx=>{
    check(!tx.get('binding'),'ALREADY_REGISTERED');
    const catalogue = verifyCatalogue(document,config);
    check(catalogue.revision >= floor,'OLD_CATALOGUE');
    tx.put('catalogue',catalogue);
    const first = build(tx,source);
    check(first.platform === config.platform && first.recipe === config.recipe,'INCOMPATIBLE');
    tx.put('binding',binding(config));
    tx.put('epoch',randomUUID());
    tx.put('current',source);
    tx.put('policy',manual());
    return report(tx,randomUUID(),'registered');
  });
}

/** Сверить ответ ещё раз в порядке записи. Запоздалый запрос не может откатить редакцию. */
export function observe(state, config, document) {
  assertBinding(state,config);
  return state.write(tx=>{
    const saved = tx.get('catalogue');
    const next = verifyCatalogue(document,config,saved);
    if (saved.contentHash !== next.contentHash) tx.put('catalogue',next);
    return next;
  });
}
