// ABOUTME: Проверяет очистку исходного аудио после расшифровки.
// ABOUTME: Использует тестовую метаинформацию файла и закрытые заглушки NATS и HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mediaPorts} from '../src/media.mjs';
import {AUDIO_TOO_LONG} from '../src/domain.mjs';
import {voiceParts} from '../src/audio-input.mjs';
import {randomUUID} from 'node:crypto';

test('нечитаемая запись не вызывает сервисы, отказ запуска проверки остаётся ошибкой',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'welcome-probe-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const ffprobe=join(directory,'ffprobe');
 const bus={request:()=>assert.fail('Не ожидался вызов NATS')};
 const {transcribe}=mediaPorts(bus,{ffprobe});
 const check=(audioBytes=Buffer.from('OggS'))=>transcribe({audioBytes},{id:'visitor'});
 await assert.rejects(check(),{code:'ENOENT'});
 for(const code of [-1094995529,-541478725,-22,-5,-13]){
  await writeFile(ffprobe,`#!/bin/sh
case " $* " in *" -show_error "*) printf '%s\\n' '{"error":{"code":${code}}}';; esac
exit 1
`,{mode:0o700});
  if(code===-5){
   const wav=Buffer.concat([Buffer.from('52494646641f000057415645666d74201000000001000100401f0000803e00000200100064617461401f0000','hex'),Buffer.alloc(8000)]);
   const flac=Buffer.concat([Buffer.from('fLaC'),Buffer.from([0,0,0,34]),Buffer.alloc(34),Buffer.from([129,0,0,50]),Buffer.alloc(50)]);
   for(const length of [4,7,27,41,42,64])assert.equal(await check(flac.subarray(0,length)),null);
   for(const data of [wav,flac,Buffer.from('OggS')])await assert.rejects(check(data),{code:1});
  }else if(code===-13)await assert.rejects(check(),{code:1});
  else assert.equal(await check(),null);
 }
 await writeFile(ffprobe,'#!/bin/sh\nexit 1\n');
 await assert.rejects(check(),{code:1});
});

test('длительность файла сверх десяти минут отличается от ошибки формата',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'welcome-limit-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const ffprobe=join(directory,'ffprobe');
 await writeFile(ffprobe,`#!/bin/sh
printf '%s\\n' '{"format":{"duration":"601","format_name":"wav"},"streams":[{"codec_type":"audio"}]}'
`,{mode:0o700});
 const bus={request:()=>assert.fail('Не ожидался вызов NATS')};
 const {transcribe}=mediaPorts(bus,{ffprobe});
 const send=()=>transcribe({duration:1,audioBytes:Buffer.alloc(1)},{id:'visitor'});
 await assert.rejects(send(),{code:'ENOENT'});
 const ffmpeg=join(directory,'ffmpeg');
 await writeFile(ffmpeg,'#!/bin/sh\necho "Input/output error" >&2\nexit 1\n',{mode:0o700});
 await assert.rejects(send(),{code:1});
 await writeFile(ffmpeg,'#!/bin/sh\necho "Invalid argument" >&2\nexit 234\n');
 await assert.rejects(send(),{code:234});
 for(const seconds of [600+1/16000,601]){
  await writeFile(ffmpeg,'#!/bin/sh\nhead -c '+Math.round(seconds*32000)+' /dev/zero\n',{mode:0o700});
  assert.equal(await send(),AUDIO_TOO_LONG);
 }
});

test('по обе стороны паузы все отсчёты сохраняются по порядку и только один раз',()=>{
 const pcm=Buffer.alloc(600*32000);
 for(let i=0;i<pcm.length;i+=2)pcm.writeUInt16LE(1000+(i%10000),i);
 pcm.fill(0,174*32000,175*32000);
 const chunks=Array.from(voiceParts(pcm));
 assert.equal(chunks.length,4);
 assert.ok(chunks[0].length-44>174*32000&&chunks[0].length-44<175*32000);
 for(const part of chunks){
  assert.equal(part.toString('ascii',0,4),'RIFF');
  assert.equal(part.readUInt32LE(24),16000);
  assert.equal(part.readUInt32LE(40),part.length-44);
  assert.ok(part.length-44<=180*32000);
 }
 assert.ok(Buffer.concat(chunks.map(p=>p.subarray(44))).equals(pcm));
});

