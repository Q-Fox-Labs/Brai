// ABOUTME: Проверяет восстановление одной связанной копии двух БД с очередью между квитанциями.
// ABOUTME: Использует отдельный временный кластер PostgreSQL и вымышленную запись.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import pg from 'pg';
import {createTimeline} from '../../timeline/src/store.mjs';
import {timelineServer} from '../../timeline/src/http.mjs';
import {normalizeWhen} from '../../timeline/src/time.mjs';
import {migrate as migrateTimeline} from '../../timeline/src/migrate.mjs';
import {migrate} from '../src/migrate.mjs';
import {createDiaryServer} from '../src/http.mjs';
import {createStore} from '../src/store.mjs';
import {advance} from '../src/domain.mjs';
import {runTerra} from '../src/terra.mjs';
import {editorDraft} from '../src/editor.mjs';
import {timelineClient} from '../src/timeline.mjs';
const sock=process.env.TIMELINE_FIXTURE_SOCKET,bin=process.env.TIMELINE_FIXTURE_PGBIN;
test('actual MCP, two databases, snapshot after commit before receipt and independent replay',{skip:!sock||!bin},async t=>{
  assert.match(sock,/^\/tmp\/brai-timeline-pg-/);
  const db=(user,database)=>new pg.Pool({host:sock,user,database});
  const stage=async(callback)=>{const c=await callback[0].connect();try{await callback[1](c);}finally{c.release();await callback[0].end();}};
  const prefix='fixture_'+randomUUID().replaceAll('-','')+'_';
  const admin=db('agent','postgres'), databases=[];
  t.after(async()=>{try{for(const name of databases)await admin.query('DROP DATABASE '+name);}finally{await admin.end();}});
  for(const name of ['timeline','diary'])for(const suffix of ['','_restored']){
    const key=prefix+name+suffix;
    await admin.query('CREATE DATABASE '+key+' OWNER '+name+'_owner');
    databases.push(key);
  }
  await stage([db('timeline_owner',prefix+'timeline'),c=>migrateTimeline(c,'timeline_app')]);
  await stage([db('diary_owner',prefix+'diary'),c=>migrate(c,{ownerRole:'diary_owner',appRole:'diary_app',workerRole:'diary_worker'})]);
  const p={owner:randomUUID(),profile:randomUUID(),private:true,role:'user',zone:'Europe/Moscow',thread:'other',instance:'new',turn:'one'};
  const pgdir=await mkdtemp(join(tmpdir(),'brai-timeline-archives-'));t.after(()=>rm(pgdir,{recursive:true,force:true}));
  const auth={id:p.owner,profileId:p.profile,role:'user'};let active=true,edits=0,lose=true;
  const raw='12 декабря 2026 встречаемся в 16:00. 14 декабря 2026 выставка.';
  const audioDir=process.env.TIMELINE_FIXTURE_ASR_DIR;
  if(audioDir)assert.match(audioDir,/^\/tmp\/brai-timeline-audio-[a-z0-9-]+$/);
  const start=async(suffix)=>{
    const app=db('diary_app',prefix+'diary'+suffix),worker=db('diary_worker',prefix+'diary'+suffix),registry=db('timeline_app',prefix+'timeline'+suffix);
    const diary=createStore(app,worker);
    const serve=async server=>{await new Promise(ok=>server.listen(0,'127.0.0.1',ok));return 'http://127.0.0.1:'+server.address().port;};
    const dcfg={allowedHosts:[],maxAudioBytes:8*1024*1024},tcfg={allowedHosts:[],bindings:[{client:'diary',owner:p.owner,profile:p.profile,timezone:p.zone,token:'synthetic'}]};
    let uploaded;
    const as=createServer(async(req,res)=>{
      const pieces=[];for await(const chunk of req)pieces.push(chunk);
      uploaded=Buffer.concat(pieces);res.writeHead(201).end();
    });
    const aurl=await serve(as),artifactId=randomUUID();
    const prepared=async e=>({uploadUrl:aurl+'/upload',artifact:{status:uploaded?'ready':'awaiting_upload',kind:'original',source:'diary',ownerId:e.ownerId,artifactId,
      sha256:uploaded&&createHash('sha256').update(uploaded).digest('hex'),sizeBytes:uploaded?.length}});
    const ds=createDiaryServer(dcfg,diary,{prepared,authenticate:async req=>{assert.equal(req.headers.authorization,'Bearer synthetic');return auth;}});
    const durl=await serve(ds);dcfg.allowedHosts.push(new URL(durl).host);
    const invoke=createTimeline(registry,{sourceAccess:async(_,s,r)=>{
      const res=await fetch(durl+'/internal/timeline-ref/'+r,{method:'HEAD',headers:{authorization:'Bearer synthetic','x-brai-user-id':p.owner,'x-brai-profile-id':p.profile}});
      return res.status===204;
    },clock:()=>Date.parse('2026-12-11T15:00:00+03:00'),cursorKey:'synthetic'});
    const ts=timelineServer(tcfg,{invoke,health:async()=>{},active:async()=>{if(!active)throw Error('revoked');return auth;}}),turl=await serve(ts);tcfg.allowedHosts.push(new URL(turl).host);
    const client=timelineClient({url:turl+'/mcp',bindings:[{owner:p.owner,profile:p.profile,token:'synthetic'}]});
    const chunks=audioDir?await Promise.all(['first','second'].map(async name=>JSON.parse(await readFile(join(audioDir,name+'.json'),'utf8')).text)):['В начале записи была синяя тетрадь. На 12 декабря 2026 назначили встречу в три.', 'Поправка, в 16:00 по Москве. 14 декабря 2026 выставка, часы не указаны. Конец записи — медная закладка.'];
    const ports={
      artifact:async e=>audioDir?(await prepared(e)).artifact:({status:'ready',kind:'original',source:'diary',ownerId:e.ownerId,artifactId,sha256:'a'.repeat(64),sizeBytes:64044}),
      prepareAudio:async()=>({version:1,sampleRate:16000,totalFrames:32000,parts:chunks.map((_,i)=>({index:i,startFrame:i*16000,frames:16000,artifactId:randomUUID(),sha256:'a'.repeat(64),sizeBytes:32044}))}),
      transcribePart:async(_,part)=>({text:chunks[part.index],provenance:{requestId:randomUUID(),actualModel:{kind:audioDir?'bb-voice-test':'fixture'}}}),
      active:async()=>{assert.ok(active);},editorReady:async()=>{},async edit(e){
      edits++;const draft=editorDraft(e,()=>client(e,'timeline_turn',{}),w=>normalizeWhen(w,Date.now()));
      if(e.source==='audio')return runTerra({socketUrl:process.env.DIARY_TERRA_TEST_SOCKET,cwd:'/tmp'},draft,async()=>{assert.ok(active);});
      await draft.call('timeline_turn',{});await draft.call('diary_read',{block:0});
      await draft.call('timeline_record',{block:0,evidence:'12 декабря 2026 встречаемся в 16:00',when:{kind:'at',at:'2026-12-12T16:00:00+03:00'},title:'Встреча',description:'Личная встреча'});
      await draft.call('timeline_record',{block:0,evidence:'14 декабря 2026 выставка',when:{kind:'date',date:'2026-12-14'},title:'Выставка',description:'Открытие выставки'});
      return draft.finish({eventDate:null,dateStatus:'needs_clarification',dateEvidence:''});
    },async timeline(e,name,a){
      const reply=await client(e,name,a);if(lose){lose=false;throw Error('synthetic response loss');}return reply;
    }};
    const tick=async id=>{await worker.query("UPDATE diary.entries SET available_at=now() WHERE id=$1",[id]);await diary.next((e,save)=>advance(e,ports,save));};
    return {diary,invoke,client,tick, durl, async close(){for(const s of [ds,ts,as]){s.closeAllConnections();await new Promise(ok=>s.close(ok));}await Promise.all([app.end(),worker.end(),registry.end()]);}};
  };
  let fixture=await start('');
  try{
    const entry=await fixture.diary.create(p.owner,p.profile,{requestId:randomUUID(),text:raw});
    await fixture.tick(entry.id);await fixture.tick(entry.id);
    const accepted=await fixture.diary.get(p.owner,entry.id);
    assert.equal(accepted.rawText,raw);assert.equal(accepted.correctedText,raw);assert.equal(accepted.state,'ready');
    assert.equal(accepted.timelineStatus.delivered,0);assert.equal(accepted.editor,undefined);
    assert.equal((await fixture.invoke(p,'timeline_search',{source_id:2,ref:entry.id})).items.length,1);
    // Явный барьер: обе стороны и приём новых команд остановлены до окончания двух дампов.
    await fixture.close();fixture=null;
    for(const name of ['timeline','diary']){
      const file=join(pgdir,name+'.dump');
      execFileSync(join(bin,'pg_dump'),['-h',sock,'-U','agent','-Fc','-f',file,prefix+name]);
      execFileSync(join(bin,'pg_restore'),['-h',sock,'-U','agent','--exit-on-error','-d',prefix+name+'_restored',file]);
    }
    fixture=await start('_restored');await fixture.tick(entry.id);await fixture.tick(entry.id);
    const result=await fixture.diary.get(p.owner,entry.id);
    assert.equal(result.timelineStatus.delivered,2);assert.equal(edits,1);
    const snap=await fixture.invoke(p,'timeline_turn',{});assert.equal(snap.layers.near.length,1);assert.equal(snap.layers.week.length,1);
    for(const row of [...snap.layers.near,...snap.layers.week])assert.equal(row.ref,entry.id);
    assert.equal((await fixture.invoke({...p,turn:'two'},'timeline_turn',{receipt:snap.delivery_id})).mode,'unchanged');
    const res=await fetch(fixture.durl+'/v1/entry/'+entry.id,{headers:{authorization:'Bearer synthetic'}});assert.equal((await res.json()).entry.rawText,raw);
    if(process.env.DIARY_TERRA_TEST_SOCKET){
      const audio=await fixture.diary.create(p.owner,p.profile,{requestId:randomUUID(),filename:'fixture.wav',mimeType:'audio/wav',timezone:p.zone},true);
      if(audioDir){
        const wave=await readFile(join(audioDir,'combined.wav'));
        const result=await fetch(fixture.durl+'/v1/upload/'+audio.id,{method:'PUT',headers:{authorization:'Bearer synthetic','x-content-size':String(wave.length)},body:wave});
        assert.equal(result.status,202,await result.text());
      }
      for(let step=0;step<6;step++)await fixture.tick(audio.id);
      const complete=await fixture.diary.get(p.owner,audio.id,p.profile);
      assert.equal(complete.timelineStatus.state,'delivered',complete.errorCode);
      assert.equal(complete.timelineStatus.delivered,2);
      assert.match(complete.rawText,/в три|at 3/i);assert.match(complete.correctedText,/синяя тетрадь|blue notebook/i);
      assert.match(complete.correctedText,/медная закладка|copper bookmark/i);
      const rows=(await fixture.invoke(p,'timeline_search',{source_id:2,ref:audio.id})).items;
      assert.equal(rows.length,2);assert.ok(rows.some(x=>Date.parse(x.when.at)===Date.parse('2026-12-12T16:00:00+03:00')));
      assert.ok(rows.some(x=>x.when.date==='2026-12-14'));
      const output=await fetch(fixture.durl+'/mcp',{method:'POST',headers:{authorization:'Bearer synthetic','content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'diary_get',arguments:{id:audio.id}}})});
      assert.equal((await output.json()).result.structuredContent.entry.rawText,complete.rawText);
    }
    active=false;await assert.rejects(fixture.client({...entry,editor:{}},'timeline_search',{source_id:2}));
  }finally{await fixture?.close();}
});
