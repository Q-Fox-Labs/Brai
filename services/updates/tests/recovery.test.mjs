// ABOUTME: Проверяет восстановление клиента в чистые каталоги с изолированным секретом и личными файлами.
// ABOUTME: Подмена архива, клон, устаревшее решение и незавершённый переход не дают разрешения на пуск.
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {chmodSync,readFileSync,readdirSync,renameSync,statSync,writeFileSync} from 'node:fs';
import {machine} from './machine.mjs';
import {confirm} from '../decisions.mjs';
import {drive} from '../executor.mjs';
import {backupClient,restoreClient,resumeClient} from '../recovery.mjs';
import {assertBinding,openState} from '../state.mjs';
import {verifyCurrent} from '../trees.mjs';
import {claim,pull,flush} from '../news.mjs';

function isolate(m) {
  m.config.journal=m.state.directory;
  m.state.close();
  for (const path of [m.root,m.config.journal]) renameSync(path,path+'.isolated');
}

test('копия сохраняет точные программы и историю, ожидания и согласие не возобновляются',async t=>{
  const m = await machine(t);
  const {admin,user} = m.credentials;
  const path = join(m.temp,'backup');
  m.apply({action:'enable'});
  m.apply({action:'install',version:m.stable.version});
  await drive(m);
  const ticket = m.request({action:'upgrade',version:m.next.version}).ticket;
  const id = pull(m.state,user).id;
  claim(m.state,user,id);
  const checkpoint = m.state.checkpoint();
  m.state.write(tx=>tx.put('connection',{offline:true,at:new Date().toISOString()}));
  const receipt = await backupClient(m,path);
  assert.equal(checkpoint,receipt.checkpoint);
  assert.deepEqual(readdirSync(path).sort(),['program','updates.sqlite']);
  const wrong = {...m.config,machineId:'other-machine'};
  await assert.rejects(restoreClient(wrong,path),/WRONG_INSTALLATION/);
  await assert.rejects(restoreClient({...m.config,journal:m.state.directory},path),/EEXIST/);
  isolate(m);
  await restoreClient(m.config,path);
  m.state=openState(m.config.journal);
  assert.throws(()=>assertBinding(m.state,m.config),/RECOVERY_REQUIRED/);
  await assert.rejects(flush(m),/RECOVERY_REQUIRED/);
  await assert.rejects(resumeClient(m,'old'),/RECONCILIATION_REQUIRED/);
  assert.equal(m.state.get('recovery'),true);
  await resumeClient(m,checkpoint);
  assertBinding(m.state,m.config);
  assert.equal(m.state.get('policy').enabled,false);
  assert.equal(m.state.get('connection').offline,false);
  assert.throws(()=>confirm(m.state,admin,randomUUID(),ticket),/EXPIRED_CONFIRMATION/);
  await verifyCurrent(m.root,m.stable);
  assert.equal(m.state.get('notices',id).status,'uncertain');
  assert.equal(m.state.all('heldAlerts').length,1);
  assert.equal(m.state.all('alerts').length,0);
  assert.equal(m.state.all('installed').length,2);
  assert.equal(pull(m.state,user).id,null);
  assert.equal(pull(m.state,m.credentials.guest).id,null);
  assert.equal(readFileSync(m.data,'utf8'),'Запись до обновления');
});

test('при служебной umask отдельный пользователь читает программу, но не журнал и копию',async t=>{
  const mask = process.umask(0o077);
  try {
    const m = await machine(t,{executable:true});
    const mode = (...parts)=>statSync(join(...parts)).mode & 0o777;
    const path = join(m.temp,'backup');
    const files = ()=>{
      assert.equal(mode(m.root,'releases'),0o755);
      assert.equal(mode(m.root,'current'),0o755);
      assert.equal(mode(m.root,'current','lib'),0o755);
      assert.equal(mode(m.root,'current','lib/data'),0o444);
      assert.equal(mode(m.root,'current','app'),0o555);
    };
    files();
    await backupClient(m,path);
    isolate(m);
    await restoreClient(m.config,path);
    assert.equal(mode(m.root),0o755);
    files();
    assert.equal(mode(m.config.journal),0o700);
    assert.equal(mode(m.config.journal,'updates.sqlite'),0o600);
    assert.equal(mode(path),0o700);
  } finally {
    process.umask(mask);
  }
});

test('резерв до отключения автоматики и потери связи не снимает запрет обслуживания',async t=>{
  const m = await machine(t);
  const path = join(m.temp,'old');
  m.apply({action:'enable'});
  await backupClient(m,path);
  m.apply({action:'disable'});
  const latest = m.state.checkpoint();
  isolate(m);
  await restoreClient(m.config,path);
  m.state=openState(m.config.journal);
  await assert.rejects(resumeClient(m,latest),/RECONCILIATION_REQUIRED/);
  await assert.rejects(drive(m),/RECOVERY_REQUIRED/);
  await assert.rejects(resumeClient({...m,remote:{catalogue:async()=>{throw Error('offline');}}},
    m.state.checkpoint()),/offline/);
  assert.equal(m.state.get('recovery'),true);
  assert.equal(m.calls.length,0);
});

test('испорченный экспорт и незавершённая операция блокируют восстановление',async t=>{
  const m = await machine(t);
  const path = join(m.temp,'backup');
  await backupClient(m,path);
  const file = join(path,'program','app');
  chmodSync(file,0o755);
  writeFileSync(file,'подмена');
  await assert.rejects(restoreClient(m.config,path),/FILE_CHANGED|UNSAFE_MODE/);
  m.apply({action:'install',version:m.stable.version});
  await assert.rejects(backupClient(m,join(m.temp,'busy')),/BUSY/);
});
