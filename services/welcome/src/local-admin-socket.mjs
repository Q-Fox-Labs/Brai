// ABOUTME: Восстанавливает закрытый Web-сокет после аварийного завершения Welcome.
// ABOUTME: Сохраняет действующих слушателей и не перезаписывает посторонние файлы.
import {lstat,unlink} from 'node:fs/promises';
import {createConnection} from 'node:net';

export async function recoverAdminSocket(path){
 let previous;
 try{previous=await lstat(path);}catch(error){
  if(error.code==='ENOENT')return;
  throw error;
 }
 if(!previous.isSocket()||previous.uid!==process.getuid())throw Error('WELCOME_ADMIN_SOCKET_OWNER');
 await new Promise((resolve,reject)=>{
  const peer=createConnection(path);
  peer.once('connect',()=>{
   peer.destroy();
   reject(Error('WELCOME_ADMIN_SOCKET_ACTIVE'));
  });
  peer.once('error',error=>error.code==='ECONNREFUSED'?resolve():reject(error));
 });
 const current=await lstat(path);
 if(!current.isSocket()||current.uid!==previous.uid||current.dev!==previous.dev||current.ino!==previous.ino)
  throw Error('WELCOME_ADMIN_SOCKET_CHANGED');
 await unlink(path);
}
