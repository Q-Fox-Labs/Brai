// ABOUTME: Строит реестр подтверждённых проблем из расследований текущих ревизий карточек.
// ABOUTME: Привязки проверяющего и квитанции одного сценария отделены от предложений сходства.
export const problemMembers = `, keyed AS (
 SELECT d.*,c.component_id,
        CASE WHEN d.current_check IS NOT NULL AND (c.component_id,d.result->'evidence'->0->>'source') IN
          (('agent','admin:mixed-ordinary:compose-mode'),('agent','agent:read-state:parallel-open'),('hermes','hermes:telegram:prepared-voice-join'),('dialogues','dialogues:mcp:readonly-unknown-outcome'))
           AND NOT coalesce((SELECT excluded_from_auto FROM grouping_decision
            WHERE installation_id=c.installation_id AND owner_id=c.owner_id AND case_id=c.id ORDER BY revision DESC LIMIT 1),false)
          THEN md5(jsonb_build_array(c.installation_id,c.owner_id,c.component_id,d.result->'scope',
                 d.result->'evidence'->0->>'source',d.result->'evidence'->0->>'fact')::text)::uuid END AS scenario_id
 FROM diagnostics d JOIN bug_case c ON c.id=d.case_id AND c.owner_id=d.owner_id AND c.installation_id=$1
), latest AS (
 SELECT DISTINCT ON (owner_id,case_id,case_revision) *
 FROM keyed ORDER BY owner_id,case_id,case_revision,created_at DESC,id DESC
), cases AS (
 SELECT c.id,c.owner_id,c.title,c.source,c.component_id,c.review_state,c.registered_at,
        CASE WHEN d.state='completed' AND d.result IS NOT NULL THEN d.id END AS investigation_id,
        EXISTS(SELECT FROM rechecks r WHERE r.id=d.id) AS recheck,
        d.result->>'verdict' AS verdict,d.result->'scope' AS scope,d.batch_id,d.current_check,
        d.scenario_id,
        (attested.result->>'problem_id')::uuid AS attested_problem,attested.result->>'explanation' AS explanation
 FROM bug_case c LEFT JOIN latest d ON (d.owner_id,d.case_id,d.case_revision)=(c.owner_id,c.id,c.revision)
 LEFT JOIN verification_mutation attested ON attested.installation_id=c.installation_id AND attested.owner_id=c.owner_id
  AND attested.actor_id=d.actor_id AND attested.request_id=d.id::text AND attested.operation='diagnostic-problem-link'
 WHERE c.installation_id=$1
), repeats AS (
 SELECT c.owner_id,c.id,first_value(c.id) OVER proof AS representative,count(*) OVER proof AS amount
 FROM cases c JOIN latest d ON d.owner_id=c.owner_id AND d.id=c.investigation_id
 WHERE c.verdict='confirmed' AND c.review_state<>'archived' AND d.signature_hash IS NOT NULL
   AND d.signature_canonical IS NOT NULL AND d.signature_canonical::jsonb->'values'->>'target_environment' IN ('DEV','RELEASE','PROD')
   AND c.attested_problem IS NULL AND NOT coalesce((SELECT excluded_from_auto FROM grouping_decision
     WHERE installation_id=$1 AND owner_id=c.owner_id AND case_id=c.id ORDER BY revision DESC LIMIT 1),false)
   AND NOT EXISTS (SELECT FROM group_membership WHERE installation_id=$1 AND owner_id=c.owner_id AND case_id=c.id AND method='manual')
 WINDOW proof AS (PARTITION BY c.owner_id,d.signature_hash,d.signature_canonical,d.result
    ORDER BY d.finished_at,d.id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
), replaced AS (
 SELECT c.owner_id,c.id,(v.result->>'successor')::uuid AS successor
 FROM cases c JOIN verification_mutation v ON v.installation_id=$1 AND v.owner_id=c.owner_id
 AND v.request_id=c.investigation_id::text AND v.operation='diagnostic-result'
 WHERE c.verdict='superseded' AND v.result->>'successor' IS NOT NULL
), history AS (
 -- Нельзя выдать старый адрес группы новой одиночной проблеме после разделения.
 SELECT d.*, count(*) OVER (PARTITION BY owner_id,batch_id) AS batch_size,
   CASE d.result->'evidence'->0->>'source'
    WHEN 'functional-check:dev:recovery-duplicate' THEN 'hermes:telegram:duplicate-recovery'
    ELSE d.result->'evidence'->0->>'source' END AS origin,
   (SELECT item->>'fact' FROM jsonb_array_elements(d.result->'evidence') item
     WHERE item->>'source'='bug-hunt:current-functional-check' LIMIT 1) AS seal
 FROM keyed d WHERE d.state='completed'
), combined AS (
 SELECT owner_id,scenario_id FROM history WHERE scenario_id IS NOT NULL AND result->>'verdict'='confirmed'
 GROUP BY owner_id,scenario_id HAVING count(DISTINCT case_id)>1
), continuity AS (
 SELECT h.owner_id,h.case_id,h.batch_id::uuid AS batch,h.created_at,h.id,
   CASE WHEN h.component_id='dialogues' THEN h.batch_id::uuid ELSE coalesce(h.scenario_id,h.batch_id::uuid) END AS address,
   count(*) FILTER (WHERE (h.batch_size<>1 OR mix.scenario_id IS NOT NULL) OR h.current_check IS NULL OR h.batch_id IS NULL
    OR h.result->>'verdict' IS DISTINCT FROM 'confirmed' OR h.origin IS DISTINCT FROM now.origin
    OR h.actor_id<>now.actor_id OR h.seal IS NULL OR CASE WHEN h.current_check IS NOT NULL
     THEN h.seal::jsonb->>'environment' IS DISTINCT FROM now.seal::jsonb->>'environment' ELSE true END
    OR EXISTS (SELECT FROM verification_mutation l WHERE l.installation_id=$1 AND l.owner_id=h.owner_id
      AND l.operation='diagnostic-problem-link' AND l.request_id=h.id::text))
    OVER (PARTITION BY h.owner_id,h.case_id ORDER BY h.created_at DESC,h.id DESC) AS breaks
 FROM cases c JOIN history now ON now.id=c.investigation_id AND now.owner_id=c.owner_id
 JOIN history h ON h.owner_id=c.owner_id AND h.case_id=c.id AND h.case_revision=now.case_revision
 LEFT JOIN combined mix ON mix.owner_id=h.owner_id AND mix.scenario_id=h.scenario_id
 WHERE c.verdict='confirmed' AND c.attested_problem IS NULL
   AND now.current_check IS NOT NULL AND now.origin IS NOT NULL AND now.seal IS NOT NULL
   AND NOT EXISTS (SELECT FROM group_membership WHERE installation_id=$1 AND owner_id=c.owner_id
     AND case_id=c.id AND method='manual')
), stable AS (
 SELECT owner_id,case_id,batch,address,first_value(address) OVER
  (PARTITION BY owner_id,case_id ORDER BY created_at,id) AS initial
 FROM continuity WHERE breaks=0
), shared_checks AS (
 SELECT owner_id,id,component_id,batch_id::uuid AS batch,scenario_id
 FROM cases WHERE current_check->>'representative' IS NOT NULL AND batch_id IS NOT NULL AND verdict='confirmed'
), links AS (
 SELECT c.owner_id,c.id,m.group_id AS link FROM cases c JOIN group_membership m
 ON (m.installation_id,m.owner_id,m.case_id)=($1,c.owner_id,c.id) WHERE m.method='manual'
 UNION ALL
 SELECT sc.owner_id,sc.id,coalesce(s.initial,CASE WHEN component_id='dialogues' THEN sc.batch ELSE coalesce(scenario_id,sc.batch) END)
 FROM shared_checks sc LEFT JOIN stable s ON s.owner_id=sc.owner_id AND s.case_id=sc.id AND s.batch=sc.batch
 UNION ALL
 -- Ссылки Диалогов уже выданы по ID проверки. Объединяем по доказательству, сохраняя все эти адреса.
 SELECT owner_id,id,representative FROM (
   SELECT owner_id,id,batch,(min(batch::text) OVER (PARTITION BY owner_id,scenario_id))::uuid AS representative
   FROM shared_checks WHERE component_id='dialogues' AND scenario_id IS NOT NULL
 ) dialogue_checks WHERE batch<>representative
 UNION ALL
 SELECT owner_id,id,representative FROM repeats WHERE amount>1
 UNION ALL
 SELECT owner_id,id,attested_problem FROM cases WHERE verdict='confirmed' AND attested_problem IS NOT NULL
), adjacent AS (
 SELECT DISTINCT x.owner_id,x.link AS a,y.link AS b FROM links x JOIN links y
 ON x.owner_id=y.owner_id AND x.id=y.id AND x.link<>y.link
), connected(owner_id,seed,link) AS (
 SELECT DISTINCT owner_id,link,link FROM links
 UNION SELECT n.owner_id,n.seed,a.b FROM connected n JOIN adjacent a ON a.owner_id=n.owner_id AND a.a=n.link
), roots AS (
 SELECT owner_id,seed,min(link::text)::uuid AS problem_id FROM connected GROUP BY owner_id,seed
), aliases AS (
 SELECT * FROM roots
 UNION ALL
 SELECT s.owner_id,s.address,r.problem_id FROM stable s JOIN roots r ON r.owner_id=s.owner_id AND r.seed=s.initial
 WHERE s.address<>s.initial
), grouped AS (
 SELECT DISTINCT l.owner_id,l.id,a.problem_id FROM links l JOIN aliases a ON a.owner_id=l.owner_id AND a.seed=l.link
), primary_members AS (
 SELECT c.*,coalesce(g.problem_id,c.id) AS problem_id FROM cases c LEFT JOIN grouped g USING(owner_id,id)
), original_sources(owner_id,id,problem_id) AS (
 SELECT r.owner_id,r.id,successor.problem_id FROM replaced r JOIN primary_members successor
   ON successor.owner_id=r.owner_id AND successor.id=r.successor AND successor.verdict='confirmed' AND successor.review_state<>'archived'
 UNION
 SELECT r.owner_id,r.id,s.problem_id FROM replaced r JOIN original_sources s ON s.owner_id=r.owner_id AND s.id=r.successor
), members AS (
 SELECT * FROM primary_members UNION
 SELECT c.*,s.problem_id FROM original_sources s JOIN cases c ON c.owner_id=s.owner_id AND c.id=s.id
), problems AS (
 SELECT owner_id,problem_id, count(*)::int AS member_count,
   count(*) FILTER (WHERE verdict='confirmed' AND review_state<>'archived' AND NOT recheck)::int AS confirmed_count,
   (array_agg(coalesce(explanation,title) ORDER BY recheck,(explanation IS NOT NULL) DESC,registered_at DESC,id DESC)
     FILTER (WHERE verdict='confirmed' AND review_state<>'archived'))[1] AS title,
   overlay(overlay(md5(coalesce(string_agg(investigation_id::text,',' ORDER BY investigation_id)
     FILTER (WHERE verdict='confirmed' AND review_state<>'archived' AND NOT recheck),
     string_agg(investigation_id::text,',' ORDER BY investigation_id) FILTER (WHERE verdict='confirmed' AND review_state<>'archived'))) placing '3' from 13 for 1) placing '8' from 17 for 1)::uuid AS task_id,
   date_trunc('milliseconds',max(registered_at)) AS updated_at
 FROM members GROUP BY owner_id,problem_id
 HAVING bool_or(verdict='confirmed' AND review_state<>'archived')
)`;

