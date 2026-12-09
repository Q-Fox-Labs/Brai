// ABOUTME: Проверяет реальные потоковые FS операции artifacts.
// ABOUTME: Использует собственные временные директории и не касается пользовательских файлов.
import fs from "node:fs/promises";
import {syncBuiltinESMExports} from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,stat,rm,readdir,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID,createHash} from "node:crypto";
import {getEventListeners} from "node:events";
import {storageError} from "../dist/errors.js";
import {createFileStore} from "../dist/files.js";
async function fixture(fn){const root=await mkdtemp(join(tmpdir(),"artifacts-fs-"));try{await fn(await createFileStore(root),root);}finally{await rm(root,{recursive:true,force:true});}}
test("FS empty and small files publish immutable IDs with exact bytes",()=>fixture(async(files,root)=>{
  for(const value of [Buffer.alloc(0),Buffer.from("image/document/audio/video")]){const id=randomUUID(),p=await files.write(id,(async function*(){yield value;})(),1024);assert.equal(p.sizeBytes,value.length);assert.equal(p.sha256,createHash("sha256").update(value).digest("hex"));assert.equal(await files.inspect(id),undefined);await files.publish(id,p);assert.deepEqual(await readFile(join(root,"files",id)),value);assert.deepEqual(await files.inspect(id),{sizeBytes:p.sizeBytes,sha256:p.sha256});const duplicate=await files.write(id,(async function*(){yield Buffer.from("different");})(),1024);await assert.rejects(files.publish(id,duplicate),e=>e.code==="CONFLICT");assert.deepEqual(await readFile(join(root,"files",id)),value);await files.removeTemp(duplicate.tempName);await files.remove(id);await files.remove(id);assert.equal(await files.inspect(id),undefined);}
}));
test("limit and stream interruption remove temporary bytes",()=>fixture(async(files,root)=>{
  await assert.rejects(files.write(randomUUID(),(async function*(){yield Buffer.alloc(100);})(),99),e=>e.code==="PAYLOAD_TOO_LARGE");
  await assert.rejects(files.write(randomUUID(),(async function*(){yield Buffer.from("partial");throw new Error("stream broken");})(),100),e=>e.code==="STORAGE_UNAVAILABLE");assert.deepEqual(await readdir(join(root,"tmp")),[]);assert.deepEqual(await readdir(join(root,"files")),[]);
}));
test("abort stalled producer rejects promptly and releases temp/listeners",()=>fixture(async(files,root)=>{
  const controller=new AbortController();let returning=false;let nextStarted;
  const started=new Promise(resolve=>{nextStarted=resolve;});
  const source={[Symbol.asyncIterator](){return {next(){nextStarted();return new Promise(()=>{});},async return(){returning=true;return {done:true};}};}};
  const write=files.write(randomUUID(),source,1024,controller.signal);await started;controller.abort();await assert.rejects(Promise.race([write,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error("abort did not finish")),1000);timer.unref();})]));assert.equal(returning,true);assert.equal(getEventListeners(controller.signal,"abort").length,0);assert.deepEqual(await readdir(join(root,"tmp")),[]);
}));
test("many packets respect backpressure and cancellation listeners remain bounded",()=>fixture(async(files,root)=>{
  const controller=new AbortController();let generated=0,maxListeners=0;
  const source=(async function*(){for(let n=0;n<10000;n++){generated++;maxListeners=Math.max(maxListeners,getEventListeners(controller.signal,"abort").length);yield Buffer.from([n%256]);}})();
  const p=await files.write(randomUUID(),source,10000,controller.signal);assert.equal(generated,10000);assert.equal(p.sizeBytes,10000);assert.ok(maxListeners<=1);assert.equal(getEventListeners(controller.signal,"abort").length,0);await files.removeTemp(p.tempName);
  await writeFile(join(root,"tmp","foreign.tmp"),"keep");await assert.rejects(files.removeTemp("../../foreign.tmp"),e=>e.code==="INVALID_ARGUMENT");assert.deepEqual(await readdir(join(root,"tmp")),["foreign.tmp"]);
}));

test("synchronous next fault releases cancellation listener and temporary file",()=>fixture(async(files,root)=>{
  const controller=new AbortController(),source={[Symbol.asyncIterator](){return {next(){throw new Error("sync source fault");},return(){throw new Error("faulty cleanup");}};}};
  await assert.rejects(files.write(randomUUID(),source,1024,controller.signal),e=>e.code==="STORAGE_UNAVAILABLE");assert.equal(getEventListeners(controller.signal,"abort").length,0);assert.deepEqual(await readdir(join(root,"tmp")),[]);
}));

