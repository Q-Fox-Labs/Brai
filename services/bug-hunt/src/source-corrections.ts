// ABOUTME: Находит единственное явное уточнение того же источника для исходной заявки.
// ABOUTME: Вывод по существу и активное расследование сохраняют приоритет.
export const matchingCorrections = `, latest AS (
 SELECT DISTINCT ON (owner_id,case_id,case_revision) owner_id,case_id,case_revision,state,result
 FROM diagnostics WHERE case_id=ANY($3::uuid[]) ORDER BY owner_id,case_id,case_revision,created_at DESC,id DESC
), corrections AS (
 SELECT original.owner_id,original.case_id AS original_case,n.case_id AS successor,n.id AS report_id,
        n.registered_at,count(*) OVER (PARTITION BY original.owner_id,original.case_id) AS successors,
        original.actor_id=n.actor_id AND c.source=updated.source AS same_source,updated.review_state AS successor_state
 FROM report original JOIN report n ON n.installation_id=original.installation_id AND n.owner_id=original.owner_id
   AND lower(n.observation->>'supersedes_report_id')=original.id::text AND n.case_id<>original.case_id
 JOIN bug_case c ON c.id=original.case_id AND c.owner_id=original.owner_id AND c.installation_id=$1
 JOIN bug_case updated ON updated.id=n.case_id AND updated.owner_id=n.owner_id AND updated.installation_id=$1
 WHERE original.installation_id=$1 AND original.case_id=ANY($3::uuid[])
) SELECT c.id,c.owner_id,c.revision,ref.successor,ref.report_id,ref.registered_at
 FROM bug_case c JOIN corrections ref ON ref.owner_id=c.owner_id AND ref.original_case=c.id
 LEFT JOIN latest d ON (d.owner_id,d.case_id,d.case_revision)=(c.owner_id,c.id,c.revision)
 WHERE c.installation_id=$1 AND c.review_state<>'archived' AND ref.successors=1 AND ref.same_source AND ref.successor_state<>'archived'
 AND (d.case_id IS NULL OR d.state='failed' OR (d.state='completed' AND d.result->>'verdict'='insufficient_evidence'))
 ORDER BY c.id FOR UPDATE OF c`;
