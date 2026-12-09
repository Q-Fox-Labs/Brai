// ABOUTME: Общая транзакция PostgreSQL для запросов к наблюдениям и их группам.
// ABOUTME: Сохраняет тип ошибки вызывающего API и различает откат и неизвестный исход COMMIT.
import type { Pool, PoolClient } from "pg";

type TransactionFault = new (
 code: "DATABASE_UNAVAILABLE" | "DEADLINE_EXCEEDED",
 outcome?: "not_accepted" | "unknown",
) => Error;

export function createTransaction(pool: Pool, options: { deadlineAt?: number }, Fault: TransactionFault) {
 function remainingMs() {
  const ms = options.deadlineAt === undefined ? 7000 : Math.min(7000, options.deadlineAt - Date.now());
  if (ms <= 0) throw new Fault("DEADLINE_EXCEEDED");
  return ms;
 }

 return async function transaction<T>(work: (db: PoolClient) => Promise<T>, readOnly = false): Promise<T> {
  remainingMs();
  let db: PoolClient;
  try { db = await pool.connect(); }
  catch { throw new Fault("DATABASE_UNAVAILABLE"); }

  let committing = false;
  try {
   await db.query(readOnly ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
   await db.query("SET LOCAL statement_timeout = '7000ms'");
   await db.query("SET LOCAL lock_timeout = '5000ms'");
   const query = async (sql: string, values?: unknown[]) => {
    await db.query("SELECT set_config('statement_timeout',$1,true)", [String(remainingMs())]);
    return db.query(sql, values);
   };
   const result = await work({ query } as PoolClient);
   remainingMs();
   committing = true;
   await db.query("COMMIT");
   return result;
  } catch (error) {
   let rolledBack = false;
   try { await db.query("ROLLBACK"); rolledBack = true; } catch { /* Исход неизвестен. */ }
   if (error instanceof Fault) throw error;
   throw new Fault("DATABASE_UNAVAILABLE", committing || !rolledBack ? "unknown" : "not_accepted");
  } finally {
   db.release();
  }
 };
}
