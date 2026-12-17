// ABOUTME: Читает актуальные версии и проверенные квитанции, переданные оператором установки.
// ABOUTME: Отчёт, модель и stdin worker не могут заменить этот источник.
import {closeSync,constants,fstatSync,openSync,readFileSync} from "node:fs";
import {replayTaskTrace} from "./task-replay.js";
import type {CurrentCheck} from "./apply-current-check.js";
import type {InstalledVersions} from "./current-review.js";

export function currentAuthority():{installation:InstalledVersions;checks:CurrentCheck[]}|null {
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
