// ABOUTME: Показывает администратору расходуемые файлы выбранного владельца и их назначение.
// ABOUTME: Фильтры и сортировка применяются сервером до получения страницы.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

const types: Record<string, string> = {video:"Видео", audio:"Аудио", image:"Изображение", document:"Документ", code:"Код", archive:"Архив", other:"Прочее"};
const locations: Record<string,string> = {project:"Проекты",artifact:"Артефакты",docker:"Docker",publication:"Версии сайтов"};
const purposes: Record<string, string> = {source:"Исходник", output:"Результат", dependency:"Зависимость", temporary:"Временный файл", unknown:"Не указано"};
export function formatStorage(n: number) {
 const [scale, unit] = n >= 1e9 ? [1e9, "ГБ"] as const : n >= 1e6 ? [1e6, "МБ"] as const : n >= 1e3 ? [1e3, "КБ"] as const : [1, "Б"] as const;
 return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(n / scale) + " " + unit;
}
type Row = {area:string; id:string; name:string; category:string; purpose:string; description:string|null; project:string|null; sizeBytes:number|null};
type Page = {status:"building"|"ready"; missing:string[]; items:Row[]; total:number; nextCursor:string|null};
type Read = <T>(operation:string,input:Record<string,string>,write:boolean,signal:AbortSignal)=>Promise<T>;
export function AdminStorage({userId, read}:{userId:string;read:Read}) {
 const loadedOwner = useRef<string | null>(null);
 const [category,setCategory]=useState(""), [purpose,setPurpose]=useState(""), [sort,setSort]=useState("size"), [order,setOrder]=useState("desc");
 const [area,setArea]=useState(""),[project,setProject]=useState("");
 const [cursor,setCursor]=useState(""), [page,setPage]=useState<Page|null>(null), [error,setError]=useState(false), [loading,setLoading]=useState(true), [attempt,retry]=useState(0);
 useEffect(()=>{
  const controller=new AbortController();
  setLoading(true); setError(false);
  if (!cursor) setPage(null);
  let timer: ReturnType<typeof setTimeout>;
  async function load(token:string) {
   try {
    const next=await read<Page>("admin-storage-files",{userId,sort,order,includeManaged:"1",...(!token && loadedOwner.current === userId ? {reuse:"1"} : {}),...(token?{cursor:token}:{}),...(category?{category}:{}),...(purpose?{purpose}:{}),...(project?{project}:{}),...(area?{area}:{})},false,controller.signal);
    if (controller.signal.aborted) return;
    if (next.status === "building" && next.nextCursor) {
     timer=setTimeout(()=>void load(next.nextCursor!),500);
     return;
    }
    loadedOwner.current=userId;
    setPage(previous=>({...next,items:cursor && previous ? [...previous.items,...next.items] : next.items}));
    setLoading(false);
   } catch {
    if (!controller.signal.aborted) {setError(true);setLoading(false);}
   }
  }
  void load(cursor);
  return ()=>{controller.abort(); clearTimeout(timer);};
 },[userId,read,cursor,category,purpose,area,project,sort,order,attempt]);
 return <section className="admin-storage-files">
  <Button variant="outline" onClick={()=>{loadedOwner.current=null;setCursor("");retry(n=>n+1);}}>Обновить файлы</Button>
  <label>Хранилище<select value={area} onChange={e=>{setCursor("");setArea(e.target.value);}}><option value="">Всё</option>{Object.entries(locations).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
  <label>Проект<input value={project} placeholder="Все проекты" onChange={e=>{setCursor("");setProject(e.target.value);}} /></label>
  <label>Тип файла<select value={category} onChange={e=>{setCursor("");setCategory(e.target.value);}}><option value="">Все типы</option>{Object.entries(types).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
  <label>Назначение<select value={purpose} onChange={e=>{setCursor("");setPurpose(e.target.value);}}><option value="">Любое</option>{Object.entries(purposes).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
  <label>Сортировка<select value={sort} onChange={e=>{setCursor("");setSort(e.target.value);}}><option value="size">Размер</option><option value="modified">Дата изменения</option><option value="name">Имя</option><option value="category">Тип файла</option></select></label>
  <label>Порядок<select value={order} onChange={e=>{setCursor("");setOrder(e.target.value);}}><option value="desc">По убыванию</option><option value="asc">По возрастанию</option></select></label>
  {error && <div role="alert">Не удалось загрузить список. <Button variant="outline" onClick={()=>{loadedOwner.current=null;setCursor("");retry(n=>n+1);}}>Повторить</Button></div>}
  {loading && <p role="status">Загружаем файлы…</p>}
  {page && <>{page.missing.length > 0 && <p role="status">Список неполный. Не удалось прочитать {page.missing.map(s=>locations[s] ?? s).join(" и ")}.</p>}<p>Найдено файлов: {page.total}</p><ul>{page.items.map(row=><li key={row.area+":"+row.id}>
   <strong>{row.name}</strong> <span>{row.sizeBytes === null ? "Размер пока неизвестен" : formatStorage(row.sizeBytes)}</span>
   <small>{[row.area === "project" || row.area === "publication" ? row.id : locations[row.area],row.area === "artifact" ? row.project : null,types[row.category],purposes[row.purpose]].filter(Boolean).join(" · ")}</small>
   <p>{row.description || "Описание не задано"}</p>
  </li>)}</ul>{page.nextCursor && <Button disabled={loading} onClick={()=>setCursor(page.nextCursor!)}>Показать ещё</Button>}</>}
 </section>;
}
