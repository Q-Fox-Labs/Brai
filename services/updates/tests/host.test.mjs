// ABOUTME: Запускает установленные тестовые программы через реальные локальные этапы обслуживания.
// ABOUTME: Прерывает дочерний процесс после запуска кандидата и сверяет возврат данных и кода.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {machine} from './machine.mjs';
import {drive} from '../executor.mjs';
import {composeImages,hostAdapter} from '../host.mjs';
import {build,openState} from '../state.mjs';
import {stage,verifyCurrent} from '../trees.mjs';

function scripts(dir) {
  mkdirSync(dir,{mode:0o700});
  const actions = {
    preflight:'test -x "$BRAI_PROGRAM/app"\ntest -r ../private.txt',
    hold:'touch held',
    snapshot:'test -e held\ncp ../private.txt "copy.$BRAI_STEP"',
    'verify-backup':'cmp ../private.txt "copy.$BRAI_STEP"',
    activate:'test -e held\n"$BRAI_CURRENT/app" > running',
    'rollback-safe':'test -s "copy.$BRAI_STEP"',
    restore:'test -e held\n"$BRAI_CURRENT/app" > running',
    health:'test "$(cat running)" = "$BRAI_VERSION"',
    open:'test -e held\nmv held opened',
    probe:'test ! -e held\ntest "$("$BRAI_CURRENT/app")" = "$BRAI_VERSION"\ntest -r ../private.txt'
  };
  for (const [op,script] of Object.entries(actions)) {
    writeFileSync(join(dir,op),'#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\n'+script+'\n',{mode:0o700});
  }
  writeFileSync(join(dir,'running'),'3.4.176h5\n');
}

test('живые программы и резерв данных между двумя шагами установки',async t=>{
  const m = await machine(t,{executable:true});
  const hooks = join(m.temp,'control');
  scripts(hooks);
  m.host = hostAdapter(m.state,{...m.config,hooks});
  m.apply({action:'install',version:m.stable.version});
  assert.equal((await drive(m)).status,'accepted');
  assert.equal(readFileSync(join(hooks,'running'),'utf8').trim(),m.stable.version);
  for (const name of ['copy.0','copy.1']) assert.deepEqual(readFileSync(join(hooks,name)),readFileSync(m.data));
  assert.ok(!existsSync(join(hooks,'held')));
});

test('выход процесса между запуском и приёмкой освобождает замок. Новый процесс восстанавливает прежнюю программу',async t=>{
  const m = await machine(t,{executable:true});
  const hooks = join(m.temp,'control');
  scripts(hooks);
  const config = {...m.config,hooks};
  m.apply({action:'install',version:m.interim.version});
  await stage(m.root,m.interim,m.base,m.remote.download);
  const dir=m.state.directory;
  const request = JSON.stringify({config,dir,document:await m.remote.catalogue(),admin:m.credentials.admin});
  const worker = join(m.temp,'worker.mjs');
  const src = name=>pathToFileURL(join(import.meta.dirname,'..',name+'.mjs')).href;
  writeFileSync(worker,[
    'import {drive} from '+JSON.stringify(src('executor')),
    'import {hostAdapter} from '+JSON.stringify(src('host')),
    'import {openState} from '+JSON.stringify(src('state')),
    'import {readFileSync} from "node:fs"',
    'const {config,dir,document,admin}=JSON.parse(readFileSync(0,"utf8"))',
    'const state=openState(dir), perform=hostAdapter(state,config)',
    'const host=async (...args)=>{await perform(...args);if(args[0]==="activate")process.exit(91)}',
    'await drive({state,config,root:config.programRoot,host,principal:async()=>admin,remote:{catalogue:async()=>document}})'
  ].join(';\n'));
  const result=spawnSync(process.execPath,[worker],{input:request,encoding:'utf8'});
  assert.equal(result.status,91,result.stderr);
  assert.equal(m.state.get('operation').phase,'switched');
  assert.equal(readFileSync(join(hooks,'running'),'utf8').trim(),m.interim.version);
  assert.ok(existsSync(join(hooks,'held')));
  m.state.close();
  m.state = openState(dir);
  m.host = hostAdapter(m.state,config);
  assert.equal((await drive(m)).status,'rolled_back');
  assert.equal(readFileSync(join(hooks,'running'),'utf8').trim(),m.base.version);
  assert.ok(!existsSync(join(hooks,'held')));
  assert.equal(build(m.state).digest,m.base.digest);
  await verifyCurrent(m.root,m.base);
});


test('образ Compose меняет только закреплённый отпечаток конкретной службы',()=>{
  const mapping={project:'brai',service:'web',repository:'registry.example/app/web'};
  const row={...mapping,digest:'sha256:'+'e'.repeat(64)};
  assert.equal(composeImages([mapping],[row])[0].image,row.repository+'@'+row.digest);
  for (const extra of [{repository:'other/web'},{command:'not-allowed'},{service:'db'},{digest:'latest'}]) {
    assert.throws(()=>composeImages([mapping],[{...row,...extra}]),/INCOMPATIBLE/);
  }
});