export const problemListQuery = `SELECT problem_id AS id,title,member_count,confirmed_count,updated_at
 FROM problems p WHERE EXISTS (SELECT FROM members m
  WHERE m.owner_id=p.owner_id AND m.problem_id=p.problem_id AND m.verdict='confirmed' AND m.review_state<>'archived'
    AND NOT EXISTS (SELECT FROM rechecks r WHERE r.id=m.investigation_id))
 AND NOT EXISTS (SELECT FROM verification_mutation done
  WHERE done.installation_id=$1 AND done.owner_id=p.owner_id AND done.operation='problem-installed'
  AND done.request_id=p.task_id::text) AND ($3::timestamptz IS NULL OR (updated_at,problem_id)<($3::timestamptz,$4::uuid))
 ORDER BY updated_at DESC,problem_id DESC LIMIT $5`;

export const problemCasesQuery = `SELECT m.id,m.title,p.title AS problem_title,m.source,m.component_id,m.investigation_id,CASE WHEN m.recheck THEN 'recheck' ELSE m.verdict END AS verdict,
 m.scope,date_trunc('milliseconds',m.registered_at) AS updated_at,r.id AS report_id
 FROM members m JOIN problems p USING (owner_id,problem_id)
 JOIN LATERAL (SELECT id FROM report WHERE (installation_id,owner_id,case_id)=($1,m.owner_id,m.id) ORDER BY registered_at,id LIMIT 1) r ON true
 WHERE (m.problem_id=$6::uuid OR EXISTS (SELECT FROM aliases a WHERE a.owner_id=m.owner_id AND a.seed=$6::uuid AND a.problem_id=m.problem_id)) AND ($3::timestamptz IS NULL OR
 (date_trunc('milliseconds',m.registered_at),m.id)<($3::timestamptz,$4::uuid))
 ORDER BY date_trunc('milliseconds',m.registered_at) DESC,m.id DESC LIMIT $5`;

