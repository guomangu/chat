import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LoopGuard, ZeroProgressWatchdog, normalizeAction } from './loop-guard.mjs';
import { archiveAndSummarize, redactSecrets } from './process-exec.mjs';
import { buildRuntimeConfig } from './config-runtime.mjs';
import { StateStore } from './state-store.mjs';
import { validateOwnership, createIntegrationWorktree, finalizeIntegration, removeWorktree } from './lane-isolation.mjs';
import { appendLearnings, auditAiDocs, selectRelevantDocs } from './doc-gardener.mjs';
import { runIsolatedBatch } from './wave-pipeline.mjs';

export async function runRuntimeTests({tempRealDataDir,tempNonGitDir,tempWorkDir,tempIsolationRepo}) {
const loopGuard = new LoopGuard();
assert.equal(loopGuard.record({command:'npm test',exitCode:1,stderr:'failed'}).warning,false);
assert.equal(loopGuard.record({command:'npm test',exitCode:1,stderr:'failed'}).warning,true);
assert.equal(loopGuard.record({command:'npm test',exitCode:1,stderr:'failed'}).status,'failed_loop_detected');
const cycleGuard = new LoopGuard();
for (const command of ['A','B','A','B']) assert.equal(cycleGuard.record({command,exitCode:0}).stop,false);
const cycleResult=cycleGuard.record({command:'A',exitCode:0});
assert.equal(cycleResult.status,'failed_loop_detected'); assert.equal(cycleResult.loop_pattern.length,2);
assert.equal(normalizeAction('pid=12345 /tmp/run-12345 localhost:9222'), 'pid=<pid> <tmp> localhost:<port>');
let fakeNow=0; const watchdog=new ZeroProgressWatchdog({maxNoProgressMs:1000,now:()=>fakeNow});
watchdog.observe('same'); fakeNow=1001; assert.equal(watchdog.observe('same').status,'failed_no_progress');
assert.equal(watchdog.observe('same',{longOperationActive:true}),null);
const secretEnv={GITHUB_TOKEN:'ghp_example_secret_123'};
assert.ok(!redactSecrets('token=ghp_example_secret_123',secretEnv).includes('ghp_example_secret_123'));
const logResult=archiveAndSummarize(Array.from({length:3000},(_,i)=>`line ${i}`).join('\n'),{cwd:tempNonGitDir,jobId:'unit',sequence:1,maxChars:4000,env:secretEnv});
assert.ok(logResult.archived_path); assert.ok(logResult.output.length<=4000); assert.ok(fs.existsSync(logResult.archived_path));
const runtime=buildRuntimeConfig({GITHUB_TOKEN:'secret',NEON_TESTER_ADMIN_PASSWORD:'secret',CODEX_DEFAULT_MAX_COMMANDS:'900'});
assert.equal(runtime.CODEX_DEFAULT_MAX_COMMANDS,120); assert.ok(!JSON.stringify(runtime).includes('secret'));
const stateStore=new StateStore(path.join(tempRealDataDir,'state-test'));
stateStore.transition('PREFLIGHT');stateStore.transition('ORCHESTRATOR_PLAN');stateStore.transition('WORKERS_RUNNING');
stateStore.write({state:'WORKERS_RUNNING',jobs:{'job-a':{status:'running',heartbeat_at:new Date(0).toISOString()}}});
assert.deepEqual(stateStore.staleJobs(1000,2000),['job-a']);
assert.throws(()=>stateStore.transition('COMPLETED'));
fs.writeFileSync(path.join(tempWorkDir,'src','outside.js'),'x');
assert.deepEqual(validateOwnership(tempWorkDir,['src/a.js']).rejected_paths,['src/outside.js']);
const docsDir=path.join(tempRealDataDir,'doc-project','docs','ai');fs.mkdirSync(path.join(docsDir,'domains'),{recursive:true});
fs.writeFileSync(path.join(docsDir,'INDEX.md'),'# Notes\n\n`ARCHITECTURE_MAP.md`\n`PITFALLS_AND_FIXES.md`\n`BEST_PRACTICES.md`\n`domains/auth.md`\n');
for(const name of ['ARCHITECTURE_MAP.md','PITFALLS_AND_FIXES.md','BEST_PRACTICES.md'])fs.writeFileSync(path.join(docsDir,name),'# Note\n\nRule for src/auth/**\n');
fs.writeFileSync(path.join(docsDir,'domains','auth.md'),'# Auth\n\nFor src/auth/**');
const learning=appendLearnings(path.dirname(path.dirname(docsDir)),[{kind:'PITFALL',scope_paths:['src/auth/**'],rule:'Use the tested command',symptom:'A failed test',root_cause:'Wrong setup'}],{wave_id:'w1',role:'worker'});
assert.equal(learning.added,1); assert.ok(auditAiDocs(path.dirname(path.dirname(docsDir))).ok);
assert.ok(selectRelevantDocs(path.dirname(path.dirname(docsDir)),['src/auth/**']).some(x=>x.path.endsWith('domains/auth.md')));
execFileSync('git',['init','-q'],{cwd:tempIsolationRepo});
execFileSync('git',['config','user.email','test@local'],{cwd:tempIsolationRepo});
execFileSync('git',['config','user.name','Test'],{cwd:tempIsolationRepo});
fs.mkdirSync(path.join(tempIsolationRepo,'src'),{recursive:true});
fs.writeFileSync(path.join(tempIsolationRepo,'src','base.js'),'export const base = true;\n');
execFileSync('git',['add','.'],{cwd:tempIsolationRepo});execFileSync('git',['commit','-qm','base'],{cwd:tempIsolationRepo});
const integration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-wave');
const laneTasks=['a','b','c'].map((id)=>({id,lane:`lane-${id}`,task:'write one file',allowed_paths:[`src/${id}.txt`],readonly_paths:['src/base.js']}));
const fakeRunner={async runBatch({tasks}){const results=await Promise.all(tasks.map(async(task)=>{await Promise.resolve();fs.writeFileSync(path.join(task.cwd,`src/${task.id}.txt`),`lane ${task.id}\n`);return {id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[{path:`src/${task.id}.txt`}]}}};}));return {status:'completed',summary:{total:tasks.length},results};}};
const isolated=await runIsolatedBatch(fakeRunner,integration.path,path.join(tempRealDataDir,'worktrees'),'unit-wave',laneTasks,{},()=>{});
assert.equal(isolated.batch.status,'completed');
for(const id of ['a','b','c'])assert.equal(fs.readFileSync(path.join(integration.path,'src',`${id}.txt`),'utf8'),`lane ${id}\n`);
assert.equal(finalizeIntegration(tempIsolationRepo,integration.branch).passed,true);
removeWorktree(tempIsolationRepo,integration);
for(const id of ['a','b','c'])assert.ok(fs.existsSync(path.join(tempIsolationRepo,'src',`${id}.txt`)));
const unsafeIntegration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-unsafe');
const unsafeBatch=await runIsolatedBatch({async runBatch({tasks}){const task=tasks[0];fs.writeFileSync(path.join(task.cwd,'src/outside.js'),'unauthorized');return {status:'completed',summary:{total:1},results:[{id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true},observed_evidence:{files_changed:[{path:'src/outside.js'}]}}}]};}},unsafeIntegration.path,path.join(tempRealDataDir,'worktrees'),'unit-unsafe',[{id:'unsafe',lane:'unsafe-lane',task:'edit only allowed file',allowed_paths:['src/allowed.js']}],{},()=>{});
assert.equal(unsafeBatch.batch.status,'failed');assert.equal(unsafeBatch.batch.results[0].report.status,'guard_blocked');
assert.ok(!fs.existsSync(path.join(unsafeIntegration.path,'src/outside.js')));removeWorktree(tempIsolationRepo,unsafeIntegration);
console.log('PASS 0a: Loop guard, output redaction, runtime config, FSM, ownership and docs gardener');
}

