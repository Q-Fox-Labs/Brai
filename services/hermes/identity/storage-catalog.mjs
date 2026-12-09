// ABOUTME: Объединяет метаданные Artifacts и личных проектов для одного проверенного владельца.
// ABOUTME: Фильтрует и сортирует весь каталог до выдачи страницы, скрывает внутренние URL.
import {randomUUID} from 'node:crypto';
import { extname } from 'node:path';
const types = new Set(['video','audio','image','document','code','archive','other']);
const purposes = new Set(['source','output','dependency','temporary','unknown']);
const sorts = new Set(['size','name','modified','category']);
export function fileType(name, mime = '') {
  const group = mime.split('/')[0];
  if (['video','audio','image'].includes(group)) return group;
  const ext = extname(name).toLowerCase();
  if (/^\.(mp4|mov|webm|mkv|avi|m4v)$/.test(ext)) return 'video';
  if (/^\.(wav|mp3|flac|oga|ogg|m4a|aac)$/.test(ext)) return 'audio';
  if (/^\.(png|jpeg|jpg|gif|webp|svg|heic|avif)$/.test(ext)) return 'image';
  if (/^\.(gz|zip|tar|xz|7z|rar|bz2)$/.test(ext)) return 'archive';
  if (/^\.(py|js|jsx|ts|tsx|go|rs|sh|cpp|c|h|css|html|sql|java|kt|yaml|yml|json)$/.test(ext)) return 'code';
  if (group === 'text' || /^\.(txt|md|pdf|csv|docx?|xlsx?|pptx?|odt|ods|rtf)$/.test(ext)) return 'document';
  return 'other';
}
export function catalogQuery(input = {}) {
  const {sort = 'size', order = 'desc', category, purpose, area, project} = input;
  if (!sorts.has(sort) || !['asc','desc'].includes(order) || category !== undefined && !types.has(category) ||
      purpose !== undefined && !purposes.has(purpose) || area !== undefined && !['artifact','project'].includes(area) ||
      project !== undefined && (typeof project !== 'string' || !project)) throw new Error('INVALID_ARGUMENT');
  return {sort, order, category, purpose, area, project};
}
function artifactRow(item) {
  const notes = item.details?.storage;
  const name = item.filename;
  const description = typeof notes?.description === 'string' ? notes.description :
    item.title && item.title !== name ? item.title : null;
  // These producers already record whether material was supplied or generated.
  let purpose = 'unknown';
  if (item.source === 'intake' || item.source === 'diary' && item.details?.role === 'original') purpose = 'source';
  if (item.source === 'diary' && item.details?.role === 'asr-part') purpose = 'dependency';
  if (item.source === 'providers' && item.details?.operationId || item.source === 'local_ai' && item.requestId?.startsWith('local_ai:synthesize:')) purpose = 'output';
  if (purposes.has(notes?.purpose)) purpose = notes.purpose;
  return {area:'artifact', id:item.artifactId, name, category:fileType(name,item.mimeType), purpose, description,
    project:typeof item.details?.projectId === 'string' ? item.details.projectId : null,
    sizeBytes:item.storage?.committedBytes ?? item.sizeBytes, modified:item.updatedAt ?? item.createdAt, status:item.status,
    version:item.storage?.version ?? null};
}
// A single private SQLite snapshot is shared by the owner's filtered views. Never retain file contents.
export function openCatalogStore({db, wire, projectFiles, snapshotIdleMs}) {
  db.exec("PRAGMA temp_store=FILE; CREATE TABLE IF NOT EXISTS catalog(owner TEXT, scan TEXT, area TEXT, id TEXT, name TEXT, category TEXT, purpose TEXT, project TEXT, bytes INTEGER, modified TEXT, row TEXT, PRIMARY KEY(owner,scan,area,id))");
  const pending = new Map(), complete = new Map(), latest = new Map();
  const insert = db.prepare("INSERT OR REPLACE INTO catalog VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  const discard = db.prepare("DELETE FROM catalog WHERE owner=? AND scan=?");
  // Retain each in-use snapshot for the same idle interval as the other admin file views.
  function retain(snapshot) {
    clearTimeout(snapshot.timer);
    if (snapshotIdleMs) snapshot.timer = setTimeout(() => {
      complete.delete(snapshot.scan);
      if (latest.get(snapshot.owner) === snapshot.scan) latest.delete(snapshot.owner);
      discard.run(snapshot.owner, snapshot.scan);
    }, snapshotIdleMs).unref();
  }
  async function fill(owner, profile, scan) {
    const missing = new Set();
    function store(row) {insert.run(owner,scan,row.area,row.id,row.name,row.category,row.purpose,row.project,row.sizeBytes,row.modified,JSON.stringify(row));}
    try {
      let offset = 0, legacy = false;
      while (true) {
        const request = {filter:{ownerId:profile.userId}, sort:'createdAt', order:'asc', limit:50, offset};
        let page;
        try {
          page = await wire('brai.artifacts.v1.list', legacy ? request : {...request, includeStorage:true});
        } catch (error) {
          if (offset !== 0 || legacy || error.message !== 'STORAGE_VIEW_UNSUPPORTED') throw error;
          legacy = true;
          missing.add('artifact');
          continue;
        }
        if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < 0 ||
            !page.items.length && offset < page.total ||
            page.items.some(i => i.ownerId !== profile.userId || !legacy && !i.storage)) throw new Error('SOURCE_UNAVAILABLE');
        for (const item of page.items) if (item.status !== 'deleted') store(artifactRow(item));
        offset += page.items.length;
        if (offset >= page.total) break;
      }
    } catch {missing.add('artifact');}
    if (profile.role!=='guest') {
      try {
        for await (const row of projectFiles(profile)) {
          if(row.incomplete) missing.add('project');
          else store({...row,area:'project',category:fileType(row.name)});
        }
      } catch {missing.add('project');}
    }
    const snapshot = {owner, scan, missing:[...missing]};
    complete.set(scan, snapshot);
    latest.set(owner, scan);
    retain(snapshot);
  }
  async function read({profile,fileQuery,cursor,limit,reuse=false}) {
    const owner=JSON.stringify([profile.userId,profile.role,profile.profileId,profile.generation]);
    const token=cursor?JSON.parse(cursor):null;
    let active=pending.get(owner);
    const shared = reuse && latest.get(owner);
    if (!token && !active && !shared) {
      const scan=randomUUID();
      const task=fill(owner,profile,scan).finally(()=>pending.delete(owner));
      // A caller polling this token receives an unavailable result if the build failed.
      task.catch(()=>{discard.run(owner,scan);});
      active={scan,task};pending.set(owner,active);
    }
    const scan=token?.scan ?? (shared || active.scan);
    const offset=token?.offset??0;
    if (!Number.isSafeInteger(offset)||offset<0)throw new Error('INVALID_CURSOR');
    if(pending.get(owner)?.scan===scan)
      return {items:[],total:0,status:'building',missing:[],nextCursor:JSON.stringify({scan,offset})};
    const snapshot=complete.get(scan);
    if(snapshot?.owner!==owner)throw new Error('SNAPSHOT_EXPIRED');
    retain(snapshot);
    const filters=['owner=?','scan=?'],values=[owner,scan];
    for(const field of ['category','purpose','area','project'])if(fileQuery[field]){filters.push(field+'=?');values.push(fileQuery[field]);}
    const where=filters.join(' AND ');
    const column={size:'bytes',modified:'modified',name:'name',category:'category'}[fileQuery.sort];
    const order=fileQuery.order==='asc'?'ASC':'DESC';
    const items=db.prepare(`SELECT row FROM catalog WHERE ${where} ORDER BY ${column} ${order},area,id LIMIT ? OFFSET ?`).all(...values,limit+1,offset);
    const {count}=db.prepare('SELECT COUNT(*) AS count FROM catalog WHERE '+where).get(...values);
    return {items:items.slice(0,limit).map(entry=>JSON.parse(entry.row)),total:count,status:'ready',missing:snapshot.missing,
      nextCursor:items.length>limit?JSON.stringify({scan,offset:offset+limit}):null};
  }
  read.close = async () => {
    await Promise.allSettled([...pending.values()].map(entry => entry.task));
    for (const snapshot of complete.values()) clearTimeout(snapshot.timer);
    complete.clear();
    latest.clear();
    db.close();
  };
  return read;
}
