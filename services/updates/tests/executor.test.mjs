// ABOUTME: Проверяет решения двух администраторов, реальное переключение файлов и восстановление.
// ABOUTME: Проверяет промежуточную приёмку, повтор, обрыв и невозможность отката данных без доказательств.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {readFileSync,statSync,writeFileSync,chmodSync,symlinkSync} from 'node:fs';
import {machine} from './machine.mjs';
import {drive} from '../executor.mjs';
import {assertBinding,build,exclusive,openState} from '../state.mjs';
import {confirm,schedule} from '../decisions.mjs';
import {currentDigest,stage,switchTo,verifyCurrent} from '../trees.mjs';

const automatic = ctx=>schedule(ctx.state,ctx.credentials.admin,ctx.state.get('policy').revision);
const install = build=>({action:'install',version:build.version});
const fault = code=>{throw Object.assign(new Error(code),{code});};

test('одна попытка, два управляющих, смена поколения и запоздалое решение',async t=>{
  const m = await machine(t);
  const {state,credentials:{user,admin,creator}} = m;
  assert.throws(()=>m.request({action:'enable'},user),/FORBIDDEN/);
  assert.throws(()=>m.request(install(m.next)),/UPGRADE_REQUIRED/);
  const a = m.request({action:'enable'});
  const b = m.request({action:'disable'},creator);
  const id = randomUUID();
  assert.throws(()=>confirm(state,creator,id,a.ticket),/FORBIDDEN/);
  const result = confirm(state,admin,id,a.ticket);
  assert.throws(()=>confirm(state,creator,randomUUID(),b.ticket),/STALE_DECISION/);
  m.apply({action:'disable'},creator);
  assert.deepEqual(confirm(state,admin,id,a.ticket),result);
  assert.equal(state.get('policy').enabled,false);
  assert.throws(()=>confirm(state,admin,id,b.ticket),/REPLAY_CONFLICT/);
  assert.throws(()=>confirm(state,admin,randomUUID(),a.ticket),/EXPIRED_CONFIRMATION/);
  m.apply({action:'enable'});
  admin.generation++;
  assert.equal(automatic(m),null);
  assert.equal(state.get('policy').paused,true);
  assert.throws(()=>assertBinding(state,{...m.config,machineId:'clone'}),/WRONG_INSTALLATION/);
});

test('автоматическая установка двух шагов передаёт только изменённые байты. Четвёрка ждёт решения',async t=>{
  const m = await machine(t);
  const {state,root,base,stable,interim,next} = m;
  m.apply({action:'enable'});
  assert.deepEqual(automatic(m).path,[interim.digest,stable.digest]);
  assert.equal((await drive(m)).status,'accepted');
  await verifyCurrent(root,stable);
  assert.equal(m.traffic,interim.files[0].size+stable.files[0].size);
  const inode = name=>statSync(join(root,'releases',name.digest,'lib/data')).ino;
  assert.equal(inode(base),inode(stable));
  assert.equal(state.all('installed').length,2);
  assert.equal(state.all('completed').length,1);
  assert.equal(state.get('latest').before,base.digest);
  assert.equal(state.get('latest').after,stable.digest);
  assert.equal(automatic(m),null);
  m.apply({action:'upgrade',version:next.version});
  assert.equal((await drive(m)).version,next.version);
  assert.equal(state.get('policy').enabled,true);
  assert.equal(readFileSync(m.data,'utf8'),'Запись до обновления');
  assert.equal(build(state).version,'4.0.185');
  assert.equal(await drive(m),undefined);
  assert.equal(m.calls.filter(([a])=>a==='activate').length,3);
});

test('обрыв файла сохраняет автоматическое решение, повтор сверяет права и начинает загрузку заново',async t=>{
  const m = await machine(t);
  m.apply({action:'enable'});
  const job = automatic(m);
  const download = m.remote.download;
  for (const code of ['ECONNRESET','ABORT_ERR','ERR_STREAM_PREMATURE_CLOSE']) {
    m.remote.download = async (_item,file)=>{
      writeFileSync(file,'неполный файл',{flag:'wx'});
      fault(code);
    };
    await drive(m);
    const operation = m.state.get('operation');
    assert.equal(operation?.phase,'waiting');
    assert.equal(operation.id,job.id);
    assert.equal(operation.reason,'network');
    assert.equal(m.state.get('policy').paused,false);
    assert.equal(m.calls.length,0);
    await verifyCurrent(m.root,m.base);
  }
  m.remote.download = download;
  assert.equal((await drive(m)).status,'accepted');
  await verifyCurrent(m.root,m.stable);
  assert.equal(m.state.all('completed')[0].id,job.id);
});

test('отложенная версия, пауза и выключение после постановки не допускают автоматический переход',async t=>{
  const m = await machine(t);
  m.apply({action:'enable'});
  m.apply({action:'defer',version:m.interim.version});
  assert.equal(automatic(m),null);
  m.apply({action:'allow'});
  m.apply({action:'pause'});
  assert.equal(automatic(m),null);
  m.apply({action:'resume'});
  assert.ok(automatic(m));
  m.apply({action:'disable'});
  assert.equal((await drive(m)).status,'stopped');
  assert.equal(m.calls.length,0);
  await verifyCurrent(m.root,m.base);
});

