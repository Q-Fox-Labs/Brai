// ABOUTME: Выполняет один запрос к действующей подписке Codex за раз.
// ABOUTME: Вход принимает только форму Welcome на Unix-сокете без команд и инструментов.
import {chmod,mkdir,readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {welcomeModel} from './model.mjs';
import {readModelMessage} from './model-port.mjs';

const config=JSON.parse(await readFile(process.env.WELCOME_MODEL_CONFIG,'utf8'));
const location=config.socketPath;
if(!/^\/run\/brai-welcome-model-[a-z0-9-]+\/model\.sock$/.test(location))throw Error('WELCOME_MODEL_SOCKET');
if(config.mode==='socket')throw Error('WELCOME_MODEL_CONFIG');
const model=await welcomeModel(config);
const operations=new Map([['/catalog',model.catalog],['/turn',model.respond],['/voice',model.prepareSpeech],['/topic',model.suggestTopic]]);
await mkdir(config.home+'/.codex',{recursive:true,mode:0o700});
let previous=Promise.resolve();
const server=createServer(async(req,res)=>{
 try{
  const operation=operations.get(req.url);
  if(req.method!=='POST'||!operation){res.writeHead(404).end();return;}
  const input=await readModelMessage(req);
  const execute=previous.then(()=>operation(input));
  previous=execute.then(()=>{},()=>{});
  const result=await execute;
  res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(result));
 }catch{
  res.writeHead(503,{'content-type':'application/json'}).end('{"error":"WELCOME_MODEL_UNAVAILABLE"}');
 }
});
await new Promise((resolve,reject)=>server.once('error',reject).listen(location,resolve));
await chmod(location,0o660);
