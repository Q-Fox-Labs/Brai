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
    o.diagnostic_text?.trim() || o.error_code!=="ANSIBLE_ROLLOUT_FAILED")return;
 const component=o.component_id;
 if(!component || !/^[a-z][a-z0-9-]*$/.test(component))return;
 const action=/^Штатный (?:выборочный )?(?:Codeworks )?release (PR\d+) в DEV$/u.exec(o.operation.trim());
 const expected=/^Подготовка ([A-Za-z-]+), установка и независимая проверка проходят[.]?$/u.exec(o.expected.trim());
 if(!action || expected?.[1].toLowerCase()!==component)return;
 const stage="beforeStart."+component;
 if(!["DEV","Первый DEV rollout "+action[1]+" остановлен в "+stage].includes(o.title.trim()))return;
 const simple="ANSIBLE_ROLLOUT_FAILED в "+stage;
 const rollout=/^Deployment [a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12} завершился ANSIBLE_ROLLOUT_FAILED[.] Замеры фиксируют отказ beforeStart[.]([a-z-]+) в\s?\d{2}:\d{2}:\d{2}UTC[.] Причина ещё исследуется; повторная установка не запускалась[.]$/u.exec(o.observed.trim());
 if(o.observed.trim()===simple || rollout?.[1]===component)return `release:dev:switch:${component}`;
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
