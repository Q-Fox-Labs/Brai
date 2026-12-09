// ABOUTME: Планирует совместную проверку функциональных наблюдений одной установки.
// ABOUTME: Предложения сходства помогают выбрать материал и не переносят вердикт.
import type {Observation} from "./contracts.js";
export type ReportTarget="DEV"|"RELEASE"|"PROD"|"unspecified"|"mixed";

/** Старые обращения могут называть несколько контуров. Такое указание требует проверки. */
export function reportTarget(observation:Observation):ReportTarget {
 if(observation.target_environment)return observation.target_environment;
 const text=[observation.title,observation.operation].join(" ");
 const mentioned=new Set(text.match(/\b(?:DEV|RELEASE|PROD)\b/g)??[]);
 if(mentioned.size!==1)return mentioned.size?"mixed":"unspecified";
 return [...mentioned][0] as ReportTarget;
}

export interface InstalledVersions {environment:string;components:Record<string,string>}

export interface ReviewHints {
 owner_scope:string;
 binding:string;
 target:ReportTarget;
 source:string;
 group_id:string|null;
 excluded:boolean;
 suspected_type:string|null;
 suspected_impact:string|null;
 related:string[];
}

export interface ReviewCase extends ReviewHints {
 id:string;
 revision:number;
 previous_investigation_id?:string;
 component:string;
}

export interface ReviewSet {
 representative:string;
 current_commit?:string;
 target:ReportTarget;
 members:{id:string;revision:number;previous_investigation_id?:string;binding:string;source:string;group_id:string|null;suspected_type:string|null}[];
 component:string;
}

/** Сохраняет принятые группы и берёт только прямых соседей представителя. */
export function currentReviewSets(cases:ReviewCase[],installed?:InstalledVersions):ReviewSet[] {
 const clusters=new Map<string,ReviewCase[]>();
 const byCase=new Map<string,ReviewCase[]>();
 for(const card of cases){
  const key=JSON.stringify([card.owner_scope,card.component,card.target,card.group_id??card.id]);
  const cluster=clusters.get(key)??[];
  cluster.push(card);
  clusters.set(key,cluster);
  byCase.set(card.id,cluster);
 }
 const adjacent=new Map<ReviewCase[],Set<ReviewCase[]>>();
 for(const cluster of clusters.values()) adjacent.set(cluster,new Set());
 for(const card of cases){
  const own=byCase.get(card.id)!;
  if(card.excluded)continue;
  for(const id of card.related){
   const other=byCase.get(id);
   if(!other||other===own||other[0].owner_scope!==card.owner_scope||other[0].component!==card.component||other[0].target!==card.target||
    other.some(item=>item.excluded)||own.some(item=>item.excluded))continue;
   adjacent.get(own)!.add(other);
   adjacent.get(other)!.add(own);
  }
 }
 const impact=(c:ReviewCase)=>({critical:4,high:3,medium:2,low:1}[c.suspected_impact??'']??0);
 const rank=(a:ReviewCase,b:ReviewCase)=>impact(b)-impact(a)||Number(b.suspected_type==='suspected_defect')-Number(a.suspected_type==='suspected_defect')||a.id.localeCompare(b.id);
 for(const cluster of clusters.values())cluster.sort(rank);
 const ordered=[...clusters.values()].sort((a,b)=>adjacent.get(b)!.size-adjacent.get(a)!.size||rank(a[0],b[0]));
 const taken=new Set<ReviewCase[]>();
 const sets:ReviewSet[]=[];
 for(const cluster of ordered){
  if(taken.has(cluster))continue;
  taken.add(cluster);
  const members=[...cluster];
  for(const other of adjacent.get(cluster)!){
   if(taken.has(other))continue;
   taken.add(other);
   members.push(...other);
  }
  const first=cluster[0];
  const version=installed?.environment===first.target?installed.components[first.component]:undefined;
  sets.push({representative:first.id,target:first.target,component:first.component,
   ...(version&&/^[0-9a-f]{40}$/.test(version)?{current_commit:version}:{}),
   members:members.sort(rank).map(({id,revision,binding,source,group_id,suspected_type,previous_investigation_id})=>({id,revision,binding,source,group_id,suspected_type,...(previous_investigation_id?{previous_investigation_id}:{})}))});
 }
 return sets;
}
