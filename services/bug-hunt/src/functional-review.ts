// ABOUTME: Проверяет установленные сценарии один раз на версию и относит вывод к проверенным входам.
// ABOUTME: Состав плана и заголовок не заменяют привязку к исходной заявке и принятому пакету.
import {syntheticCase,generationCase,rebindCase,operatorCase,operatorCases,operatorReplay} from "./operator-replay.js";
import {webBuild,preparedWeb,webCase,replayWeb,webResult,type WebCase} from "./web-replay.js";
import {releaseScenario,switchComponent,acceptedSwitch,type ReleaseScenario} from "./release-probe.js";
import {readFile} from "node:fs/promises";
import {createHash,randomUUID} from "node:crypto";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import type {Observation} from "./contracts.js";
import {applyCurrentCheck,legacyConfirmation,reviewEvidence,remainingEvidence,type CurrentCheck} from "./apply-current-check.js";
import type {InstalledVersions,ReviewHints,ReviewSet} from "./current-review.js";
import {snapshotQueue,type CallTool} from "./investigation-batch.js";
import {reportTarget,reviewLocation} from "./projection.js";

import {admission,needsPlatform,platformRevision,checkOverlay,matchesOverlay,platformOverlay} from "./hermes-platform-probe.js";
import {rollbackScenario,checkRollback,mixedJournal,dependencyScenario,checkDependencies,scenarioTool,checkMixedJournal} from "./operator-probe.js";
import {checkAgentReadState,readStateScenario} from "./agent-read-probe.js";

import {telegramRevision,checkTelegramInputs,delayedSnapshot,duplicateRecovery,savedCommands} from "./telegram-input-probe.js";

const voice="hermes:telegram:prepared-voice-join";
const readFailure="dialogues:mcp:readonly-unknown-outcome";
const telegramScenarios={[delayedSnapshot]:"hermes",[duplicateRecovery]:"hermes",[savedCommands]:"hermes"} as const;
const components={[webBuild]:"web",...operatorCases,[rollbackScenario]:"unknown",...telegramScenarios,[admission]:"hermes",[dependencyScenario]:"hermes",[platformOverlay]:"hermes",[mixedJournal]:"agent",[readStateScenario]:"agent",[voice]:"hermes",[readFailure]:"dialogues"} as const;
type Scenario=keyof typeof components|ReleaseScenario|WebCase;
function registered(s:string):s is Scenario {return webCase(s)||Object.hasOwn(components,s)||!!switchComponent(s);}
function applies(s:Scenario,c:string){
 if(webCase(s))return c==="web";
 if(Object.hasOwn(components,s))return components[s as keyof typeof components]===c;
 return switchComponent(s)===c;
}
function scenarioForComponent(component:string,source:unknown):source is Scenario {
 return typeof source==="string" && registered(source) && applies(source,component);
}
/** Только ранее проверенный материал из запечатанного расследования этой ревизии. */
export function reviewedScenario(component:string,source:unknown):Scenario|undefined {
 if(scenarioForComponent(component,source))return source;
 if(component==="web" && source==="functional-check:dev:web-build")return webBuild;
 if(component==="hermes"){
  if(source==="functional-check:dev:recovery-duplicate")return duplicateRecovery;
  if(source==="functional-check:dev:saved-commands")return savedCommands;
  if(source==="functional-check:dev:snapshot-delayed")return delayedSnapshot;
 }
 if(component==="agent" && source==="functional-check:dev:agent-read-state")return readStateScenario;
 if(component==="agent" && source==="functional-check:dev:mixed-ordinary")return mixedJournal;
}
type Receipt={observed_at?:string;verdict:"fixed"|"confirmed"|"expected_behavior";description:string;fact:string};
type Probe=(scenario:Scenario,installation:InstalledVersions)=>Promise<Receipt | null>;

