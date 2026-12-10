// ABOUTME: Устанавливает схему Timeline из отдельного подключения владельца.
// ABOUTME: Приложению доступны только строки своего профиля.
import pg from 'pg';
import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
export async function migrate(client,role){
  if(!/^[a-z_][a-z_0-9]{0,62}$/.test(role))throw Error('INVALID_ROLE');
  const {rows}=await client.query('SELECT current_user AS owner,pg_get_userbyid(datdba) AS db_owner,rolsuper OR rolcreaterole OR rolcreatedb OR rolbypassrls OR rolreplication OR EXISTS(SELECT 1 FROM pg_auth_members WHERE member=r.oid) AS unsafe FROM pg_database,pg_roles r WHERE datname=current_database() AND r.rolname=$1',[role]);
  if(!rows[0]||rows[0].unsafe||role===rows[0].owner||rows[0].owner!==rows[0].db_owner)throw Error('UNSAFE_ROLE');
  await client.query('BEGIN');
  try {
    await client.query(await readFile(new URL('../migrations/001.sql',import.meta.url),'utf8'));
    await client.query('REVOKE ALL ON SCHEMA timeline FROM PUBLIC');
    await client.query('GRANT USAGE ON SCHEMA timeline TO '+role);
    await client.query('GRANT SELECT ON timeline.sys_sources TO '+role);
    await client.query('GRANT SELECT, INSERT, UPDATE ON timeline.events,timeline.recipients TO '+role);
    await client.query('GRANT SELECT, INSERT ON timeline.commands TO '+role);
    await client.query('GRANT SELECT, INSERT, DELETE ON timeline.deliveries TO '+role);
    await client.query('GRANT USAGE ON ALL SEQUENCES IN SCHEMA timeline TO '+role);
    await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const cfg=JSON.parse(await readFile(process.env.TIMELINE_CONFIG,'utf8'));
  const c=new pg.Client({connectionString:cfg.ownerDatabaseUrl});
  try{await c.connect();await migrate(c,cfg.appRole);}finally{await c.end();}
}
