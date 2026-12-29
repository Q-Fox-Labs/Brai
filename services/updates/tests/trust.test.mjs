// ABOUTME: Проверяет доверие к каталогу на отдельных временных ключах без установленного центра.
// ABOUTME: Ошибка уже подписанных данных столь же важна, как и попытка незаметно изменить их в пути.
import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import {canonical, sha256, validateFiles, verifyCatalogue} from '../trust.mjs';
import {transport} from '../transport.mjs';

const pair = () => generateKeyPairSync('ed25519');
const root = pair(), signer = pair();
const pub = pair => pair.publicKey.export({format:'pem',type:'spki'});
const trust = {root:pub(root),channel:'PROD'};
const now = Date.parse('2026-12-27T20:00:00Z');
const expires = '2026-12-28T20:00:00Z';
const metadata = {path:'app/main',size:1,sha256:sha256('x'),executable:true};
function entry(version, from = [], fixes = []) {
  const core = {version,platform:'linux-x64',recipe:'tree-v1',channel:'PROD',sourceSha:'a'.repeat(40),files:[metadata]};
  return {...core,digest:sha256(canonical(core)),changes:[],from,fixes,withdrawn:false,summary:'',
    downtime:'',admin:'',requirements:''};
}
function seal(json, pair) {
  const data = Buffer.from(JSON.stringify(json));
  return {payload:data.toString('base64'),signature:sign(null,data,pair.privateKey).toString('base64')};
}
function catalogue(builds, revision = 1, key = signer) {
  return {
    delegation:seal({channel:'PROD',epoch:1,role:'brai-catalogue-v1',expires,publicKey:pub(key)},root),
    catalogue:seal({channel:'PROD',epoch:1,revision,format:'brai-updates-v1',expires,
      at:new Date(now).toISOString(),builds},key)
  };
}
const a = entry('3.4.176h5',[],['hotfix']);
const b = entry('3.5.181',[a.digest],['hotfix']);
const c = entry('4.0.185',[b.digest],['hotfix']);
const parse = (doc,last) => verifyCatalogue(doc,trust,last,now);

test('отзыв необратим и не мешает совместимому переходу с установленной копии', () => {
  const first = parse(catalogue([a,b]));
  const withdrawn = {...b,withdrawn:true,warning:'Нужна проверка'};
  const next = parse(catalogue([a,withdrawn,c],2),first);
  assert.deepEqual(parse(catalogue([a,withdrawn,c],2),next),next);
  assert.throws(()=>parse(catalogue([a,b,c],3),next),/HISTORY_CHANGED/);
  assert.throws(()=>parse(catalogue([a],3),next),/HISTORY_CHANGED/);
  assert.throws(()=>parse(catalogue([a,b],1),next),/OLD_CATALOGUE/);
  assert.throws(()=>parse(catalogue([a,b,c]),first),/REVISION_CONFLICT/);
  assert.throws(()=>parse(catalogue([a,b],2,pair()),first),/AUTHORITY_CONFLICT/);
});

test('даже подписанный каталог не может потерять исправление или объявить неверный отпечаток', () => {
  assert.throws(()=>parse(catalogue([a,{...b,fixes:[]}])),/INVALID_EDGE/);
  assert.throws(()=>parse(catalogue([a,{...b,sourceSha:'b'.repeat(40)}])),/BAD_DIGEST/);
  assert.throws(()=>parse(catalogue([a,a])),/CONFLICTING_BUILD/);
  assert.throws(()=>parse(catalogue([a],1,root)),/KEY_REUSE/);
  const changed = catalogue([a,b]);
  changed.catalogue.payload = Buffer.from('{}').toString('base64');
  assert.throws(()=>parse(changed),/BAD_SIGNATURE/);
  assert.throws(()=>verifyCatalogue(catalogue([a]),trust,null,Date.parse(expires)),/EXPIRED/);
  assert.throws(()=>verifyCatalogue(catalogue([a]),{...trust,channel:'RELEASE'},null,now),/WRONG_AUTHORITY/);
});

test('опись запрещает выход из каталога, повторы, конфликты имён и незащищённый транспорт', () => {
  for (const path of ['../data','/absolute','./file','bin/','bin//x','bin\\x','bin/\0','bin/\n']) {
    assert.throws(()=>validateFiles([{...metadata,path}]),/INVALID_PATH/);
  }
  assert.throws(()=>validateFiles([metadata,metadata]),/INVALID_FILE/);
  assert.throws(()=>validateFiles([metadata,{...metadata,path:'app'}]),/PATH_CONFLICT/);
  for (const origin of ['http://local','https://login@local','https://local/path','https://local?url=other']) {
    assert.throws(()=>transport({origin}),/INVALID_ORIGIN/);
  }
});
