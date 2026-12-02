// ABOUTME: Проверяет очистку исходного аудио после расшифровки.
// ABOUTME: Использует тестовую метаинформацию файла и закрытые заглушки NATS и HTTP.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mediaPorts} from '../src/media.mjs';

test('расшифровка возвращается после удаления оригинала со стабильным ID запроса',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'welcome-media-test-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const ffprobe=join(directory,'ffprobe');
 await writeFile(ffprobe,`#!/bin/sh
printf '%s\\n' '{"format":{"duration":"8","format_name":"ogg"},"streams":[{"codec_type":"audio"}]}'
`,{mode:0o700});
 const origin='http://127.0.0.1:18001';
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
    return {artifact:{artifactId,status:'pending'},uploadUrl};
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
 assert.deepEqual(removed,[{requestId:'welcome-audio-delete:90001:22',artifactId}]);

 transcriptionError=Error('ASR unavailable');
 cleanupError=Error('Artifacts unavailable');
 await assert.rejects(ports.transcribe({...event,updateId:'23'},{id:'visitor'}),
  error=>error===transcriptionError);
 assert.deepEqual(removed[1],{requestId:'welcome-audio-delete:90001:23',artifactId});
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