test('параллельное обслуживание, старый каталог, подмена файла и отзыв до смены ссылки',async t=>{
  const m = await machine(t);
  m.apply(install(m.interim));
  assert.ok(m.request(install(m.interim)).existing);
  assert.throws(()=>m.request(install(m.stable)),/BUSY/);
  await exclusive(m.state.directory,async()=>assert.rejects(drive(m),/BUSY/));
  const download = m.remote.download;
  m.remote.download = async (item,file)=>writeFileSync(file,'x'.repeat(item.size));
  assert.equal((await drive(m)).reason,'integrity');
  assert.equal(m.calls.length,0);
  m.remote.download = download;
  m.apply(install(m.interim));
  const host = m.host;
  m.host = async (...args)=>{
    await host(...args);
    if (args[0]==='verify-backup') m.publish([m.base,{...m.interim,withdrawn:true,warning:'Отзыв'},m.stable,m.next],2);
  };
  assert.equal((await drive(m)).reason,'withdrawn');
  assert.equal(m.calls.some(([op])=>op==='activate'),false);
  await verifyCurrent(m.root,m.base);
  assert.equal(m.state.get('catalogue').revision,2);
  assert.equal(m.state.all('completed').length,0);
});

test('роль, утраченная во время подготовки, блокирует переключение',async t=>{
  const m = await machine(t);
  m.apply(install(m.stable));
  const host = m.host;
  m.host = async (...args)=>{
    await host(...args);
    if (args[0]==='snapshot') m.credentials.admin.role='user';
  };
  assert.equal((await drive(m)).reason,'access');
  await verifyCurrent(m.root,m.base);
  assert.equal(m.calls.some(([op])=>op==='activate'),false);
});

test('ошибка после открытия возвращает программы. Новые данные не затираются',async t=>{
  const m = await machine(t);
  m.apply(install(m.stable));
  const host = m.host;
  m.host = async (...args)=>{
    await host(...args);
    if (args[0]==='probe' && args[2].digest===m.interim.digest) {
      writeFileSync(m.data,'Новая запись');
      fault('PROBE_FAILED');
    }
  };
  assert.equal((await drive(m)).status,'rolled_back');
  assert.equal(readFileSync(m.data,'utf8'),'Новая запись');
  await verifyCurrent(m.root,m.base);
  assert.equal(m.state.all('completed').length,0);
  assert.ok(m.state.all('history').some(e=>e.type_id===1203));
});

test('после обрыва на смене ссылки акт приёмки не выдумывается',async t=>{
  const m = await machine(t);
  m.apply(install(m.interim));
  await stage(m.root,m.interim,m.base,m.remote.download);
  m.state.write(tx=>tx.put('operation',{...tx.get('operation'),phase:'switching'}));
  await switchTo(m.root,m.interim,m.base.digest);
  const dir = m.state.directory;
  m.state.close();
  m.state = openState(dir);
  assert.equal((await drive(m)).status,'rolled_back');
  assert.equal(await currentDigest(m.root),m.base.digest);
  assert.equal(m.calls.filter(([op])=>op==='restore').length,1);
  assert.equal(await drive(m),undefined);
});

test('небезопасный возврат останавливает установку и блокирует дальнейшее переключение',async t=>{
  const m = await machine(t);
  m.apply(install(m.interim));
  m.host = async op=>{if (op==='health' || op==='rollback-safe') fault('HEALTH_FAILED');};
  assert.equal((await drive(m)).status,'help');
  assert.equal(m.state.get('operation').phase,'help');
  assert.equal(m.state.all('completed').length,0);
  assert.equal(build(m.state).digest,m.base.digest);
  assert.equal(await currentDigest(m.root),m.interim.digest);
  assert.equal(await drive(m),undefined);
});

test('частичное завершение требует решения и даёт один итог ровно до принятого шага',async t=>{
  const m = await machine(t);
  m.apply(install(m.stable));
  const host = m.host;
  m.host = async (...args)=>{
    await host(...args);
    if (args[0]==='activate' && args[2].digest===m.stable.digest) fault('ACTIVATION_FAILED');
  };
  assert.equal((await drive(m)).status,'rolled_back');
  assert.equal(m.state.get('operation').phase,'partial');
  assert.equal(m.state.all('completed').length,0);
  m.apply({action:'finish'});
  assert.equal((await drive(m)).status,'accepted');
  assert.equal(m.state.all('completed').length,1);
  assert.equal(m.state.get('latest').after,m.interim.digest);
});

test('запись в локальный пакет или ссылка на личный файл обнаруживаются до исполнения',async t=>{
  const m = await machine(t);
  m.apply(install(m.interim));
  const active = join(m.root,'current');
  chmodSync(join(active,'app'),0o755);
  await assert.rejects(verifyCurrent(m.root,m.base),/UNSAFE_MODE/);
  chmodSync(join(active,'app'),0o555);
  symlinkSync(m.data,join(active,'private'));
  assert.equal((await drive(m)).status,'help');
  assert.equal(m.calls.length,0);
});
