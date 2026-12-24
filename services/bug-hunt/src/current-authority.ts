// ABOUTME: Читает актуальные версии и проверенные квитанции, переданные оператором установки.
// ABOUTME: Отчёт, модель и stdin worker не могут заменить этот источник.
import {closeSync,constants,fstatSync,openSync,readFileSync} from "node:fs";
import {replayTaskTrace} from "./task-replay.js";
import type {CurrentCheck} from "./apply-current-check.js";
import type {InstalledVersions} from "./current-review.js";

const releaseWorker="/etc/brai-release-bug-hunt-investigator/worker.json";
const devWorker="/etc/brai-dev/bug-hunt/investigator/worker.json";

export function releaseInventory(raw:unknown):InstalledVersions {
 if(!raw || typeof raw!=="object" || Array.isArray(raw))throw Error("CURRENT_AUTHORITY_INVALID");
 const doc=raw as Record<string,unknown>;
 const components=doc.components;
 if(doc.environment!=="RELEASE" || !components || typeof components!=="object" || Array.isArray(components) ||
    !Object.hasOwn(components,"bug-hunt") || Object.keys(doc).some(k=>k!=="environment" && k!=="components") ||
    Object.entries(components).some(([name,sha])=>!/^[-a-z0-9]+$/.test(name) || typeof sha!=="string" || !/^[a-f0-9]{40}$/.test(sha)))
  throw Error("CURRENT_AUTHORITY_INVALID");
 return {environment:"RELEASE",components:components as Record<string,string>};
}

// RELEASE получает анонимный файл только на время запуска. В нём нет
// проверок и путей DEV. Не принимаем версии из задания или аргументов модели.
export function currentAuthority(configPath:string,descriptor?:string):{installation:InstalledVersions;checks:CurrentCheck[]}|null {
 if(configPath===releaseWorker){
  if(!descriptor || !/^[1-9][0-9]*$/.test(descriptor))throw Error("MISSING_ACCEPTED_INSTALLATION");
  const fd=Number(descriptor);
  if(!Number.isSafeInteger(fd) || fd<3)throw Error("CURRENT_AUTHORITY_INVALID");
  const stat=fstatSync(fd);
  if(!stat.isFile() || stat.uid!==0 || stat.nlink!==0 || (stat.mode&0o777)!==0o400)throw Error("CURRENT_AUTHORITY_INVALID");
  try {
   return {installation:releaseInventory(JSON.parse(readFileSync(fd,"utf8"))),checks:[]};
  } finally {closeSync(fd);}
 }
 if(configPath!==devWorker || descriptor!==undefined)throw Error("CURRENT_AUTHORITY_INVALID");
 let file:number;
 try {
  file=openSync("/var/lib/brai-dev/bug-hunt-investigator/current-review/authority.json",constants.O_RDONLY|constants.O_NOFOLLOW);
 } catch(error) {
  if((error as NodeJS.ErrnoException).code==="ENOENT")return null;
  throw error;
 }
 try {
  const stat=fstatSync(file);
  if(!stat.isFile()||stat.uid!==0||(stat.mode&0o027)!==0)throw Error("CURRENT_AUTHORITY_INVALID");
  const data=JSON.parse(readFileSync(file,"utf8"));
  if(data?.installation?.environment!=="DEV"||!data.installation.components||!Array.isArray(data.checks))throw Error("CURRENT_AUTHORITY_INVALID");
  // Прочитанный файл защищён так же, как опись установки. От stdin принимаем только выбор проверки.
  data.checks=data.checks.map((entry:Parameters<typeof replayTaskTrace>[0])=>
   Object.hasOwn(entry,"trace")?replayTaskTrace(entry):entry);
  return data;
 } finally {closeSync(file);}
}
