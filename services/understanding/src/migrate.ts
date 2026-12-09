// ABOUTME: Создаёт схему Понимания отдельной owner-ролью.
// ABOUTME: Runtime имеет DML только собственных таблиц и не выдаёт права.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

export async function migrate(pool: Pool, role: string) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw Error('INVALID_RUNTIME_ROLE');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    await db.query('SELECT pg_advisory_xact_lock(742185108)');
    const identity = (await db.query('SELECT current_user AS role, ' +
      '(SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname=current_database()) AS owner')).rows[0];
    if (identity.role !== identity.owner || identity.role === role) throw Error('DEDICATED_DATABASE_OWNER_REQUIRED');
    const allowed = (await db.query('SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls FROM pg_roles WHERE rolname=$1',
      [role])).rows[0];
    if (!allowed || Object.values(allowed).some(Boolean) || (await db.query(
      'SELECT 1 FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=$1)', [role])).rowCount) {
      throw Error('UNSAFE_RUNTIME_ROLE');
    }
    await db.query(await readFile(new URL('../migrations/001.sql', import.meta.url), 'utf8'));
    await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await db.query('REVOKE ALL ON ALL TABLES IN SCHEMA understanding FROM "' + role + '"');
    await db.query('GRANT USAGE ON SCHEMA understanding TO "' + role + '"');
    await db.query('GRANT SELECT,INSERT ON understanding.runs,understanding.representations,understanding.outbox TO "' + role + '"');
    await db.query('GRANT UPDATE(next_run_at,last_failure,checkpoint,outcome,result,ready_result) ON understanding.runs TO "' + role + '"');
    await db.query('GRANT UPDATE(next_publish_at,published_at) ON understanding.outbox TO "' + role + '"');
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { UNDERSTANDING_OWNER_DATABASE_URL: connectionString, UNDERSTANDING_RUNTIME_ROLE: role } = process.env;
  if (!connectionString || !role) throw Error('MISSING_MIGRATION_CONFIG');
  const pool = new Pool({ connectionString });
  try { await migrate(pool, role); } finally { await pool.end(); }
}
