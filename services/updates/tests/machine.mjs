// ABOUTME: Собирает изолированную машину с настоящим журналом, данными, файлами и ключами.
// ABOUTME: Сетевые роли и этапы обслуживания можно остановить в выбранной точке теста.
import {generateKeyPairSync, randomUUID, sign} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {canonical, sha256} from '../trust.mjs';
import {adopt, openState} from '../state.mjs';
import {seed} from '../trees.mjs';
import {propose,confirm} from '../decisions.mjs';

const seal = (payload,pair)=>{
  const raw = Buffer.from(canonical(payload));
  return {payload:raw.toString('base64'),signature:sign(null,raw,pair.privateKey).toString('base64')};
};
const fixtureUser = (role,telegramId)=>({id:role,role,active:true,profileId:'profile-'+role,generation:1,telegramId,telegramIds:[telegramId]});
const pem = pair=>pair.publicKey.export({format:'pem',type:'spki'});

/** Создать каталог с последовательным, пропущенным и отдельным большим переходами. */
export async function machine(t,{executable=false,technical=false}={}) {
  const tmp = join(import.meta.dirname,'../../../tmp');
  mkdirSync(tmp,{recursive:true});
  const temp = mkdtempSync(join(tmp,'agent-updates-'));
  const journal = join(temp,'journal'), root = join(temp,'programs'), original = join(temp,'seed');
  for (const path of [journal,root,original]) mkdirSync(path,{mode:0o700});
  const config = {programRoot:root,installationId:randomUUID(),channel:'PROD',machineId:randomUUID(),origin:'https://example.invalid',
    platform:'linux-x64',recipe:'tree-v1',confirmationTtlMs:30000,pollMs:10000};
  const state = openState(journal,{create:true});
  const ctx = {state,config,temp,root,calls:[],traffic:0};
  t.after(()=>{
    ctx.state.close();
    rmSync(temp,{recursive:true,force:true});
  });
  const anchor = generateKeyPairSync('ed25519'), key = generateKeyPairSync('ed25519');
  const expires = new Date(Date.now()+86400000).toISOString();
  config.root = pem(anchor);
  const delegation = seal({role:'brai-catalogue-v1',channel:'PROD',epoch:1,expires,publicKey:pem(key)},anchor);
  const at = new Date().toISOString();
  const bodies = new Map();
  function packageFor(version,parent,changes) {
    const body = executable ? '#!/bin/sh\nprintf "%s\\n" "' + version + '"\n' : version;
    const files = [['app',body],['lib/data','Общая библиотека']].map(([path,text])=>{
      const body = Buffer.from(text);
      bodies.set(sha256(body),body);
      return {path,sha256:sha256(body),size:body.length,executable:path==='app'};
    });
    const core = {version,platform:config.platform,recipe:config.recipe,channel:config.channel,
      sourceSha:sha256(version).slice(0,40),files};
    return {...core,digest:sha256(canonical(core)),from:parent?[parent.digest]:[],withdrawn:false,
      changes:technical?[]:changes,fixes:['h1'],summary:'Улучшили поиск',admin:'Проверить результат',requirements:'Свободное место',
      downtime:'Короткая пауза'};
  }
  const card = (id,roles=['creator','admin','user','guest'],capability=null)=>({id,summary:'Новость '+id,example:'Попробуйте '+id,roles,capability});
  const base = packageFor('3.4.176h5',null,[card('h1')]);
  const interim = packageFor('3.5.181',base,[...base.changes,card('library'),card('removed')]);
  const stable = packageFor('3.6.182',interim,[card('h1'),card('library'),card('search',undefined,'search'),card('private',['admin'])]);
  const next = packageFor('4.0.185',stable,[...stable.changes,card('new')]);
  const builds = [base,interim,stable,next];
  let document;
  function publish(entries,revision) {
    const catalogue = seal({format:'brai-updates-v1',channel:'PROD',epoch:1,revision,at,expires,builds:entries},key);
    document = {delegation,catalogue};
    return document;
  }
  const credentials = {admin:fixtureUser('admin','11'),creator:fixtureUser('creator','12'),
    user:fixtureUser('user','13'),guest:fixtureUser('guest','14')};
  const remote = {catalogue:async()=>document,download:async(item,path)=>{
    writeFileSync(path,bodies.get(item.sha256),{flag:'wx'});
    ctx.traffic+=item.size;
  }};
  const host = async (action,job,target)=>{ctx.calls.push([action,job.index,target.version]);};
  const data = join(temp,'private.txt');
  writeFileSync(data,'Запись до обновления');
  mkdirSync(join(original,'lib'));
  for (const item of base.files) writeFileSync(join(original,item.path),bodies.get(item.sha256),{mode:item.executable?0o755:0o644});
  await seed(root,original,base);
  adopt(state,config,publish(builds,1),base.digest,1);
  const principal = async id=>credentials[id];
  const request = (choice,user=credentials.admin)=>propose(ctx.state,user,randomUUID(),choice,config.confirmationTtlMs);
  const apply = (choice,user=credentials.admin)=>confirm(ctx.state,user,randomUUID(),request(choice,user).ticket);
  return Object.assign(ctx,{base,interim,stable,next,builds,publish,principal,remote,host,credentials,apply,request,data});
}