export function runCadenceTest(portableRoot) {

const sessionStateFile=path.join(portableRoot,'.neon','state.json');
const priorState=fs.existsSync(sessionStateFile)?fs.readFileSync(sessionStateFile,'utf8'):null;
fs.mkdirSync(path.dirname(sessionStateFile),{recursive:true});
fs.writeFileSync(sessionStateFile,JSON.stringify({session_started_at:new Date().toISOString()}));
try {
  const tick=spawnSync(process.execPath,[path.join(portableRoot,'bin','neon-wait-jobs'),'--jobs','cadence-unit-job','--max-wait','100'],{
    cwd:portableRoot,encoding:'utf8',timeout:12_000,
    env:{...process.env,NEON_ORCHESTRATOR_INTERVAL_MIN:'0.1',NEON_DEV_HOURS:'1'},
  });
  assert.equal(tick.status,10,`Expected orchestrator tick exit 10; got ${tick.status}: ${tick.stderr}`);
  const tickReport=JSON.parse(tick.stdout);
  assert.equal(tickReport.status,'orchestrator_tick_due');
  assert.ok(tickReport.active_jobs.some((j)=>j.job_id==='cadence-unit-job'));
  assert.ok(tickReport.elapsed_sec>=5 && tickReport.elapsed_sec<=10);
  console.log('PASS 0c: neon-wait-jobs returns an orchestrator tick at the configured cadence');
} finally {
  if(priorState===null)fs.rmSync(sessionStateFile,{force:true}); else fs.writeFileSync(sessionStateFile,priorState);
}
}
