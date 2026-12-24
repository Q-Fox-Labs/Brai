// ABOUTME: Проверяет разделение выпусков и запрет чужого подтверждения события.
// ABOUTME: Не читает рабочие конфигурации и не обращается к очередям.
import {test} from "node:test";
import assert from "node:assert/strict";
import {releaseInventory,currentAuthority} from "../dist/current-authority.js";
import {journalEvidenceMatches,matchesJournalEvent} from "../dist/investigation-contract.js";

const sha="a".repeat(40);
const inventory={environment:"RELEASE",components:{"bug-hunt":sha,hermes:sha}};
test("RELEASE accepts only installed versions without DEV evidence or executable paths",()=>{
 assert.deepEqual(releaseInventory(inventory),inventory);
 for(const patch of [{environment:"DEV"},{components:{}},{components:{"bug-hunt":"bad"}},
  {checks:[]},{payloads:{}},{replays:{}},{operations:{}},{tools:{}}]){
  assert.throws(()=>releaseInventory({...inventory,...patch}),/CURRENT_AUTHORITY_INVALID/);
 }
 const path="/etc/brai-release-bug-hunt-investigator/worker.json";
 for(const fd of [undefined,"0","-1","1","2","4.5","/tmp/file"])
  assert.throws(()=>currentAuthority(path,fd),/CURRENT_AUTHORITY_INVALID|MISSING_ACCEPTED_INSTALLATION/);
 assert.throws(()=>currentAuthority("/tmp/worker.json","4"),/CURRENT_AUTHORITY_INVALID/);
});
test("event receipt must agree with installation, observation, target and commit",()=>{
 for(const [id,env,other] of [["brai-release","RELEASE","DEV"],["dev-fixture","DEV","RELEASE"]]){
  const fact=JSON.stringify({environment:env,commit_sha:sha});
  assert.ok(matchesJournalEvent(id,env,env,sha,fact));
  assert.ok(matchesJournalEvent(id,"unspecified",undefined,sha,fact));
  assert.ok(!matchesJournalEvent(id,other,env,sha,fact));
  assert.ok(!matchesJournalEvent(id,env,other,sha,fact));
  assert.ok(!matchesJournalEvent(id,env,env,sha,fact.replace(env,other)));
  assert.ok(!matchesJournalEvent(id,env,env,"b".repeat(40),fact));
 }
});

test("mixed or missing service identity cannot attest the selected installation",()=>{
 const row=unit=>({source:"ansible:read_brai_bug_hunt_diagnostics",fact:JSON.stringify({fact:{unit}})});
 const good=row("brai-hermes-release.service"),foreign=row("brai-hermes-dev.service");
 assert.ok(journalEvidenceMatches("brai-release","hermes",[good]));
 for(const wrong of [foreign,row(undefined),row("brai-release-web"),{...good,fact:"bad"}])
  assert.ok(!journalEvidenceMatches("brai-release","hermes",[good,wrong]));
});
