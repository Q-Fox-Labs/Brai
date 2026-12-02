// ABOUTME: Устанавливает схему Welcome в отдельной БД под ролью владельца.
// ABOUTME: Рабочий процесс не выполняет DDL.
import {readFile} from 'node:fs/promises';
import pg from 'pg';
const url=process.env.WELCOME_MIGRATION_DATABASE_URL;
const role=process.env.WELCOME_DATABASE_ROLE;
if(!url || !/^[a-z_][a-z_0-9]*$/.test(role??'')) throw Error('WELCOME_MIGRATION_CONFIG');
const pool=new pg.Pool({connectionString:url});
const db=await pool.connect();
try {
 await db.query('BEGIN');
 await db.query("SELECT pg_advisory_xact_lock(hashtext('brai-welcome-schema'))");
 const {rows:[state]}=await db.query("SELECT to_regclass('welcome.settings') IS NULL AS fresh");
 await db.query(await readFile(new URL('../migrations/001.sql',import.meta.url),'utf8'));
 if(state.fresh&&process.env.WELCOME_ENABLE_ON_FIRST_INSTALL==='true'){
  await db.query('UPDATE welcome.settings SET enabled=true WHERE singleton');
 }
 await db.query(`GRANT USAGE ON SCHEMA welcome TO "${role}";
  GRANT SELECT,INSERT,UPDATE ON ALL TABLES IN SCHEMA welcome TO "${role}";`);
 await db.query('COMMIT');
} catch (error) {
 await db.query('ROLLBACK').catch(()=>{});
 throw error;
} finally { db.release(); await pool.end(); }
