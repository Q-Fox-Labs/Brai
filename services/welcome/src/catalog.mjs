// ABOUTME: Даёт Welcome обзор опубликованной справки и перечень действий.
// ABOUTME: Подбирает подробности к вопросу, не предоставляя инструментов исполнения.
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {dirname,isAbsolute,join,normalize} from 'node:path';

const terms = text => new Set(text.toLowerCase().replaceAll('ё','е').replace(/(?<![а-я])бра(?:й|и|я|е|ю|ем)(?![а-я])/gu,'brai').match(/[\p{L}\p{N}]{4,}/gu) ?? []);

// Слова просьбы о пояснении часто совпадают с примерами реплик в самих статьях.
const prompts=new Set('давай давайте объясни объясните поясни поясните расскажи расскажите рассказать подробнее пример примеры например дальше продолжай продолжи'.split(' '));
const filler=new Set('а ну так пожалуйста тогда еще именно просто можно можешь можете не что ли ты вы мне это с на и'.split(' '));

function clarification(text){
 const words=text.toLowerCase().replaceAll('ё','е').match(/[\p{L}\p{N}]+/gu)??[];
 return words.some(word=>prompts.has(word))&&words.every(word=>prompts.has(word)||filler.has(word));
}

/** Подбирает подробности к теме последнего содержательного вопроса посетителя. */
export function selectWelcomeFacts(articles, query, context=[]) {
 for(let i=context.length-1;i>=0&&clarification(query);i--){
  const input=context[i].input;
  if(input?.trimStart().startsWith('/start'))break;
  if(input)query=input;
 }
 const tokens=[...terms(query)].filter(word=>!prompts.has(word)&&!filler.has(word));
 const ids=new Set(query.toLowerCase().match(/[a-z][a-z0-9._-]*[a-z0-9]/gu)??[]);
 for(const [,id] of query.matchAll(/(?:действи[еяюй]|номер|id|№|#)\s*[:№#]?\s*(\d+)\b/giu))ids.add(id);
 if(/^\d+$/u.test(query.trim()))ids.add(query.trim());
 const matches=articles.flatMap(article=>{
  const exact=ids.has(String(article.id))||query.trim().toLowerCase()===article.title.toLowerCase();
  if(exact)return [{article,paragraph:article.detail||article.brief,score:Infinity}];
  const label=terms(article.title+' '+article.brief);
  return (article.detail||article.brief).split(/\n\s*\n/u).filter(Boolean).map(paragraph=>{
   const words=terms(paragraph);
   const score=tokens.reduce((total,word)=>total+2*Number(label.has(word))+Number(words.has(word)),0);
   return {article,paragraph,score};
  });
 }).filter(match=>match.score>0).sort((a,b)=>b.score-a.score);
 const selected=new Map();
 for(const {article,paragraph} of matches){
  const {id,title,brief,detail,...facts}=article;
  if(!selected.has(id))selected.set(id,{...facts,id,title,summary:brief.slice(0,450),
   excerpt:article.kind ? detail||brief : paragraph.slice(0,950)});
  if(selected.size===2)break;
 }
 return [...selected.values()];
}

async function readPublic(path) {
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{
  const info=await file.stat();
  if(!info.isFile()||info.uid!==0||(info.mode&0o022))throw Error('WELCOME_CATALOG_UNPROTECTED');
  return JSON.parse(await file.readFile('utf8'));
 }finally{await file.close();}
}

// Передаём только поля контракта. Команды и права задаёт сам Welcome.
function description(row){
 const {id,kind,title,status,minimumAccess,brief,detail,requires,optional,channels,tools,related,condition,start,end}=row;
 return {id,kind,title,status,minimumAccess,brief,detail,requires,optional,channels,tools,related,condition,start,end};
}

/** Все заголовки доступны без совпадений. Полные тексты подбираются отдельно. */
export function welcomeContext(articles, query, context, actions=[]) {
 // В снимках прежней версии могли сохраниться временные подписи вложений Notion.
 const records=articles.map(row=>{
  if(row.kind)return description(row);
  const clean=value=>value?.replace(/https?:\/\/[^\s<>"]*[?&](?:x-amz-|x-goog-|signature=|access_token=)[^\s<>"]*/giu,'[временная ссылка]');
  return description({id:row.id,title:clean(row.title),brief:clean(row.brief),detail:clean(row.detail)});
 });
 const overview=records.map(({id,kind,title,brief,status,minimumAccess,requires,start,end})=>({
  ...(kind?{id,kind,status,minimumAccess,requires,start,end}:{}),
  title,summary:brief.trim().split(/\r?\n/,1)[0].slice(0,450)
 }));
 const sections=new Map();
 const steps=actions.map(({id,title,section,detail})=>{
  if(!sections.has(section))sections.set(section,[]);
  sections.get(section).push(id+' '+title);
  return {id,kind:'action',title,brief:section,detail};
 });
 const details=selectWelcomeFacts(records,query,context);
 if(!steps.length)return {overview,details};
 const actionIndex=[...sections].map(([name,lines])=>'['+name+']\n'+lines.join('\n')).join('\n\n');
 return {overview,details,actionIndex,actionDetails:selectWelcomeFacts(steps,query,context)};
}

/** Загружает единую версию публичных статей. При ошибке остаётся встроенная справка. */
export async function welcomeKnowledge(root, query, context=[]) {
 const empty={overview:[],details:[]};
 if(typeof root!=='string'||!isAbsolute(root)||normalize(root)!==root)return empty;
 try{
  for(let path=root;;path=dirname(path)){
   const info=await lstat(path);
   if(!info.isDirectory()||info.uid!==0||(info.mode&0o022))throw Error('WELCOME_CATALOG_UNPROTECTED');
   if(path==='/')break;
  }
  const pointer=await readPublic(join(root,'current.json'));
  if(!/^welcome-[0-9a-f]{64}\.json$/.test(pointer.welcomeFile))return empty;
  const {articles,actions}=await readPublic(join(root,pointer.welcomeFile));
  if(!Array.isArray(articles))return empty;
  return welcomeContext(articles,query,context,actions);
 }catch{return empty;}
}

/** Совместимый интерфейс проверки чтения статей от имени службы модели. */
export async function welcomeFacts(root, query) {
 return (await welcomeKnowledge(root, query)).details;
}
