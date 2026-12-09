// ABOUTME: Runs the Inbox schema migration and grants append-only runtime access.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

export async function migrate(pool: Pool, runtime: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(runtime)) throw new Error('INVALID_RUNTIME_ROLE');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('brai.inbox.migrate', 0))`);
    const identity = (await db.query<{ role: string; owner: string }>(`
      SELECT current_user AS role, pg_get_userbyid(datdba) AS owner
      FROM pg_database WHERE datname=current_database()`)).rows[0];
    if (identity.role !== identity.owner || identity.role === runtime) throw new Error('DEDICATED_DATABASE_OWNER_REQUIRED');
    const allowed = await db.query(`
      SELECT 1 FROM pg_roles WHERE rolname=$1 AND rolcanlogin
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)`, [runtime]);
    if (allowed.rowCount !== 1) throw new Error('UNSAFE_RUNTIME_ROLE');
    await db.query(await readFile(new URL('../migrations/001.sql', import.meta.url), 'utf8'));
    await db.query(await readFile(new URL('../migrations/002-telegram-index.sql', import.meta.url), 'utf8'));
    await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await db.query(`REVOKE ALL ON SCHEMA inbox FROM "${runtime}"`);
    await db.query(`REVOKE ALL ON ALL TABLES IN SCHEMA inbox FROM "${runtime}"`);
    await db.query(`GRANT USAGE ON SCHEMA inbox TO "${runtime}"`);
    await db.query(`GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA inbox TO "${runtime}"`);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const connectionString = process.env.INBOX_OWNER_DATABASE_URL;
  const role = process.env.INBOX_RUNTIME_ROLE;
  if (!connectionString || !role) throw new Error('MISSING_INBOX_MIGRATION_CONFIG');
  const pool = new Pool({ connectionString, max: 1 });
  try {
    await migrate(pool, role);
  } catch {
    console.error('INBOX_MIGRATION_FAILED');
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
