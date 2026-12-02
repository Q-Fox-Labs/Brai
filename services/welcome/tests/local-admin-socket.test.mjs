// ABOUTME: Проверяет повторный старт после аварии и отказ при чужом занятом пути.
// ABOUTME: Сокеты создаются только во временном каталоге теста.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {lstat,mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {recoverAdminSocket} from '../src/local-admin-socket.mjs';

test('сохраняет живой слушатель и очищает его сокет после аварии',async t=>{
 const folder=await mkdtemp(join(tmpdir(),'welcome-admin-socket-'));
 const path=join(folder,'admin.sock');
 const child=spawn(process.execPath,['-e',
  'require("node:net").createServer(socket=>socket.end()).listen(process.argv[1],()=>console.log("ready"))',
  path],{stdio:['ignore','pipe','inherit']});
 t.after(async()=>{
  if(child.signalCode===null&&child.exitCode===null){
   const ended=once(child,'exit');
   child.kill('SIGKILL');
   await ended;
  }
  await rm(folder,{recursive:true,force:true});
 });
 await once(child.stdout,'data');
 await assert.rejects(recoverAdminSocket(path),/WELCOME_ADMIN_SOCKET_ACTIVE/);
 const ended=once(child,'exit');
 child.kill('SIGKILL');
 await ended;
 await recoverAdminSocket(path);
 await assert.rejects(lstat(path),{code:'ENOENT'});
 await writeFile(path,'fixture');
 await assert.rejects(recoverAdminSocket(path),/WELCOME_ADMIN_SOCKET_OWNER/);
 assert.equal((await lstat(path)).isFile(),true);
});
