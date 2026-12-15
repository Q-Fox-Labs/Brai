// ABOUTME: Проверяет установленные сценарии один раз на версию и относит вывод к проверенным входам.
// ABOUTME: Состав плана и заголовок не заменяют привязку к исходной заявке и принятому пакету.
import {randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {Observation} from "./contracts.js";
import {applyCurrentCheck,type CurrentCheck} from "./apply-current-check.js";
import type {InstalledVersions,ReviewHints,ReviewSet} from "./current-review.js";
import type {CallTool} from "./investigation-batch.js";
import {reportTarget} from "./projection.js";

const voice="hermes:telegram:prepared-voice-join";
type Scenario=typeof voice;
type Receipt={verdict:"fixed"|"confirmed";description:string;fact:string};
type Probe=(scenario:Scenario,installation:InstalledVersions)=>Promise<Receipt | null>;

/** Определяет проверяемое утверждение внутри сервиса, без передачи текста в план. */
export function functionalScenario(o:Observation):Scenario|undefined {
 if(o.component_id!=="hermes"||reportTarget(o)!=="DEV"||o.error_code!=="TypeError")return;
 if(!/^Отправить голосовое(?: сообщение)? без подписи в Telegram[.]?$/iu.test(o.operation.trim())||
    /\b(?:RELEASE|PROD)\b/iu.test([o.operation,o.observed,o.expected,o.title,o.steps,o.diagnostic_text].join(" "))||
    !/^DEV Telegram(?:: обработка голосового сообщения прерывается в run_inbound)?$/iu.test(o.title.trim())||
    (o.steps?.trim()&&!/^Расшифровка готова[.]?$/iu.test(o.steps.trim()))||o.diagnostic_text?.trim()||
    !/^(?:Вместо ответа общее предупреждение[.] В журнале )?gateway\/run_inbound\.py:\d+ TypeError: sequence item 0: expected str instance, NoneType found[.]?$/u.test(o.observed.trim())||
    !/^текст распознанной речи передан агенту[.]?$/iu.test(o.expected.trim()))return;
 return voice;
}

// В изолированном Python запускается только текст одной из двух проверенных реализаций.
// Никакие импорты, декораторы или другие части пакета Hermes не выполняются.
const voiceFixture=`
import ast, asyncio, hashlib, json, sys, types
with open(sys.argv[1]+"/services/hermes/identity/native.patch","rb") as stream:
    patch=hashlib.sha256(stream.read()).hexdigest()
if patch!="6f4471b53ee0a7442992655ef69e673ed29e3e7e0e9cd92dc9085b7022f13635":
    raise ValueError("UNQUALIFIED_INBOUND_CALLER")
with open(sys.argv[1]+"/services/hermes/files/native.py",encoding="utf-8") as stream:
    data=stream.read()
[method]=[m for m in ast.parse(data).body if isinstance(m,ast.AsyncFunctionDef) and m.name=="transcribe_voice_once"]
source=ast.get_source_segment(data,method)
digest=hashlib.sha256(source.encode()).hexdigest()
if digest not in ("c9cbcad478aee4ed468960c1fb16d924af4746f8de53e1c529b69dc4bfe1225f",
                  "71ecb0368c6571dc399151a92f275a78e18d783940f89c1be511956e8a1ede5b"):
    raise ValueError("UNQUALIFIED_VOICE_IMPLEMENTATION")
scope={}
exec(source,scope)
event=types.SimpleNamespace(_brai_voice_operations={"clip":"op"},_brai_voice_texts={"op":"test"})
echo,agent=asyncio.run(scope["transcribe_voice_once"](event,"clip",None))
if echo!="test" or agent not in (None,'"test"'):
    raise ValueError("UNEXPECTED_TRANSCRIPTION")
try:
    " ".join([agent])
    verdict="fixed"
except TypeError:
    verdict="confirmed"
print(json.dumps(dict(verdict=verdict,sha256=digest,patch=patch)))
`;

/** Путь к пакету берётся только из файла оператора установки. */
export async function installedProbe(scenario:Scenario,installed:InstalledVersions):Promise<Receipt|null>{
 const path=installed.payloads?.hermes;
 if(scenario!==voice||installed.environment!=="DEV"||!path||!/^\/opt\/brai-components\/dev\/hermes\/[a-f0-9]{64}$/.test(path))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-S","-B","-c",voiceFixture,path],{env:{}});
 const {verdict,sha256,patch}=JSON.parse(stdout);
 if(!["confirmed","fixed"].includes(verdict)||!/^[0-9a-f]{64}$/.test(sha256))throw Error("INVALID_PROBE_RESULT");
 return {verdict,description:verdict==="fixed"?"Готовая расшифровка голосового сообщения без подписи передаётся агенту строкой.":
  "Вместо текста для агента возвращается None. Соединение строк вызвало TypeError.",
  fact:JSON.stringify({scenario,sha256,patch,operation:"transcribe_voice_once",synthetic:true,caption:false,transcribed_again:false,join:verdict==="fixed"?"string":"TypeError"})};
}

/** Переиспользует один запуск, разделяя доказательства разных владельцев. */
export async function executeFunctionalReviews(call:CallTool,sets:ReviewSet[],installed:InstalledVersions,probe:Probe=installedProbe) {
 const groups=new Map<string,{scenario:Scenario;component:string;commit:string;covered:CurrentCheck["covered"]}>();
 const seen=new Set<string>();
 let failed=0;
 for(const set of sets){
  if(set.target!==installed.environment||set.target!=="DEV"||!set.current_commit||
      set.current_commit!==installed.components[set.component])continue;
  for(const m of set.members){
   if(!m.scenario||seen.has(m.id))continue;
   seen.add(m.id);
   try {
    const row=await call("get",{case_id:m.id,limit:1});
    const hints=(row.hints as {review:ReviewHints}).review;
    const c=row.case as {id:string;component_id:string;revision:number;review_state:string};
    const finding=row.investigation as {state:string;prior_provisional_id?:string;id?:string;applicability:string;result?:CurrentCheck["result"]};
    if(c.id!==m.id||c.revision!==m.revision||c.component_id!==set.component||c.review_state==="archived"||
       hints.binding!==m.binding||hints.scenario!==voice||hints.target!==set.target||set.component!=="hermes"||!hints.owner_scope)continue;
    const own=finding.applicability==="exact"?finding.prior_provisional_id:finding.id;
    if(finding.state==="processed"){
     if(!own||own!==m.previous_investigation_id||m.installed_at!==hints.installed_at)continue;
     if(finding.applicability==="investigated"){
      if(finding.result?.verdict==="superseded"||(!m.installed_at&&finding.result?.verdict!=="insufficient_evidence"&&finding.result?.scope.commit_sha===set.current_commit))continue;
     }else if(finding.applicability!=="exact"||finding.result?.scope.commit_sha===set.current_commit)continue;
    }else if(!["pending","failed"].includes(finding.state))continue;
    const key=JSON.stringify([hints.owner_scope,hints.scenario,hints.excluded?m.id:null]);
    const group=groups.get(key)??{scenario:hints.scenario,component:set.component,commit:set.current_commit,covered:[]};
    group.covered.push({id:m.id,revision:m.revision,binding:m.binding,...(finding.state==="processed"?{previous_investigation_id:own}:{})});
    groups.set(key,group);
   } catch {failed++;}
  }
 }
 const probes=new Map<Scenario,Promise<Receipt|null>>();
 let completed=0,checked=0;
 const executed=new Set<Scenario>();
 for(const group of groups.values()){
  try {
   if(!probes.has(group.scenario))probes.set(group.scenario,probe(group.scenario,installed));
   const proof=await probes.get(group.scenario);
   if(!proof){failed++;continue;}
   executed.add(group.scenario);
   const {covered,component,commit}=group;
   const result=await applyCurrentCheck(call,{check_id:randomUUID(),component,commit_sha:commit,environment:"DEV",covered,
    result:{verdict:proof.verdict,description:proof.description,scope:{commit_sha:commit},
     evidence:[{source:group.scenario,observed_at:new Date().toISOString(),fact:proof.fact}]}},installed);
   completed+=result.completed;
   checked++;
  } catch {failed++;}
 }
 return {executed:executed.size,checked,completed,failed};
}

/** Итог одного окна регистрации. Оставшиеся заявки считаются поимённо, без суммирования попыток. */
export function cycleSummary(before:ReviewSet[],after:ReviewSet[],installed:InstalledVersions,probes:number,failed:number) {
 const planned=new Set(before.flatMap(set=>set.members.map(member=>member.id)));
 const remaining=new Set<string>();
 let location=0,component=0,scenario=0,ambiguous=0;
 for(const set of after)for(const member of set.members){
  if(!planned.has(member.id)||remaining.has(member.id))continue;
  remaining.add(member.id);
  if(set.target==="mixed"||set.target==="unspecified")ambiguous++;
  else if(set.target!==installed.environment)location++;
  else if(!set.current_commit)component++;
  else scenario++;
 }
 return {planned:planned.size,groups:before.length,remaining:remaining.size,completed:planned.size-remaining.size,
  failed,probes,location,component,scenario,ambiguous};
}