export const problemFindingQuery = `SELECT d.id,d.case_id,d.result FROM members m
 JOIN problems p USING(owner_id,problem_id) JOIN latest d ON d.owner_id=m.owner_id AND d.id=m.investigation_id
 WHERE d.id=$4::uuid AND (p.problem_id=$3::uuid OR EXISTS
   (SELECT FROM aliases a WHERE a.owner_id=m.owner_id AND a.seed=$3::uuid AND a.problem_id=m.problem_id))`;

export function problemTaskQuery(withMembers=false) {
 const snapshot=withMembers ? `, (SELECT jsonb_agg(jsonb_build_object('case_id',m.id,
   'investigation_id',m.investigation_id,'verdict',m.verdict,'scope',m.scope) ORDER BY m.id)
   FROM members m WHERE (m.owner_id,m.problem_id)=(p.owner_id,p.problem_id)
    AND NOT m.recheck AND m.review_state<>'archived') AS members` : "";
 return `SELECT p.owner_id,p.problem_id,p.task_id,done.result AS installation${snapshot} FROM problems p
 LEFT JOIN verification_mutation done ON done.installation_id=$1 AND done.owner_id=p.owner_id
  AND done.operation='problem-installed' AND done.request_id=p.task_id::text
 WHERE (p.confirmed_count>0 OR done.request_id IS NOT NULL) AND (p.problem_id=$3::uuid OR EXISTS (SELECT FROM aliases a
  WHERE a.owner_id=p.owner_id AND a.seed=$3::uuid AND a.problem_id=p.problem_id))`;
}
