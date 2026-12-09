// ABOUTME: Объединяет метаданные Artifacts и личных проектов для одного проверенного владельца.
// ABOUTME: Фильтрует и сортирует весь каталог до выдачи страницы, скрывает внутренние URL.
import {createHash} from 'node:crypto';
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
  const purpose = purposes.has(notes?.purpose) ? notes.purpose : 'unknown';
  return {area:'artifact', id:item.artifactId, name, category:fileType(name,item.mimeType), purpose, description,
    project:typeof item.details?.projectId === 'string' ? item.details.projectId : null,
    sizeBytes:item.sizeBytes, modified:item.updatedAt ?? item.createdAt, status:item.status,
    version:item.sha256 ?? null};
}
function sortKey(row, sort) {
  const key = sort === 'size' ? row.sizeBytes ?? -1 : sort === 'modified' ? row.modified : row[sort];
  return [key, row.area, createHash('sha256').update(row.id).digest('hex')];
}
function compareKeys(a, b, order) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return (a[i] < b[i] ? -1 : 1) * (i === 0 && order === 'desc' ? -1 : 1);
  }
  return 0;
}
/** The caller authenticates cursor, profile and query. Retains one page plus its continuation. */
export async function catalogPage({profile, query, after = null, limit, wire, projectFiles}) {
  const items = [];
  let total = 0;
  function accept(row) {
    if (['area','category','purpose','project'].some(k => query[k] && query[k] !== row[k])) return;
    total++;
    const key = sortKey(row,query.sort);
    if (after && compareKeys(key,after,query.order) <= 0) return;
    const index = items.findIndex(entry => compareKeys(key,entry.key,query.order) < 0);
    if (index < 0 && items.length > limit) return;
    items.splice(index < 0 ? items.length : index,0,{row,key});
    if (items.length > limit+1) items.pop();
  }
  if (query.area !== 'project') {
    let offset = 0;
    do {
      const page = await wire('brai.artifacts.v1.list', {filter:{ownerId:profile.userId},
        sort:'createdAt', order:'asc', limit:50, offset});
      if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || !page.items.length && offset < page.total ||
          page.items.some(item => item.ownerId !== profile.userId)) throw new Error('SOURCE_UNAVAILABLE');
      for (const item of page.items) if (item.status !== 'deleted') accept(artifactRow(item));
      offset += page.items.length;
      if (offset >= page.total) break;
    } while (true);
  }
  if (query.area !== 'artifact' && profile.role !== 'guest') {
    for await (const row of projectFiles(profile)) accept({...row,area:'project',category:fileType(row.name)});
  }
  return {items:items.slice(0,limit).map(e=>e.row),total,next:items.length > limit ? items[limit-1].key : null};
}
