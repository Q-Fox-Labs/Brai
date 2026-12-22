// ABOUTME: Читает статьи, опубликованные для Welcome, из принятого локального каталога.
// ABOUTME: Модель получает подходящие отрывки без закрытых карточек и данных установки.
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
 const matches=articles.flatMap(article=>{
  const label=terms(article.title+' '+article.brief);
  return (article.detail||article.brief).split(/\n\s*\n/u).filter(Boolean).map(paragraph=>{
   const words=terms(paragraph);
   const score=tokens.reduce((total,word)=>total+2*Number(label.has(word))+Number(words.has(word)),0);
   return {id:article.id,title:article.title,summary:article.brief,paragraph,score};
  });
 }).filter(match=>match.score>0).sort((a,b)=>b.score-a.score);
 const selected=new Map();
 for(const {id,title,summary,paragraph} of matches){
  if(!selected.has(id))selected.set(id,{title,summary:summary.slice(0,450),excerpt:paragraph.slice(0,950)});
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

/** Даёт модели обзор всей открытой справки даже при отсутствии точных совпадений. */
export function welcomeContext(articles, query, context) {
 const overview=articles.map(({title,brief})=>({title,summary:brief.trim().split(/\r?\n/,1)[0].slice(0,450)}));
 return {overview,details:selectWelcomeFacts(articles,query,context)};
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
  const {articles}=await readPublic(join(root,pointer.welcomeFile));
  if(!Array.isArray(articles))return empty;
  return welcomeContext(articles,query,context);
 }catch{return empty;}
}

/** Совместимый интерфейс проверки чтения статей от имени службы модели. */
export async function welcomeFacts(root, query) {
 return (await welcomeKnowledge(root, query)).details;
}
