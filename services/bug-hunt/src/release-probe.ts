// ABOUTME: Сопоставляет проверяемое условие выпуска с фактом переключения в принятом составе.
// ABOUTME: Один снимок оператора обслуживает все группы. Журнал прежнего запуска не требуется.
import type {Observation} from "./contracts.js";
import type {InstalledVersions} from "./current-review.js";
import {reportTarget,reviewLocation} from "./projection.js";

export type ReleaseScenario=`release:dev:switch:${string}`;
export type OperationReceipt={commit:string;release:string;observed_at:string;sha256:string};

export function switchComponent(value?:string){
 return /^release:dev:switch:([a-z][a-z0-9-]*)$/.exec(value??"")?.[1];
}

/** Только полный путь установки. Пуск процесса, миграция данных и скорость — другие утверждения. */
export function releaseScenario(o:Observation):ReleaseScenario|undefined {
 if(reportTarget(o)!=="DEV" || reviewLocation(o) || o.steps?.trim() || o.evidence_artifact_ids?.length ||
    /\b(?:RELEASE|PROD)\b/u.test([o.title,o.operation,o.expected,o.observed,o.steps,o.diagnostic_text].join(" ")))return;
 const component=o.component_id;
 const action=o.operation.trim(),outcome=o.observed.trim(),expectation=o.expected.trim();
 if(!o.diagnostic_text?.trim() && o.error_code==="ANSIBLE_ROLLOUT_FAILED" && component && /^[a-z][a-z0-9-]*$/.test(component) &&
    /^Штатный (?:выборочный )?(?:Codeworks )?release PR\d+ в DEV$/u.test(action) &&
    /^Подготовка [a-zA-Z-]+, установка и независимая проверка проходят[.]?$/u.test(expectation) &&
    expectation.split(" ")[1].slice(0,-1).toLowerCase()===component &&
    outcome.includes("ANSIBLE_ROLLOUT_FAILED") && outcome.match(/\bbeforeStart[.]([a-z-]+)\b/g)?.join()==="beforeStart."+component)
  return `release:dev:switch:${component}`;
 if(component==="codeworks" && o.error_code==="CODEWORKS_EXTERNAL_COMMAND_FAILED" &&
    (!o.diagnostic_text?.trim() || /^Причина внутри lifecycle-обёртки в durable result не раскрыта; ручной read-only status не подтверждает её[.] Начат штатный технический повтор выпуска неизменной принятой версии[.]$/u.test(o.diagnostic_text.trim())) &&
    /^Установить принятый PR\d+ с Diary\/Web и сроками ASR$/u.test(action) &&
    /^Установка, независимая проверка и завершение выпуска проходят[.]?$/u.test(expectation) &&
    /CODEWORKS_EXTERNAL_COMMAND_FAILED в phase=start, component=diary, во втором compose[.]start[.]/u.test(outcome))
  return "release:dev:switch:diary";
}

// Заявка выбирает только имя проверяемого компонента. Сведения поступают от защищённого считывателя.
export function acceptedSwitch(installed:InstalledVersions,component:string){
 const item=installed.operations?.[component];
 const tool=installed.tools?.["dev-release."+component];
 if(installed.environment!=="DEV" || !item || !tool || !/^[a-f0-9]{64}$/.test(item.sha256) ||
    item.sha256!==tool.sha256 || tool.version!=="dev-release."+component+"@"+item.commit ||
    !/^[a-f0-9]{40}$/.test(item.commit) || installed.components[component]!==item.commit ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(item.release) ||
    !Number.isFinite(Date.parse(item.observed_at)) || Date.parse(item.observed_at)>Date.now())return null;
 return {verdict:"fixed" as const,observed_at:item.observed_at,
  description:"Текущий пакет "+component+" прошёл установку, переключение и итоговую проверку DEV. Выпуск принят. Причина отказа старого запуска не установлена.",
  fact:JSON.stringify({component,...item,action:"apply",state:"accepted",phases:["switch","smoke"]})};
}