test("owner quota staging persists across restart and publication preserves the inode", () => fixture(async (legacy, root) => {
  const files = await createFileStore(root, true);
  const owner = "profile-A";
  const key = createHash("sha256").update(owner).digest("hex");
  const id = randomUUID();
  const bytes = async function* () { yield Buffer.from("abc"); };
  await assert.rejects(files.write(id, bytes(), 3, undefined, owner), {code:"STORAGE_UNAVAILABLE"});
  await mkdir(join(root, "tmp", key));
  const entry = await files.write(id, bytes(), 3, undefined, owner);
  assert.equal(entry.tempName.split("/")[0], key);
  const staged = await stat(join(root, "tmp", entry.tempName));
  const reopened = await createFileStore(root, true);
  const stale = [];
  for await (const item of reopened.staleTemps(Infinity)) stale.push(item);
  assert.deepEqual(stale, [{artifactId:id, tempName:entry.tempName}]);
  await assert.rejects(reopened.publish(randomUUID(), entry, owner), {code:"INVALID_ARGUMENT"});
  await assert.rejects(reopened.publish(id, entry, "other-owner"), {code:"STORAGE_UNAVAILABLE"});
  await assert.rejects(reopened.append(entry.tempName, bytes(), 3, 3, undefined, {artifactId:id,ownerId:"other-owner"}), {code:"STORAGE_UNAVAILABLE"});
  await reopened.publish(id, entry, owner);
  assert.equal((await stat(join(root, "files", id))).ino, staged.ino);
  assert.deepEqual(await readFile(join(root, "files", id)), Buffer.from("abc"));
  const flatId = randomUUID();
  const flat = await legacy.write(flatId, bytes(), 3);
  await assert.rejects(reopened.append(flat.tempName, bytes(), 3, 3, undefined, {artifactId:flatId,ownerId:owner}), {code:"STORAGE_UNAVAILABLE"});
  await reopened.removeTemp(flat.tempName);
}));
test("unscoped filesystem quota errors remain storage failures", () => {
  assert.equal(storageError({code:"EDQUOT"}).code, "STORAGE_UNAVAILABLE");
  assert.equal(storageError({code:"ENOSPC"}).code, "STORAGE_UNAVAILABLE");
});

test("XFS metadata reservation failures identify only a nearly exhausted personal quota", () => fixture(async (_,root) => {
  const ownerId = "test-storage-budget";
  const key = createHash("sha256").update(ownerId).digest("hex");
  await mkdir(join(root, "tmp", key));
  const files = await createFileStore(root, true);
  const originalOpen = fs.open, originalStatfs = fs.statfs;
  try {
    fs.open = async () => { throw Object.assign(new Error("full"), {code:"ENOSPC"}); };
    for (const [ownerBlocks, ownerFree, volumeFree, volumeInodes, code] of [
      [244140n, 4n, 539846n, 100n, "OWNER_QUOTA_EXCEEDED"],
      [244140n, 0n, 0n, 100n, "STORAGE_UNAVAILABLE"],
      [244140n, 0n, 539846n, 0n, "STORAGE_UNAVAILABLE"],
      [1000000n, 0n, 1n, 100n, "STORAGE_UNAVAILABLE"],
      [1000000n, 0n, 539846n, 100n, "STORAGE_UNAVAILABLE"],
      [244140n, 200000n, 539846n, 100n, "STORAGE_UNAVAILABLE"],
    ]) {
      fs.statfs = async path => path === join(root, "files")
        ? {blocks:1000000n, bavail:volumeFree, bsize:4096n, ffree:volumeInodes}
        : {blocks:ownerBlocks, bavail:ownerFree, bsize:4096n, ffree:100n};
      syncBuiltinESMExports();
      await assert.rejects(files.write(randomUUID(), [], 1, undefined, ownerId), {code});
    }
  } finally {
    fs.open = originalOpen;
    fs.statfs = originalStatfs;
    syncBuiltinESMExports();
  }
}));

test("unmapped service owners request admission on every upload with the persisted owner and artifact", () => fixture(async (_,root) => {
  const {createServer} = await import("node:net");
  const records = [];
  const server = createServer({allowHalfOpen:true}, socket => {
    let request = "";
    socket.on("data", chunk => {request += chunk;});
    socket.on("end", async () => {
      const body = JSON.parse(request);
      records.push(body);
      if (body.ownerId !== "test-scoped-service") {socket.end("UNAVAILABLE\n"); return;}
      const key=createHash("sha256").update(body.ownerId).digest("hex");
      await mkdir(join(root,"tmp",key),{recursive:true});
      await mkdir(join(root,".service-owners"),{recursive:true});
      await writeFile(join(root,".service-owners",key),"");
      socket.end("OK\n");
    });
  });
  await new Promise((resolve,reject) => server.once("error",reject).listen(join(root,".owner-admission"),resolve));
  try {
    const files = await createFileStore(root,true,3000);
    const owner = "test-scoped-service", first = randomUUID(), bad = randomUUID();
    async function* data(){yield Buffer.from("a");}
    const second=randomUUID();
    for (const id of [first,second]) {
      const entry=await files.write(id,data(),100,undefined,owner);
      assert.equal(entry.sizeBytes,1);
      await files.removeTemp(entry.tempName);
    }
    await assert.rejects(files.write(bad,data(),100,undefined,"unprepared-user"),{code:"STORAGE_UNAVAILABLE"});
    assert.deepEqual(records,[{ownerId:owner,artifactId:first},{ownerId:owner,artifactId:second},{ownerId:"unprepared-user",artifactId:bad}]);
  } finally {await new Promise(resolve => server.close(resolve));}
}));
