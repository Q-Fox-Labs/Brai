// ABOUTME: Запускает отдельный защищённый процесс Welcome.
// ABOUTME: Принимает обновления только от Telegram-входа, проверяет Auth для чтения и записи админки.
import {chmod,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {Readable} from 'node:stream';
import {timingSafeEqual} from 'node:crypto';
import pg from 'pg';
import {telegramAccessHandler} from './telegram-access.mjs';
import {welcomeAdmin} from './admin.mjs';
import {recoverAdminSocket} from './local-admin-socket.mjs';
import {mediaPorts} from './media.mjs';
import {welcomeModel} from './model.mjs';
import {authPort,checkDialogues,dialoguesPort,messaging} from './ports.mjs';
import {createWelcome} from './service.mjs';

const config=JSON.parse(await readFile(process.env.WELCOME_CONFIG,'utf8'));
const secret=Buffer.from('Bearer '+(await readFile(config.ingressSecret,'utf8')).trim());
const grant=(await readFile(config.dialoguesGrant,'utf8')).trim();
if(secret.length<39||grant.length<32||!/^[A-Za-z0-9_]{5,32}$/.test(config.botName))throw Error('WELCOME_CONFIG');
const pool=new pg.Pool({connectionString:config.databaseURL});
const bus=await messaging(config.nats);
const auth=authPort(bus);
const model=await welcomeModel(config.codex);
const media=mediaPorts(bus,config.media);
const dialogues={origin:config.dialoguesOrigin,token:grant};
const welcome=createWelcome({pool,auth,model,botName:config.botName,dialogues:dialoguesPort(dialogues),...media});
if(config.telegramAccess??Boolean(config.adminSocket))bus.serveAccess(telegramAccessHandler(pool,auth,bus.maxAccessPayload));
const admin=welcomeAdmin(pool,auth,model);
const telegram=/^[1-9][0-9]{0,19}$/u;

function validEvent(body){
 return ['text','file','audio','callback','pending'].includes(body?.kind)
  && [body.botId,body.telegramId].every(id=>typeof id==='string'&&telegram.test(id))
  && typeof body.updateId==='string'&&/^[0-9]+$/.test(body.updateId)
  && (body.threadId===undefined||telegram.test(body.threadId))
  && (body.avatarFileId===undefined||typeof body.avatarFileId==='string'&&/^[A-Za-z0-9_-]{1,256}$/.test(body.avatarFileId))
  && typeof body.name==='string'&&Array.from(body.name).length<=200;
}
function validTopic(body){
 return body&&[body.botId,body.telegramId,body.threadId].every(id=>typeof id==='string'&&telegram.test(id))
  &&body.threadId!=='1'&&typeof body.updateId==='string'&&/^[0-9]+$/.test(body.updateId)
  &&Array.isArray(body.icons)&&body.icons.every(icon=>typeof icon==='string'&&icon.length>0);
}
async function readBody(request,limit) {
 const blocks=[];let size=0;
 for await(const block of request){
  size+=block.length;
  if(size>limit)throw Object.assign(Error('BODY_TOO_LARGE'),{status:413});
  blocks.push(block);
 }
 return Buffer.concat(blocks);
}
async function json(request) {
 const raw=await readBody(request,2*1024*1024);
 try{return JSON.parse(raw.toString());}
 catch{throw Object.assign(Error('INVALID_JSON'),{status:400});}
}
async function serveAdmin(req,res){
 if(req.method!=='POST'||req.url!=='/admin'){res.writeHead(404).end();return;}
 const origin=req.headers.origin;
 if(!config.adminOrigins.includes(origin)){res.writeHead(403).end();return;}
 const body=await json(req);
 const result=await admin(body.operation,body.input??{},{origin,cookie:req.headers.cookie??''});
 res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(result));
}
function errorResponse(error,res){
 if(!res.headersSent)res.writeHead(error.status??503,{'content-type':'application/json'});
 res.end(JSON.stringify({error:error.status?error.message:'WELCOME_UNAVAILABLE'}));
 if(!error.status)console.error(JSON.stringify({service:'welcome',error:'DEPENDENCY_OR_STORAGE'}));
}
const server=createServer(async (req,res)=>{
 try{
  if(req.method==='GET'&&req.url==='/health'){
   await Promise.all([pool.query('SELECT 1 FROM welcome.settings LIMIT 1'),bus.ready(),checkDialogues(dialogues)]);
   res.writeHead(200).end('ok');return;
  }
  const target=new URL(req.url,'http://localhost');
  if(req.method==='GET'&&['/media','/telegram-access'].includes(target.pathname)
     ||req.method==='POST'&&['/telegram','/telegram-audio','/topic-suggestion'].includes(req.url)){
   const raw=Buffer.from(req.headers.authorization??'');
   if(raw.length!==secret.length||!timingSafeEqual(raw,secret)){res.writeHead(401).end();return;}
   if(req.method==='GET'){
    const telegramId=target.searchParams.get('telegramId');
    if(!telegram.test(telegramId??'')){res.writeHead(400).end();return;}
    const user=await auth.resolve(telegramId);
    if(target.pathname==='/telegram-access'){
     const state=!user||user.role==='welcome'&&user.status==='provisioning'?'unregistered':
      user.status==='active'?'known':'forbidden';
     const welcomePending=['guest','user'].includes(user?.role)&&user.status==='provisioning';
     res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'})
      .end(JSON.stringify(welcomePending?{state:'unregistered',welcomePending:true}:{state}));
     return;
    }
    const id=target.searchParams.get('artifactId');
    if(!user||!/^[0-9a-f-]{36}$/.test(id??'')){res.writeHead(404).end();return;}
    const recorded=await pool.query(`SELECT 1 FROM welcome.turns WHERE user_id=$1
     AND (result->>'image'=$2 OR (result->'audio') ? $2) LIMIT 1`,[user.id,id]);
    if(!recorded.rowCount){res.writeHead(404).end();return;}
    const file=await media.artifact(user.id,id);
    res.writeHead(200,{'content-type':file.headers.get('content-type')??'application/octet-stream'});
    Readable.fromWeb(file.body).on('error',()=>res.destroy()).pipe(res);
    return;
   }
   if(req.url==='/topic-suggestion'){
    const body=await json(req);
    if(!validTopic(body)){res.writeHead(400).end();return;}
    const result=await welcome.suggestTopic(body);
    if(!result){res.writeHead(404).end();return;}
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result));
    return;
   }
   const audio=req.url==='/telegram-audio';
   let body;
   if(audio){
    try{body=JSON.parse(Buffer.from(String(req.headers['x-brai-welcome-event']??''),'base64url').toString());}
    catch{res.writeHead(400).end();return;}
   }else body=await json(req);
   if(!validEvent(body)||audio&&body.kind!=='audio'){res.writeHead(400).end();return;}
   delete body.audioBytes;
   if(audio)body.audioBytes=await readBody(req,config.telegramAudioBytes);
   const result=await welcome.handle(body);
   res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result));
   return;
  }
  if(config.adminSocket===undefined)await serveAdmin(req,res);
  else res.writeHead(404).end();
 }catch(error){errorResponse(error,res);}
});
let adminServer;
if(config.adminSocket!==undefined){
 if(!/^\/run\/brai-welcome-(?:dev|prod)\/admin\.sock$/u.test(config.adminSocket))throw Error('WELCOME_ADMIN_SOCKET');
 await recoverAdminSocket(config.adminSocket);
 adminServer=createServer((req,res)=>serveAdmin(req,res).catch(error=>errorResponse(error,res)));
 await new Promise((resolve,reject)=>adminServer.once('error',reject).listen(config.adminSocket,resolve));
 await chmod(config.adminSocket,0o660);
}
await new Promise((resolve,reject)=>server.once('error',reject).listen(config.port,config.host,resolve));
let stopping=false;
async function stop(){
 if(stopping)return;
 stopping=true;
 await Promise.all([server,adminServer].filter(Boolean).map(listener=>{
  listener.closeAllConnections();
  return new Promise(resolve=>listener.close(resolve));
 }));
 await Promise.all([pool.end(),bus.close()]);
}
for(const event of ['SIGTERM','SIGINT'])process.once(event,stop);
await bus.closed();
if(!stopping){
 console.error('WELCOME_NATS_CLOSED');
 process.exitCode=1;
 await stop();
}
