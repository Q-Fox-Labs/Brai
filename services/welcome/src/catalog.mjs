// ABOUTME: Читает статьи, опубликованные для Welcome, из принятого локального каталога.
// ABOUTME: Модель получает подходящие отрывки без закрытых карточек и данных установки.
import {constants} from 'node:fs';
import {lstat,open} from 'node:fs/promises';
import {dirname,isAbsolute,join,normalize} from 'node:path';

const terms = text => new Set(text.toLowerCase().replaceAll('ё','е').replace(/(?<![а-я])бра(?:й|и|я|е|ю|ем)(?![а-я])/gu,'brai').match(/[\p{L}\p{N}]{4,}/gu) ?? []);

export function selectWelcomeFacts(articles, query) {
 const tokens=terms(query);
 const matches=articles.flatMap(article=>{
  const label=terms(article.title+' '+article.brief);
  return (article.detail||article.brief).split(/\n\s*\n/u).filter(Boolean).map(paragraph=>{
   const words=terms(paragraph);
   const score=[...tokens].reduce((total,word)=>total+2*Number(label.has(word))+Number(words.has(word)),0);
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

export async function welcomeFacts(root, query) {
 if(typeof root!=='string'||!isAbsolute(root)||normalize(root)!==root)return [];
 try{
  for(let path=root;;path=dirname(path)){
   const info=await lstat(path);
   if(!info.isDirectory()||info.uid!==0||(info.mode&0o022))throw Error('WELCOME_CATALOG_UNPROTECTED');
   if(path==='/')break;
  }
  const pointer=await readPublic(join(root,'current.json'));
  if(!/^welcome-[0-9a-f]{64}\.json$/.test(pointer.welcomeFile))return [];
  const {articles}=await readPublic(join(root,pointer.welcomeFile));
  if(!Array.isArray(articles))return [];
  return selectWelcomeFacts(articles,query);
 }catch{return [];}
}