/** Определяет проверяемое утверждение внутри сервиса, без передачи текста в план. */
export function functionalScenario(o:Observation):Scenario|undefined {
 // Воспроизводятся только заявленные условия локальной проверки оператора.
 if(!o.deployment_revision && !o.component_version && !o.commit_sha && !o.steps && !o.run_id &&
    !o.conversation_ref && !o.evidence_artifact_ids?.length && !reviewLocation(o) && reportTarget(o)==="unspecified"){
  const note=o.diagnostic_text?.trim();
  if(o.component_id==="server-verification" && !note && o.error_code==="NODE_OWNER_GENERATION_RACE" &&
     o.operation.trim()==="Синтетическая независимая проверка Node runtime при смене accepted" &&
     o.expected.trim()==="Проверка отклоняется, если owner подтвердил другое поколение, чем использованное для чтения манифеста." &&
     o.observed.trim()==="На синтетических данных owner подтвердил одно поколение, а следующая проверка прочитала другое и вернула успех.")return generationCase;
  if(o.component_id==="admin" && o.error_code==="RELEASE_MEMOS_REBIND_PROBE_SKIPPED" &&
     (!note || /^Воспроизведено на синтетических зависимостях: два теста не проходят на текущем коде и проходят на черновом изменении[.] Черновик ещё не проверен в реальном NATS[/]rollback и не установлен[.]$/u.test(note)) &&
     o.operation.trim()==="Анализ release_memos_runtime.rebind_embeddings после сбоя probe" &&
     o.expected.trim()==="Повтор после неизвестного или неудачного исхода подтверждает работу модели до сообщения об успехе." &&
     o.observed.trim()==="Если первый вызов пересоздал адаптер и затем probe завершился ошибкой, второй видит актуальный namespace и возвращает False без повторной пробы модели.")return rebindCase;
 }
 if((o.component_id??"unknown")==="unknown" && o.error_code==="DIALOGUES_PREVIOUS_OWNER_REQUIRED" &&
    o.operation.trim()==="Штатный brai-dev rollback на предыдущую принятую версию после установки только Hermes" &&
    o.expected.trim()==="Возвращается предшествующий Hermes, версии сопутствующих компонентов сохраняются" &&
    o.title.trim()==="Обратный переход после выпуска только Hermes требует отсутствующий план Диалогов" &&
    o.observed.trim()==="Оператор отклонил проверенную цель предыдущего выпуска с DIALOGUES_PREVIOUS_OWNER_REQUIRED до записи плана переключения. После отказа действующий releaseId остался прежним." &&
    !o.steps?.trim() && !o.diagnostic_text?.trim() && !o.evidence_artifact_ids?.length)return rollbackScenario;
 const release=releaseScenario(o);
 if(release)return release;
 if(matchesOverlay(o))return platformOverlay;
 if(o.component_id==="hermes" && reportTarget(o)==="DEV" &&
    !/\b(?:RELEASE|PROD)\b/iu.test([o.observed,o.expected,o.title,o.steps,o.diagnostic_text].join(" "))){
  if(!o.steps?.trim() && !o.diagnostic_text?.trim() && !o.evidence_artifact_ids?.length){
  if(o.operation==="Mirror.snapshot после native postflight" && o.error_code==="INGRESS_CAPTURE_UNAVAILABLE" &&
     o.observed==="Снимок удалён до вызова отложенного обработчика" &&
     o.expected==="Снимок доступен обработчику и удаляется после завершения")return delayedSnapshot;
  if(o.operation==="pump после перезапуска с native_duplicate" && o.error_code==="native_duplicate" &&
     o.observed==="Вход captured, профиль native_duplicate, сверки квитанции нет" &&
     o.expected==="Перед повтором проверяется квитанция исполнителя")return duplicateRecovery;
  if(o.operation==="pump сохранённых /commands и /help" && o.error_code==="Another conversation is active" &&
     o.observed==="Вторая команда осталась в handing_off" &&
     o.expected==="Обе команды исполняются последовательно")return savedCommands;
  if(o.error_code==="Shared dependency binding changed" &&
     /^Переход DEV на роли отклоняет прежний marker общих зависимостей$/u.test(o.title.trim()) &&
     /^Rollout [a-f0-9-]{36} failed start\/hermes[.] HERMES_DEV_SWITCH_DIAGNOSTIC: reconcile -> kernel -> qualify_software -> check_shared_dependencies line \d+[.] Новый dependency_paths добавляет toolStore к прежнему runtime с историческим marker, где закреплены только python\/sitePackages[.]$/u.test(o.observed.trim()) &&
     /^Прежнее принятое окружение проверяется по собственному точному контракту, затем устанавливается новое[.]?$/u.test(o.expected.trim()) &&
     /^Повторный штатный release после подготовки полного native admission$/u.test(o.operation.trim()))return dependencyScenario;
  if(o.error_code==="IDENTITY_NATIVE_NEW_ADMISSION_REQUIRED" &&
     /^[a-f0-9]{40}$/.test(o.commit_sha??"") && (!o.deployment_revision || o.deployment_revision==="DEV@"+o.commit_sha) &&
     /^Выпуск ролей DEV остановлен из-за отсутствия native admission Hermes$/u.test(o.title.trim()) &&
     /^Rollout [a-f0-9-]{36} failed, phase=start, component=hermes, code=CODEWORKS_EXTERNAL_COMMAND_FAILED[.] Штатная HERMES_DEV_SWITCH_DIAGNOSTIC: adopt-adapter -> native-source -> IDENTITY_NATIVE_NEW_ADMISSION_REQUIRED[.] Auth и web уже перезапущены; Hermes не переключён[.]$/u.test(o.observed.trim()) &&
     /^Hermes переключается на принятый новый компонент после подготовки SDK[.]?$/u.test(o.expected.trim()) &&
     /^Штатный (?:Codeworks )?release принятой версии ролей пользователя$/u.test(o.operation.trim()))return admission;
  }
 }
 if(o.component_id==="agent" && reportTarget(o)==="DEV" && !o.steps?.trim() && !o.diagnostic_text?.trim() &&
    !/\b(?:PROD|RELEASE)\b/iu.test([o.title,o.operation,o.expected,o.observed].join(" "))){
  if(/^python3 -B -m unittest (?:-v )?test_mixed_ordinary(?:[.]py)?$/u.test(o.operation.trim()) &&
     o.error_code==="UNPROTECTED_FILE" && o.observed.trim()==="umask 0002: compose.json UNPROTECTED_FILE" &&
     o.expected.trim()==="umask 0002: test_mixed_ordinary OK")return mixedJournal;
  if(o.error_code==="ERR_SQLITE_ERROR" && o.operation.trim()==="openReadState" &&
     o.observed.trim()==="BEGIN IMMEDIATE: database is locked" && o.expected.trim()==="openReadState: OK")return readStateScenario;
 }
 if(o.component_id==="dialogues" && !/\b(?:PROD|RELEASE)\b/u.test([o.title,o.operation,o.observed,o.expected,o.steps,o.diagnostic_text].join(" ")) &&
    /^dialogues_exchange (?:action=)?(?:snapshot|read|page|history)$/u.test(o.operation.trim()) &&
    /^Исход записи не подтверждён(?:[.] Сначала прочитайте актуальный ход, сообщение по исходному ID либо версию саммари[.] Повтор при неизвестном исходе не выполнялся[.])?$/u.test(o.observed.trim()) &&
    /(?:состояни|сообщени|текст|истори|хода|страниц)/iu.test(o.expected) && !/запис/iu.test(o.expected))return readFailure;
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

/** Воспроизведение на принятых байтах переходника. Реальных сообщений и обращений к сети нет. */
export async function checkReadonlyFailure(entry:Buffer,recovery:Buffer):Promise<Receipt|null>{
 const sha256=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
 const hashes=[sha256(entry),sha256(recovery)];
 if(hashes[0]!=="95c392435ba5544e52b0adff4a8045f144cd5406315fa07c783720f5d26ada40" ||
    hashes[1]!=="85ffa565c22ebe631463bbbaa3700d174b54b5bd411c9f516662a23ce92b0c7f")return null;
 // Загрузка только проверенных байтов, без повторного разрешения пути или импортов из пакета.
 const {callWithRecovery}=await import("data:text/javascript;base64,"+recovery.toString("base64"));
 const unexpected=()=>{throw Error("DIALOGUES_UNEXPECTED_RETRY");};
 const read=await callWithRecovery("dialogues_exchange",async()=>({action:"snapshot"}),unexpected,unexpected,()=>false);
 if(read.action!=="snapshot")return null;
 let retried=false;
 const retry=()=>{retried=true;};
 const failure=await callWithRecovery("dialogues_exchange",async()=>{throw Error("HTTP 503");},retry,retry,()=>false);
 if(retried || !failure.isError || !failure.content?.[0]?.text?.includes("Исход записи не подтверждён"))return null;
 return {verdict:"confirmed",description:"Переходник Диалогов принимает только имя инструмента и теряет вид операции. При сбое чтения он ошибочно сообщает о неподтверждённой записи.",
  fact:JSON.stringify({operation:"dialogues_exchange",action:"snapshot",control:"ok",synthetic:true,status:503,
   response:"Исход записи не подтверждён",retried,sha256:hashes})};
}

async function telegramChecks(installed:InstalledVersions) {
 const path=installed.payloads?.hermes;
 if(installed.environment!=="DEV" || !path || !/^\/opt\/brai-components\/dev\/hermes\/[a-f0-9]{64}$/.test(path))return null;
 const root=path+"/services/hermes/identity/";
 return checkTelegramInputs(await readFile(root+"ordinary_admission.py"),await readFile(root+"durable_inputs.py"));
}
function telegramScenario(s:Scenario):s is keyof typeof telegramScenarios {
 return Object.hasOwn(telegramScenarios,s);
}

/** Путь к пакету берётся только из файла оператора установки. */
export async function installedProbe(scenario:Scenario,installed:InstalledVersions):Promise<Receipt|null>{
 if(scenario===webBuild)return preparedWeb(installed);
 if(operatorCase(scenario))return operatorReplay(scenario,installed);
 if(webCase(scenario))return webResult(scenario,installed,await replayWeb(installed));
 const switched=switchComponent(scenario);
 if(switched)return acceptedSwitch(installed,switched);
 if(scenario===rollbackScenario)return checkRollback(installed);
 if(telegramScenario(scenario))return (await telegramChecks(installed))?.[scenario]??null;
 if(scenario===mixedJournal)return checkMixedJournal(installed);
 if(scenario===dependencyScenario)return checkDependencies(installed);
 if(scenario===admission){
  const proof=installed.native_admission;
  if(!proof || !platformRevision(installed))return null;
  return {verdict:"fixed",observed_at:proof.observed_at,
   description:"Для принятого компонента Hermes DEV подготовлен допуск SDK. Действующее поколение ссылается на ту же квитанцию и пакет.",
   fact:JSON.stringify({operation:"native-admission",commit:proof.commit,receipt:proof.receipt,generation:proof.generation})};
 }
 if(scenario===readStateScenario){
  const dir=installed.payloads?.agent;
  if(installed.environment!=="DEV"||!dir||!/^\/opt\/brai-components\/dev\/agent\/[a-f0-9]{64}$/.test(dir))return null;
  return checkAgentReadState(await readFile(dir+"/services/agent/dist/read-state.js"));
 }
 if(scenario===readFailure){
  const dir=installed.payloads?.dialogues;
  if(installed.environment!=="DEV"||!dir||!/^\/opt\/brai-components\/dev\/dialogues\/[a-f0-9]{64}$/.test(dir))return null;
  const root=dir+"/services/dialogues/dist/";
  return checkReadonlyFailure(await readFile(root+"stdio-proxy.js"),await readFile(root+"proxy-recovery.js"));
 }
 const path=installed.payloads?.hermes;
 if(scenario===platformOverlay && installed.environment==="DEV" && path)return checkOverlay(path,installed);
 if(scenario!==voice||installed.environment!=="DEV"||!path||!/^\/opt\/brai-components\/dev\/hermes\/[a-f0-9]{64}$/.test(path))return null;
 const {stdout}=await promisify(execFile)("/usr/bin/python3",["-I","-S","-B","-c",voiceFixture,path],{env:{}});
 const {verdict,sha256,patch}=JSON.parse(stdout);
 if(!["confirmed","fixed"].includes(verdict)||!/^[0-9a-f]{64}$/.test(sha256))throw Error("INVALID_PROBE_RESULT");
 return {verdict,description:verdict==="fixed"?"Готовая расшифровка голосового сообщения без подписи передаётся агенту строкой.":
  "Вместо текста для агента возвращается None. Соединение строк вызвало TypeError.",
  fact:JSON.stringify({scenario,sha256,patch,operation:"transcribe_voice_once",synthetic:true,caption:false,transcribed_again:false,join:verdict==="fixed"?"string":"TypeError"})};
}

/** Переиспользует один запуск, разделяя доказательства разных владельцев. */
export async function executeFunctionalReviews(call:CallTool,sets:ReviewSet[],installed:InstalledVersions,probe:Probe=installedProbe,inputs=telegramChecks,web=replayWeb) {
 type Version={tool?:string;commit_sha?:string;scope:CurrentCheck["result"]["scope"]};
 const groups=new Map<string,{scenario:Scenario;component:string;version:Version;covered:CurrentCheck["covered"]}>();
 const seen=new Set<string>();
 let failed=0;
 const stages:Record<string,number>={};
 function failure(scenario:Scenario,stage:string){
  failed++;
  const key=scenario+"/"+stage;
  stages[key]=(stages[key]??0)+1;
 }
 for(const set of sets){
  if(installed.environment!=="DEV")continue;
  for(const m of set.members){
   if(set.target!=="DEV" && !(set.target==="unspecified" && syntheticCase(m.scenario) && !m.observed_target_hint))continue;
   if(!m.scenario||!registered(m.scenario)||!applies(m.scenario,set.component)||seen.has(m.id))continue;
   let version:Version;
   const tool=scenarioTool(m.scenario);
   if(tool){
    const receipt=installed.tools?.[tool];
    if(!receipt){failure(m.scenario,"inventory");continue;}
    version={tool,scope:{component_version:receipt.version,deployment_revision:"DEV@tool:"+tool+":"+receipt.sha256}};
   }else{
    if(!set.current_commit||set.current_commit!==installed.components[set.component])continue;
    const generation=needsPlatform(m.scenario)?platformRevision(installed):
     telegramScenario(m.scenario)?telegramRevision(installed):undefined;
    if((needsPlatform(m.scenario)||telegramScenario(m.scenario))&&!generation){failure(m.scenario,"inventory");continue;}
    version={commit_sha:set.current_commit,scope:{commit_sha:set.current_commit,...(generation?{deployment_revision:generation}:{})}};
   }
   seen.add(m.id);
   try {
    const row=await call("get",{case_id:m.id,limit:1});
    if((row.hints as {has_correction?:boolean}).has_correction)continue;
    const hints=(row.hints as {review:ReviewHints}).review;
    const c=row.case as {id:string;component_id:string;revision:number;review_state:string};
    const finding=row.investigation as {state:string;prior_provisional_id?:string;id?:string;applicability:string;result?:CurrentCheck["result"]};
    if(c.id!==m.id||c.revision!==m.revision||c.component_id!==set.component||c.review_state==="archived"||
       hints.binding!==m.binding||hints.scenario!==m.scenario||hints.target!==set.target||!hints.owner_scope)continue;
    if(syntheticCase(m.scenario) && (hints.observed_target_hint||hints.deployment_target))continue;
    const switched=m.scenario===webBuild?"web":switchComponent(m.scenario);
    if(switched){
     const receipt=installed.operations?.[switched];
     if(!receipt || m.installed_at!==hints.installed_at ||
        (m.installed_at && (m.scenario!==webBuild || !(Date.parse(receipt.observed_at)>Date.parse(m.installed_at)))) ||
        !(Date.parse(receipt.observed_at)>Date.parse(hints.registered_at??"")) ||
        (row.hints as {reported_commit?:string}).reported_commit===receipt.commit)continue;
    }
    if(needsPlatform(m.scenario)){
     const measured=Date.parse(installed.native_admission!.observed_at);
     if(!(measured>Date.parse(hints.registered_at??"")) ||
       (m.scenario===admission && (row.hints as {reported_commit?:string}).reported_commit!==version.commit_sha))continue;
    }
    const own=finding.applicability==="exact"?finding.prior_provisional_id:finding.id;
    if(finding.state==="processed"){
     if(!own||own!==m.previous_investigation_id||m.installed_at!==hints.installed_at)continue;
     const prior=finding.result?.scope;
     const sameVersion=version.tool ? prior?.deployment_revision===version.scope.deployment_revision &&
      prior?.component_version===version.scope.component_version : prior?.commit_sha===version.commit_sha &&
       (!version.scope.deployment_revision||prior?.deployment_revision===version.scope.deployment_revision);
     if(finding.applicability==="investigated"){
      if(finding.result?.verdict==="superseded")continue;
      if(!m.installed_at && finding.result?.verdict!=="insufficient_evidence" &&
         sameVersion && !legacyConfirmation(finding.result))continue;
     }else if(finding.applicability!=="exact"||sameVersion)continue;
    }else if(!["pending","failed","outcome_unknown"].includes(finding.state))continue;
    const key=JSON.stringify([hints.owner_scope,set.component,hints.scenario,hints.excluded?m.id:null]);
    const group=groups.get(key)??{scenario:m.scenario,component:set.component,version,covered:[]};
    group.covered.push({id:m.id,revision:m.revision,binding:m.binding,...(finding.state==="processed"?{previous_investigation_id:own}:{})});
    groups.set(key,group);
   } catch {failure(m.scenario,"read");}
  }
 }
 const probes=new Map<Scenario,{observed_at:string;result:Promise<Receipt|null>}>();
 let completed=0,checked=0;
 const executed=new Set<string>();
 // Один запуск на пакет, включая время начала. Факты и решения разделены по операциям.
 let telegram:ReturnType<typeof telegramChecks>|undefined;
 let started:string|undefined;
 let webRun:{at:string;results:ReturnType<typeof replayWeb>}|undefined;
 for(const group of groups.values()){
  let stage="run";
  try {
   // Установка после начала общего запуска требует нового свидетельства даже для последнего владельца.
   const scenario=group.scenario;
   const shared=probe===installedProbe && telegramScenario(scenario);
   if(!probes.has(scenario)){
    if(probe===installedProbe && webCase(scenario)){
     webRun??={at:new Date().toISOString(),results:web(installed)};
     probes.set(scenario,{observed_at:webRun.at,result:webRun.results.then(row=>webResult(scenario,installed,row))});
    }else if(shared){
     started??=new Date().toISOString();
     telegram??=inputs(installed);
     probes.set(scenario,{observed_at:started,result:telegram.then(results=>results?.[scenario]??null)});
    }else probes.set(scenario,{observed_at:new Date().toISOString(),result:probe(scenario,installed)});
   }
   const attempt=probes.get(group.scenario)!;
   const proof=await attempt.result;
   if(!proof){
    const missing=webCase(scenario)&&!installed.replays?.web;
    failure(scenario,missing?"inventory":"proof");
    continue;
   }
   stage="save";
   executed.add(shared?"telegram-inputs":webRun && webCase(scenario)?"web-tests":scenario);
   const {covered,component,version:{scope,...version}}=group;
   const result=await applyCurrentCheck(call,{check_id:randomUUID(),component,...version,environment:"DEV",covered,
    result:{verdict:proof.verdict,description:proof.description,scope,
     evidence:[{source:group.scenario,observed_at:proof.observed_at??attempt.observed_at,fact:proof.fact}]}},installed);
   completed+=result.completed;
   checked++;
  } catch(error){
   const input=webCase(group.scenario) && error instanceof Error && error.message==="WEB_REPLAY_INPUT_INVALID";
   failure(group.scenario,input?"qualification":stage);
  }
 }
 return {executed:executed.size,checked,completed,failed,...(failed?{stages}:{})};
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

/** Выборочный повтор использует те же проверки и защищённые входы, что и штатный проход.
 * Он не применяет отдельные квитанции, не запрашивает модель и не меняет общий план. */
export async function replaySelected(call:CallTool,input:unknown,installed:InstalledVersions,checks:CurrentCheck[]){
 const ids=input && typeof input==="object" && Object.keys(input).length===1 &&
  "case_ids" in input && input.case_ids;
 if(installed.environment!=="DEV" || !Array.isArray(ids) || !ids.length || new Set(ids).size!==ids.length ||
   !ids.every(id=>typeof id==="string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)))
  throw Error("EXPLICIT_DEV_CASES_REQUIRED");
 const now=new Date();
 const read=async()=>{
  const snapshot=await snapshotQueue(call,now,ids,installed,checks);
  if(snapshot.examined!==ids.length)throw Error("INCOMPLETE_REPLAY_SCOPE");
  return snapshot;
 };
 const snapshot=await read();
 const before=snapshot.review_sets??[];
 const {selected,disputed}=reviewEvidence(before,installed,checks);
 const reserved=new Set([...disputed,...(snapshot.correction_candidates??[])]);
 for(const members of selected.values())for(const id of members)reserved.add(id);
 const remaining=remainingEvidence(before,[],reserved);
 const outcome=await executeFunctionalReviews(call,remaining.sets,installed);
 const after=(await read()).review_sets??[];
 return {...outcome,examined:ids.length,reserved:reserved.size,remaining:after.reduce((n,set)=>n+set.members.length,0)};
}