test('повтор после отказа второй части использует новые загрузки и возвращает весь текст',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'welcome-parts-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const ffprobe=join(directory,'ffprobe');
 await writeFile(ffprobe,`#!/bin/sh
printf '%s\\n' '{"format":{"duration":"181","format_name":"wav"},"streams":[{"codec_type":"audio"}]}'
`,{mode:0o700});
 await writeFile(join(directory,'ffmpeg'),'#!/bin/sh\nhead -c 5792000 /dev/zero\n',{mode:0o700});
 const artifacts=new Map(),calls=[];
 const origin='http://127.0.0.1:18001';
 const uploads=t.mock.method(globalThis,'fetch',async(_url,{body})=>{
  assert.equal(body.toString('ascii',0,4),'RIFF');
  return {status:201};
 });
 const bus={async request(subject,request){
  if(subject==='brai.artifacts.v1.prepare'){
   if(!artifacts.has(request.requestId)){
    const artifact={artifactId:randomUUID(),ownerId:request.ownerId,status:'pending'};
    artifacts.set(request.requestId,artifact);
   }
   return {artifact:artifacts.get(request.requestId),uploadUrl:origin+'/upload/part'};
  }
  if(subject==='brai.artifacts.v1.delete'){
   const item=Array.from(artifacts.values()).find(v=>v.artifactId===request.artifactId);
   item.status='deleted';
   return item;
  }
  assert.equal(subject,'brai.local_ai.v1.invoke.transcribe');
  calls.push(request.operationId);
  if(calls.length===2)throw Error('ASR unavailable');
  return {text:calls.length===4?'вторая':'первая'};
 }};
 const {transcribe}=mediaPorts(bus,{ffprobe,artifactsUploadOrigin:origin,asr:{}});
 const run=()=>transcribe({botId:'90001',updateId:'23',audioBytes:Buffer.of(1)},{id:'visitor'});
 await assert.rejects(run(),/ASR unavailable/);
 assert.equal(artifacts.size,2);
 assert.equal(await run(),'первая вторая');
 assert.equal(uploads.mock.callCount(),4);
 assert.equal(new Set(calls).size,4);
 assert.equal(artifacts.size,4);
 for(const item of artifacts.values())assert.equal(item.status,'deleted');
});

test('расшифровка возвращается после удаления оригинала со стабильным ID запроса',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'welcome-media-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const ffprobe=join(directory,'ffprobe');
 await writeFile(ffprobe,`#!/bin/sh
printf '%s\\n' '{"format":{"duration":"8","format_name":"wav"},"streams":[{"codec_type":"audio"}]}'
`,{mode:0o700});
 const origin='http://127.0.0.1:18001';
 await writeFile(join(directory,'ffmpeg'),'#!/bin/sh\nhead -c 256000 /dev/zero\n',{mode:0o700});
 const uploadUrl=origin+'/upload/synthetic';
 const artifactId='d4423732-a83c-4cf4-8f0c-992d69f28317';
 const uploads=t.mock.method(globalThis,'fetch',async (url,options)=>{
  assert.equal(String(url),uploadUrl);
  assert.equal(options.method,'PUT');
  return {status:201};
 });
 const removed=[];
 let transcriptionError,cleanupError;
 const bus={async request(subject,request){
  switch(subject){
   case 'brai.artifacts.v1.prepare':
    return {artifact:{artifactId,status:'pending',ownerId:request.ownerId},uploadUrl};
   case 'brai.local_ai.v1.invoke.transcribe':
    assert.equal(request.audioArtifactId,artifactId);
    if(transcriptionError)throw transcriptionError;
    return {text:'Проверочный текст'};
   case 'brai.artifacts.v1.delete':
    removed.push(request);
    if(cleanupError)throw cleanupError;
    return {status:'deleted'};
   default:
    assert.fail('Unexpected NATS request '+subject);
  }
 }};
 const ports=mediaPorts(bus,{ffprobe,artifactsUploadOrigin:origin,asr:{}});
 const event={botId:'90001',updateId:'22',audioBytes:Buffer.of(1)};
 assert.equal(await ports.transcribe(event,{id:'visitor'}),'Проверочный текст');
 assert.equal(uploads.mock.callCount(),1);
 assert.deepEqual(removed,[{requestId:'welcome-audio-delete:'+artifactId,artifactId}]);

 transcriptionError=Error('ASR unavailable');
 cleanupError=Error('Artifacts unavailable');
 await assert.rejects(ports.transcribe({...event,updateId:'23'},{id:'visitor'}),
  error=>error===transcriptionError);
 assert.deepEqual(removed[1],{requestId:'welcome-audio-delete:'+artifactId,artifactId});
});

test('операция синтеза привязана к подготовленному тексту',async()=>{
 const ids=[];
 const bus={async request(_subject,input){ids.push(input.operationId);return {audioArtifactId:'fixture'};}};
 const ports=mediaPorts(bus,{});
 await ports.synthesize('visitor','Один и тот же текст.','voice');
 await ports.synthesize('visitor','Один и тот же текст.','voice');
 await ports.synthesize('visitor','Другой текст.','voice');
 assert.equal(ids[0],ids[1]);
 assert.notEqual(ids[0],ids[2]);
});
