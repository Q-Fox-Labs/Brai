// ABOUTME: Читает неопубликованные события GameCore в порядке записи.
// ABOUTME: Отмечает публикацию только после подтверждения брокера.
import type { Pool, PoolClient } from "pg";
import { GameCoreFault, type GameCoreStore } from "./domain.js";

function failure(error: unknown): GameCoreFault {
  if (error instanceof GameCoreFault) return error;
  const code = (error as { code?: string })?.code ?? "";
  if (code === "23505") return new GameCoreFault("CONFLICT");
  if (code === "23503" || code.startsWith("22") || ["23502", "23514"].includes(code)) return new GameCoreFault("INVALID_ARGUMENT");
  if (code.startsWith("08") || ["57P01", "57P02", "57P03", "53300", "ETIMEDOUT", "EPIPE", "40001", "40P01"].includes(code)) return new GameCoreFault("DATABASE_UNAVAILABLE");
  return new GameCoreFault("INTERNAL");
}

/** Подключает очередь исходящих событий к PostgreSQL. */
export function createPostgresStore(pool: Pool): GameCoreStore {
  return {
    async pendingOutbox(limit) {
      let client: PoolClient | undefined;
      try {
        client = await pool.connect();
        const { rows } = await client.query(
          "SELECT id,subject,payload FROM game_core.outbox WHERE published_at IS NULL ORDER BY created_at,id LIMIT $1",
          [Math.min(limit, 100)]
        );
        return rows.map(({ id, subject, payload }) => ({ id, subject, payload }));
      } catch (error) {
        throw failure(error);
      } finally {
        client?.release();
      }
    },
    async markOutboxPublished(id) {
      await pool.query(
        "UPDATE game_core.outbox SET published_at=clock_timestamp() WHERE id=$1 AND published_at IS NULL",
        [id]
      );
    },
  };
}
