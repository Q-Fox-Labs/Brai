// ABOUTME: Сквозная проверка двух ролей, анкет, привязок и повтора решения через NATS.
// ABOUTME: Требует пустые синтетические базы на приватном Unix-сокете и отдельный локальный NATS.
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import pg from 'pg';
import {connect} from 'nats';
import {v2} from '../../../auth/dist/v2.js';
import {runNats} from '../../../auth/dist/nats.js';
import {registerWelcome} from '../../../auth/dist/identity.js';
import {lifecycleWorker} from '../../../auth/dist/lifecycle.js';
import {messaging,authPort} from '../../src/ports.mjs';
import {telegramAccessHandler} from '../../src/telegram-access.mjs';
import {Control,handlePrivateRpc} from '../../../hermes/identity/control.mjs';

if(!process.env.PGHOST?.startsWith('/') || !/^nats:\/\/127\.0\.0\.1:\d+$/.test(process.env.ACCESS_FIXTURE_NATS??''))
 throw Error('Explicit isolated PostgreSQL socket and local fixture NATS required');
const identity=new pg.Pool({database:'brai_auth_test',user:'auth_app'});
const welcome=new pg.Pool({database:'brai_welcome_test',user:'welcome_app'});
const cfg={identityMode:'telegram',origin:'https://fixture.example',secret:'only-synthetic-test-data-do-not-deploy',trustedOrigins:['https://fixture.example']};
const servers=[process.env.ACCESS_FIXTURE_NATS];
const nc=await connect({servers,user:'auth',pass:'fixture-auth',inboxPrefix:'_INBOX.brai_auth'});
const authService=await runNats(nc,cfg,()=>{throw Error('no web session');},identity);
const wb=await messaging({servers,user:'welcome_dev',password:'fixture-welcome',inbox:'_INBOX.welcome_dev'});
wb.serveAccess(telegramAccessHandler(welcome,authPort(wb),wb.maxAccessPayload));
const bus=await connect({servers,user:'identity_control',pass:'fixture-control',inboxPrefix:'_INBOX.brai_hermes_identity'});
const call=async(subject,input,options={})=>JSON.parse((await bus.request(subject,JSON.stringify(input),{...options,timeout:5000})).string());
assert.equal((await identity.query('SELECT count(*)::int AS count FROM brai_identity')).rows[0].count,0,'Empty Auth fixture required');
assert.equal((await welcome.query('SELECT count(*)::int AS count FROM welcome.visitors')).rows[0].count,0,'Empty Welcome fixture required');
const manager=randomUUID(),profileId=randomUUID();
const registry=async()=>({version:1,profiles:{'1001':{userId:manager,profileId,status:'active',telegramId:'100'}}});
const authCall=(method,input)=>call('brai.auth.v2.'+method,input);
const names={'100':'ownerDemo','200':'GuestDemo','201':'SecondDemo','202':'NoFormDemo','300':'UserDemo','400':'NewDemo'};
const control=new Control({origin:cfg.origin,cursorKey:'x'.repeat(32),registry,authCall,telegramInfo:async(method,id)=>names[id]?{id,type:'private',first_name:names[id],username:names[id]}:null});
control.accessCall=input=>call('brai.welcome.v1.telegram-access',input,{noMux:true,reply:'_INBOX.brai_hermes_identity.access.'+randomUUID()});
const prepare=async(args,sender='100',requestId='private-input')=>{
 const response=await handlePrivateRpc({control,registry,authCall},{jsonrpc:'2.0',id:'case',method:'telegram.access',params:{uid:1001,telegramId:sender,requestId,args}});
 assert.ok(response.result,JSON.stringify(response));
 return response.result;
};
const run=async(args,sender,requestId)=>{
 const result=await prepare(args,sender,requestId);
 if(!result.prepared)return result;
 const commit=await handlePrivateRpc({control,registry,authCall},{jsonrpc:'2.0',id:'commit',method:'telegram.access-commit',
  params:{uid:1001,prepared:result.prepared}});
 assert.ok(commit.result,JSON.stringify(commit));return commit.result;
};
try{
 await identity.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())',[manager,'Manager demo',manager+'@example.invalid']);
 await identity.query("INSERT INTO brai_identity(user_id,role,status,telegram_id,profile_id) VALUES($1,'admin','active','100',$2)",[manager,profileId]);
 const people={};
 for(const id of ['200','300','202']){
  const user=await registerWelcome(identity,cfg.secret,{telegramId:id,name:names[id],requestId:'fixture-'+id});
  people[id]=user;
  await welcome.query('INSERT INTO welcome.visitors(user_id,profile_id,telegram_id,name,username,referral_code) VALUES($1,$2,$3,$4,$4,$5)',[user.id,user.profileId,id,names[id],randomUUID()]);
  if(id!=='202')await welcome.query("INSERT INTO welcome.applications(id,user_id,occupation,purpose,status) VALUES($1,$2,'переводчик','редактура','pending')",[randomUUID(),user.id]);
 }
 const forms=await run({action:'applications'});assert.equal(forms.applications.length,2);assert.equal(forms.applications[0].purpose,'редактура');
 const unknown=await run({action:'grant',profile:'@missing',role:'guest'});assert.equal(unknown.code,'PROFILE_NOT_FOUND');
 const userGrant=await run({action:'grant',profile:'UsErDeMo',role:'user'});assert.equal(userGrant.status,'provisioning');assert.equal(userGrant.role,'user');
 const guestGrant=await run({action:'grant',profile:'@GuestDemo',role:'guest'});assert.equal(guestGrant.role,'guest');assert.equal(guestGrant.preparation,'pending');
 const original=await prepare({action:'grant',profile:'@GuestDemo',role:'guest'});
 assert.equal(original.prepared.telegramId,'200');
 for (const alias of ['guestDEMO', 'https://t.me/GuestDemo/']) {
  const equivalent=await prepare({action:'grant',profile:alias,role:'guest'});
  assert.deepEqual(equivalent.prepared,original.prepared);
  const repeated=await run({action:'grant',profile:alias,role:'guest'});
  assert.deepEqual(repeated,guestGrant);
 }
 for (const invalid of ['@@GuestDemo', 'GuestDemo/', 'First Last', 'https://other.example/GuestDemo']) {
  assert.equal((await run({action:'grant',profile:invalid,role:'guest'})).code,'PROFILE_REQUIRED');
 }
 assert.equal((await identity.query('SELECT count(*)::int AS n FROM brai_user_operation')).rows[0].n,2);
 const conflicting=await run({action:'grant',profile:'@GuestDemo',role:'user'});assert.equal(conflicting.code,'DECISION_CONFLICT');
 for(let i=0;i<2;i++){
  const {operation}=await lifecycleWorker(identity,'claim',{workerId:'fixture',rolePolicyVersion:1});
  assert.ok(operation);
  const result=await lifecycleWorker(identity,'complete',{operationId:operation.id,leaseToken:operation.leaseToken,success:true});
  assert.equal(result.accepted,true);
 }
 const snapshots=async()=> (await welcome.query('SELECT xmin::text AS version,* FROM welcome.applications ORDER BY id')).rows;
 const completed=await snapshots();
 assert.deepEqual(completed.map(row=>row.status),['approving','approving']);
 assert.equal((await run({action:'applications'})).applications.length,0);
 assert.deepEqual(await snapshots(),completed,'Просмотр не должен менять даже версию строки анкеты');
 const promotion=await run({action:'grant',profile:'@UserDemo',role:'guest'},'100','after-completed');
 assert.equal(promotion.role,'guest');
 assert.equal((await snapshots()).find(row=>row.user_id===people['300'].id).status,'approved');
 const changed=(await lifecycleWorker(identity,'claim',{workerId:'fixture',rolePolicyVersion:1})).operation;
 assert.equal((await lifecycleWorker(identity,'complete',{operationId:changed.id,leaseToken:changed.leaseToken,success:true})).accepted,true);
 await identity.query('INSERT INTO sys_telegram_account(telegram_id,user_id) VALUES($1,$2)',['201',people['200'].id]);
 const users=(await run({action:'users'})).users;assert.equal(users.length,3);assert.ok(users.some(u=>u.role==='guest'&&u.accounts.length===2));
 assert.equal(JSON.stringify(users).includes(people['200'].id),false);
 const initialNoop=await run({action:'grant',profile:'@SecondDemo',role:'guest'},'100','old-noop');
 assert.equal(initialNoop.status,'active');
 const upgraded=await run({action:'grant',profile:'@SecondDemo',role:'user'},'100','upgrade-request');assert.equal(upgraded.role,'user');
 const claimed=(await lifecycleWorker(identity,'claim',{workerId:'fixture',rolePolicyVersion:1})).operation;
 assert.equal((await lifecycleWorker(identity,'complete',{operationId:claimed.id,leaseToken:claimed.leaseToken,success:true})).accepted,true);
 assert.equal((await run({action:'grant',profile:'@SecondDemo',role:'guest'},'100','old-noop')).code,'DECISION_SUPERSEDED');
 assert.equal((await run({action:'grant',profile:'@GuestDemo',role:'guest'})).code,'DECISION_SUPERSEDED');
 names['200']='RenamedDemo';names['202']='GuestDemo';
 assert.equal((await run({action:'grant',profile:'@GuestDemo',role:'guest'})).code,'DECISION_CONFLICT');
 names['202']='NoFormDemo';
 assert.equal((await run({action:'grant',profile:'@NoFormDemo',role:'guest'})).role,'guest');
 assert.equal((await run({action:'grant',profile:'tg://user?id=400',role:'user'})).role,'user');
 assert.equal((await run({action:'grant',profile:'@ownerDemo',role:'guest'})).code,'PROTECTED_PROFILE');
 const ordinary=await v2('telegram-access',{action:'directory',actorId:people['300'].id,sender:'300'},cfg,identity,()=>{});assert.equal(ordinary.code,'FORBIDDEN');
 const spoof=await v2('telegram-access',{action:'directory',actorId:manager,sender:'300'},cfg,identity,()=>{});assert.equal(spoof.code,'FORBIDDEN');
 const wrongTarget=await v2('telegram-access',{action:'grant',actorId:manager,sender:'100',expectedUser:people['300'].id,telegramId:'200',role:'guest',requestId:'stale'},cfg,identity,()=>{});assert.equal(wrongTarget.code,'BINDING_CHANGED');
 // Поля по размеру укладываются в сообщения Telegram, а все анкеты вместе больше лимита NATS.
 const longAnswer='数据处理技术工程师 正在研究数据分析方法。'.repeat(190);
 const observed=new Set();
 for(let i=0;i<51;i++){
  const id=String(1000+i);
  names[id]='Visitor'+id;
  const user=await registerWelcome(identity,cfg.secret,{telegramId:id,name:names[id],requestId:'page-'+id});
  await welcome.query('INSERT INTO welcome.visitors(user_id,profile_id,telegram_id,name,username,referral_code) VALUES($1,$2,$3,$4,$4,$5)',
   [user.id,user.profileId,id,names[id],randomUUID()]);
  await welcome.query("INSERT INTO welcome.applications(id,user_id,occupation,purpose,status) VALUES($1,$2,$3,$3,'pending')",
   [randomUUID(),user.id,longAnswer]);
 }
 let cursor;
 do{
  const page=await run({action:'applications',...(cursor?{cursor}:{})});
  for(const form of page.applications){
   assert.equal(form.occupation,longAnswer);assert.equal(form.purpose,longAnswer);
   assert.ok(!observed.has(form.username));observed.add(form.username);
  }
  cursor=page.nextCursor;
 }while(cursor);
 assert.equal(observed.size,51);
 assert.ok((await run({action:'users'})).users);
 assert.equal((await run({action:'grant',profile:'@Visitor1050',role:'guest'})).role,'guest');
 console.log('PASS: Auth + NATS + Welcome + Control, applications, two roles, same profile, repeat, conflicting decisions, linked accounts, direct grants, authorization');
}finally{await bus.close();await wb.close();await authService.stop();await nc.close();await identity.end();await welcome.end();}
