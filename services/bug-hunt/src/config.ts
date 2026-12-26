// ABOUTME: Читает защищённые явные параметры экземпляра bug-hunt.
// ABOUTME: Не принимает настройки или credentials из предметного запроса.
import {readFileSync,lstatSync} from "node:fs";
import {isAbsolute} from "node:path";

export interface Config {
 central:{url:string;token:string;installationId:string};
 nats:{servers:string[];user?:string;password?:string;credsFile?:string;inboxPrefix:string};
 mcp:{host:string;port:number;allowedHosts:string[];allowedOrigins:string[];principalsFile:string;maxConnections:number;investigators?:string[];installationInvestigatorSha256?:string};
 artifactsEnabled:boolean;
}
/** Читает обычный закрытый JSON-файл без symlink и общедоступных прав. */
export function readPrivate(path:string):any {
 if(!isAbsolute(path))throw new Error("INVALID_CONFIG");
 const stat=lstatSync(path);
 if(!stat.isFile()||stat.isSymbolicLink()||(stat.mode&0o077)!==0||![0,process.getuid?.()].includes(stat.uid)||stat.size>65536)throw new Error("INVALID_CONFIG");
 return JSON.parse(readFileSync(path,"utf8"));
}
/** Загружает runtime без owner credentials; миграция использует отдельный вход. */
export function config():Config {
 const cfg=readPrivate(process.env.BRAI_BUG_HUNT_CONFIG??"");
 const positive=(n:unknown)=>Number.isSafeInteger(n)&&Number(n)>0;
 const central=cfg.central;
 if(!central || typeof central.token!=="string" || !/^[a-zA-Z0-9_-]{32,}$/.test(central.token) ||
    typeof central.installationId!=="string" || !central.installationId)throw new Error("INVALID_CONFIG");
 const url=new URL(central.url);
 if(url.protocol!=="https:"||url.username||url.password||url.search||url.hash)throw new Error("INVALID_CONFIG");
 if(!Array.isArray(cfg.nats?.servers)||!cfg.nats.servers.length||
 typeof cfg.nats.inboxPrefix!=="string"||!cfg.nats.inboxPrefix||
 typeof cfg.mcp?.host!=="string"||!Number.isSafeInteger(cfg.mcp.port)||cfg.mcp.port<0||cfg.mcp.port>65535||
 !Array.isArray(cfg.mcp.allowedHosts)||!cfg.mcp.allowedHosts.length||!Array.isArray(cfg.mcp.allowedOrigins)||
 typeof cfg.mcp.principalsFile!=="string"||!positive(cfg.mcp.maxConnections)||cfg.mcp.maxConnections>32||
 typeof cfg.artifactsEnabled!=="boolean")throw new Error("INVALID_CONFIG");
 if (cfg.mcp.investigators !== undefined && (!Array.isArray(cfg.mcp.investigators) ||
   !cfg.mcp.investigators.every((actor:unknown)=>typeof actor === "string" && /^codex:[a-zA-Z0-9_-]+$/.test(actor)))) throw new Error("INVALID_CONFIG");
 if (cfg.mcp.installationInvestigatorSha256!==undefined &&
     (typeof cfg.mcp.installationInvestigatorSha256!=="string" || !/^[a-f0-9]{64}$/.test(cfg.mcp.installationInvestigatorSha256))) {
  throw new Error("INVALID_CONFIG");
 }
 return cfg;
}
