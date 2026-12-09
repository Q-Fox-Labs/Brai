// ABOUTME: Показывает администратору расходуемые файлы выбранного владельца и их назначение.
// ABOUTME: Фильтры и сортировка применяются сервером до получения страницы.
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

const types: Record<string, string> = {video:"Видео", audio:"Аудио", image:"Изображение", document:"Документ", code:"Код", archive:"Архив", other:"Прочее"};
const purposes: Record<string, string> = {source:"Исходник", output:"Результат", dependency:"Зависимость", temporary:"Временный файл", unknown:"Не указано"};
export function formatStorage(n: number) {
 const [scale, unit] = n >= 1e9 ? [1e9, "ГБ"] as const : n >= 1e6 ? [1e6, "МБ"] as const : n >= 1e3 ? [1e3, "КБ"] as const : [1, "Б"] as const;
 return new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 }).format(n / scale) + " " + unit;
}
type Row = {area:string; id:string; name:string; category:string; purpose:string; description:string|null; project:string|null; sizeBytes:number|null};
type Page = {items:Row[]; total:number; nextCursor:string|null};
type Read = <T>(operation:string,input:Record<string,string>,write:boolean,signal:AbortSignal)=>Promise<T>;
export function AdminStorage({userId, read}:{userId:string;read:Read}) {
 const [category,setCategory]=useState(""), [purpose,setPurpose]=useState(""), [sort,setSort]=useState("size"), [order,setOrder]=useState("desc");
 const [cursor,setCursor]=useState(""), [page,setPage]=useState<Page|null>(null), [error,setError]=useState(false), [loading,setLoading]=useState(true), [attempt,retry]=useState(0);
 useEffect(()=>{
  const controller=new AbortController();
  setLoading(true); setError(false);
  if (!cursor) setPage(null);
  void read<Page>("admin-storage-files",{userId,sort,order,...(cursor?{cursor}:{}),...(category?{category}:{}),...(purpose?{purpose}:{})},false,controller.signal)
   .then(next=>{if(!controller.signal.aborted) setPage(previous=>({...next,items:cursor && previous ? [...previous.items,...next.items] : next.items}));})
   .catch(()=>{if(!controller.signal.aborted)setError(true);}).finally(()=>{if(!controller.signal.aborted)setLoading(false);});
  return ()=>controller.abort();
 },[userId,read,cursor,category,purpose,sort,order,attempt]);
 return <section className="admin-storage-files">
  <label>Тип файла<select value={category} onChange={e=>{setCursor("");setCategory(e.target.value);}}><option value="">Все типы</option>{Object.entries(types).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
  <label>Назначение<select value={purpose} onChange={e=>{setCursor("");setPurpose(e.target.value);}}><option value="">Любое</option>{Object.entries(purposes).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select></label>
  <label>Сортировка<select value={sort} onChange={e=>{setCursor("");setSort(e.target.value);}}><option value="size">Размер</option><option value="modified">Дата изменения</option><option value="name">Имя</option><option value="category">Тип файла</option></select></label>
  <label>Порядок<select value={order} onChange={e=>{setCursor("");setOrder(e.target.value);}}><option value="desc">По убыванию</option><option value="asc">По возрастанию</option></select></label>
  {error && <div role="alert">Не удалось загрузить список. <Button variant="outline" onClick={()=>retry(n=>n+1)}>Повторить</Button></div>}
  {loading && <p role="status">Загружаем файлы…</p>}
  {page && <><p>Найдено файлов: {page.total}</p><ul>{page.items.map(row=><li key={row.area+":"+row.id}>
   <strong>{row.name}</strong> <span>{row.sizeBytes === null ? "Размер пока неизвестен" : formatStorage(row.sizeBytes)}</span>
   <small>{[row.area === "project" ? row.id : "Артефакты",row.area === "artifact" ? row.project : null,types[row.category],purposes[row.purpose]].filter(Boolean).join(" · ")}</small>
   {row.description && <p>{row.description}</p>}
  </li>)}</ul>{page.nextCursor && <Button disabled={loading} onClick={()=>setCursor(page.nextCursor!)}>Показать ещё</Button>}</>}
 </section>;
}
