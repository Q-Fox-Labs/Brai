// ABOUTME: Проверяет открытие установленного состояния Agent при занятой записи SQLite.
// ABOUTME: Две независимые сессии работают только с одноразовым файлом без данных пользователя.
import {createHash} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

export const readStateScenario="agent:read-state:parallel-open";

/** Контроль до и после конфликта отличает блокировку записи от неисправности стенда. */
export async function checkAgentReadState(entry:Buffer) {
 const sha256=createHash("sha256").update(entry).digest("hex");
 if(sha256!=="7acf505a25673feaf33eb186d62eb5efddfe8bb35ab46402514f8047f2a6ad90")return null;
 // Открытие не вызывает read/mark. Не загружаем из пакета их зависимости и схемы.
 const source=entry.toString().replace("import { limits, validateReadState } from '../contracts/index.mjs';","");
 const {openReadState}=await import("data:text/javascript;base64,"+Buffer.from(source).toString("base64"));
 const {DatabaseSync}=await import("node:sqlite");
 const dir=await mkdtemp(join(tmpdir(),"bug-hunt-read-"));
 try {
  const path=join(dir,"state.db");
  await (await openReadState(path)).close();
  const writer=new DatabaseSync(path);
  let locked=false;
  try {
   writer.exec("BEGIN IMMEDIATE");
   try {await (await openReadState(path)).close();}
   catch (err) {
    const failure=err as {code?:string;errcode?:number};
    if(failure.code!=="ERR_SQLITE_ERROR" || failure.errcode!==5)throw err;
    locked=true;
   } finally {writer.exec("ROLLBACK");}
  } finally {writer.close();}
  await (await openReadState(path)).close();
  if(!locked)return null;
  return {verdict:"confirmed" as const,
   description:"Пока одна сессия SQLite удерживает запись, открытие состояния Agent во второй завершается ошибкой database is locked. Без блокировки файл открывается.",
   fact:JSON.stringify({sha256,synthetic:true,operation:"openReadState",before:"ok",writer:"BEGIN IMMEDIATE",reader:"SQLITE_BUSY",after:"ok"})};
 } finally {await rm(dir,{recursive:true,force:true});}
}
