import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LoopGuard, ZeroProgressWatchdog, normalizeAction } from './loop-guard.mjs';
import { archiveAndSummarize, redactSecrets } from './process-exec.mjs';
import { buildRuntimeConfig } from './config-runtime.mjs';
import { StateStore } from './state-store.mjs';
import { validateOwnership, createIntegrationWorktree, finalizeIntegration, removeWorktree } from './lane-isolation.mjs';
import { appendLearnings, auditAiDocs, selectRelevantDocs } from './doc-gardener.mjs';
import { runIsolatedBatch, runWavePipelineImpl } from './wave-pipeline.mjs';
import { CodexRunner } from './codex-runner.mjs';
import { runFrameworkPreflight } from './preflight.mjs';
import { workerEnvironment } from './runner-utils.mjs';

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
const priorSecrets={GITHUB_TOKEN:process.env.GITHUB_TOKEN,NEON_TESTER_ADMIN_EMAIL:process.env.NEON_TESTER_ADMIN_EMAIL,NEON_TESTER_ADMIN_PASSWORD:process.env.NEON_TESTER_ADMIN_PASSWORD};
Object.assign(process.env,{GITHUB_TOKEN:'ghp_worker_secret',NEON_TESTER_ADMIN_EMAIL:'qa@example.test',NEON_TESTER_ADMIN_PASSWORD:'qa-password'});
try { const workerEnv=workerEnvironment({});const testerEnv=workerEnvironment({secretProfile:'tester'});assert.equal(workerEnv.GITHUB_TOKEN,undefined);assert.equal(workerEnv.NEON_TESTER_ADMIN_PASSWORD,undefined);assert.equal(testerEnv.GITHUB_TOKEN,undefined);assert.equal(testerEnv.NEON_TESTER_ADMIN_EMAIL,'qa@example.test');assert.equal(testerEnv.NEON_TESTER_ADMIN_PASSWORD,'qa-password'); }
finally { for(const [key,value] of Object.entries(priorSecrets))if(value===undefined)delete process.env[key];else process.env[key]=value; }
const stateStore=new StateStore(path.join(tempRealDataDir,'state-test'));
stateStore.transition('PREFLIGHT');stateStore.transition('ORCHESTRATOR_PLAN');stateStore.transition('WORKERS_RUNNING');
stateStore.write({state:'WORKERS_RUNNING',jobs:{'job-a':{status:'running',heartbeat_at:new Date(0).toISOString()}}});
assert.deepEqual(stateStore.staleJobs(1000,2000),['job-a']);
const priorToken=process.env.GITHUB_TOKEN;process.env.GITHUB_TOKEN='ghp_runtime_test_secret';
try { stateStore.transition('INTEGRATING',{reason:'failed token=ghp_runtime_test_secret'});assert.ok(!fs.readFileSync(stateStore.eventsPath,'utf8').includes('ghp_runtime_test_secret')); }
finally { if(priorToken===undefined)delete process.env.GITHUB_TOKEN;else process.env.GITHUB_TOKEN=priorToken; }
assert.throws(()=>stateStore.transition('COMPLETED'));
fs.writeFileSync(path.join(tempWorkDir,'src','outside.js'),'x');
assert.deepEqual(validateOwnership(tempWorkDir,['src/a.js']).rejected_paths,['src/outside.js']);
const docsDir=path.join(tempRealDataDir,'doc-project','docs','ai');fs.mkdirSync(path.join(docsDir,'domains'),{recursive:true});
fs.writeFileSync(path.join(docsDir,'INDEX.md'),'# Notes\n\n`ARCHITECTURE_MAP.md`\n`PITFALLS_AND_FIXES.md`\n`BEST_PRACTICES.md`\n`domains/auth.md`\n');
for(const name of ['ARCHITECTURE_MAP.md','PITFALLS_AND_FIXES.md','BEST_PRACTICES.md'])fs.writeFileSync(path.join(docsDir,name),'# Note\n\nScope: `src/auth/**`\nRule for this area.\n');
fs.writeFileSync(path.join(docsDir,'domains','auth.md'),'# Auth\n\nScope: `src/auth/**`');
const learning=appendLearnings(path.dirname(path.dirname(docsDir)),[{kind:'PITFALL',scope_paths:['src/auth/**'],rule:'Use the tested command',symptom:'A failed test',root_cause:'Wrong setup'}],{wave_id:'w1',role:'worker'});
assert.equal(learning.added,1); assert.ok(auditAiDocs(path.dirname(path.dirname(docsDir))).ok);
assert.ok(selectRelevantDocs(path.dirname(path.dirname(docsDir)),['src/auth/**']).some(x=>x.path.endsWith('domains/auth.md')));
execFileSync('git',['init','-q'],{cwd:tempIsolationRepo});
execFileSync('git',['config','user.email','test@local'],{cwd:tempIsolationRepo});
execFileSync('git',['config','user.name','Test'],{cwd:tempIsolationRepo});
fs.mkdirSync(path.join(tempIsolationRepo,'src'),{recursive:true});
fs.writeFileSync(path.join(tempIsolationRepo,'src','base.js'),'export const base = true;\n');
fs.writeFileSync(path.join(tempIsolationRepo,'src','a.txt'),'base\n');
const projectAiDocs=path.join(tempIsolationRepo,'docs','ai');fs.mkdirSync(path.join(projectAiDocs,'domains'),{recursive:true});
fs.writeFileSync(path.join(projectAiDocs,'INDEX.md'),'# Project notes\n\n`BEST_PRACTICES.md`\n`domains/auth.md`\n');
fs.writeFileSync(path.join(projectAiDocs,'BEST_PRACTICES.md'),'# Best practices\n\nScope: `src/a.txt`\nUse the verified auth test command.\n');
fs.writeFileSync(path.join(projectAiDocs,'domains','auth.md'),'# Auth\n\nScope: `src/a.txt`\nPreserve the auth route contract.\n');
execFileSync('git',['add','.'],{cwd:tempIsolationRepo});execFileSync('git',['commit','-qm','base'],{cwd:tempIsolationRepo});
const preflight=runFrameworkPreflight(tempIsolationRepo,path.resolve('plugins/codex-executor/../..'));
assert.equal(preflight.ok,true);assert.equal(preflight.doc_curation_required,false);
fs.writeFileSync(path.join(tempIsolationRepo,'src','uncommitted.js'),'x');
assert.throws(()=>runFrameworkPreflight(tempIsolationRepo,path.resolve('plugins/codex-executor/../..')),/Git tree must be clean/);
fs.rmSync(path.join(tempIsolationRepo,'src','uncommitted.js'));
const integration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-wave');
const laneTasks=['a','b','c'].map((id)=>({id,lane:`lane-${id}`,task:'write one file',allowed_paths:[`src/${id}.txt`],readonly_paths:['src/base.js']}));
let injectedTasks=[];const fakeRunner={async runBatch({tasks}){injectedTasks=tasks;const results=await Promise.all(tasks.map(async(task)=>{await Promise.resolve();fs.writeFileSync(path.join(task.cwd,`src/${task.id}.txt`),`lane ${task.id}\n`);return {id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[{path:`src/${task.id}.txt`}]}}};}));return {status:'completed',summary:{total:tasks.length},results};}};
const isolated=await runIsolatedBatch(fakeRunner,integration.path,path.join(tempRealDataDir,'worktrees'),'unit-wave',laneTasks,{},()=>{});
assert.equal(isolated.batch.status,'completed');
assert.ok(injectedTasks[0].task.includes('Preserve the auth route contract.'));
assert.ok(injectedTasks[0].readonly_paths.includes('docs/ai/**'));
for(const id of ['a','b','c'])assert.equal(fs.readFileSync(path.join(integration.path,'src',`${id}.txt`),'utf8'),`lane ${id}\n`);
assert.equal(finalizeIntegration(tempIsolationRepo,integration.branch).passed,true);
removeWorktree(tempIsolationRepo,integration);
for(const id of ['a','b','c'])assert.ok(fs.existsSync(path.join(tempIsolationRepo,'src',`${id}.txt`)));
const unsafeIntegration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-unsafe');
const unsafeBatch=await runIsolatedBatch({async runBatch({tasks}){const task=tasks[0];fs.writeFileSync(path.join(task.cwd,'src/outside.js'),'unauthorized');return {status:'completed',summary:{total:1},results:[{id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true},observed_evidence:{files_changed:[{path:'src/outside.js'}]}}}]};}},unsafeIntegration.path,path.join(tempRealDataDir,'worktrees'),'unit-unsafe',[{id:'unsafe',lane:'unsafe-lane',task:'edit only allowed file',allowed_paths:['src/allowed.js']}],{},()=>{});
assert.equal(unsafeBatch.batch.status,'failed');assert.equal(unsafeBatch.batch.results[0].report.status,'guard_blocked');
assert.ok(!fs.existsSync(path.join(unsafeIntegration.path,'src/outside.js')));removeWorktree(tempIsolationRepo,unsafeIntegration);
const pipelineRunner={pluginRoot:path.resolve('plugins/codex-executor'),dataDir:path.join(tempRealDataDir,'pipeline-data'),jobsDir:path.join(tempRealDataDir,'pipeline-data','jobs'),jobs:new Map(),stateStore:new StateStore(path.join(tempRealDataDir,'pipeline-state')),
  normalizeAndValidateBatch({tasks}){return tasks.map(t=>({...t,readonly_paths:t.readonly_paths||[]}));},
  async runBatch({tasks}){const results=tasks.map(task=>{fs.writeFileSync(path.join(task.cwd,`src/${task.id}.txt`),`delivered ${task.id}\n`);return {id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[{path:`src/${task.id}.txt`}]},structured_output:{learnings:[{kind:'BEST_PRACTICE',scope_paths:task.allowed_paths,symptom:'A change was needed',root_cause:'The feature was absent',rule:'Add the feature and keep its contract stable',evidence_cmd:'mock verification (exit 0)',confidence:'HIGH'}]}}};});return {status:'completed',summary:{total:tasks.length},results};},
  async runTask(){return {status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[]},structured_output:{status:'COMPLETE',missing:[],summary:'All criteria passed.',evidence:[{criterion:'delivery',command_executed:'node verify.mjs',exit_code:0,evidence_excerpt:'passed',verdict:'PASS'}],learnings:[]}};}};
fs.mkdirSync(pipelineRunner.jobsDir,{recursive:true});
for(const wave of [1,2]){
  const waveTasks=['a','b'].map(id=>({id:`wave${wave}-${id}`,lane:`w${wave}-${id}`,task:'Deliver one isolated feature',allowed_paths:[`src/wave${wave}-${id}.txt`]}));
  const report=await runWavePipelineImpl(pipelineRunner,{cwd:tempIsolationRepo,tasks:waveTasks,tester:{lane:`qa-${wave}`},async:false},()=>{});
  assert.equal(report.status,'completed',report.worker_ack?.err);
  assert.equal(report.pipeline_summary.preflight.ok,true);
  if(wave===2){assert.equal(report.pipeline_summary.scheduled_curation,true);assert.equal(report.pipeline_summary.doc_curation_required,true);}
}
assert.equal(pipelineRunner.stateStore.read().completed_waves,2);
assert.equal(fs.readFileSync(path.join(tempIsolationRepo,'docs','ai','.inbox','learnings.jsonl'),'utf8').trim().split(/\r?\n/).length,4);
assert.match(fs.readFileSync(pipelineRunner.stateStore.eventsPath,'utf8'),/"state_to":"DOC_CURATION"/);
console.log('PASS 0g: two complete isolated waves collect learnings and trigger scheduled DOC_CURATION');
const fakeCodex=path.join(tempRealDataDir,'fake-codex');
fs.writeFileSync(fakeCodex,`#!/usr/bin/env node\nconst emit=(event)=>process.stdout.write(JSON.stringify(event)+'\\n');\nemit({type:'thread.started',thread_id:'mock-thread'});\nlet n=0;const timer=setInterval(()=>{n++;emit({type:'item.started',item:{type:'command_execution',command:'npm test'}});emit({type:'item.completed',item:{type:'command_execution',command:'npm test',exit_code:1,aggregated_output:'same failure'}});if(n===8)clearInterval(timer);},100);\n`);
fs.chmodSync(fakeCodex,0o755);
const priorCodexBin=process.env.CODEX_BIN;process.env.CODEX_BIN=fakeCodex;
try {
  const runner=new CodexRunner({pluginRoot:path.resolve('plugins/codex-executor'),dataDir:path.join(tempRealDataDir,'runner-data')});
  const loopReport=await runner.runTask({cwd:tempNonGitDir,task:'exercise loop guard',lane:'loop-unit',fresh_session:true,session_mode:'fresh',use_silent_worker_prompt:false,enforce_structured_output:false,strict_guard:true,timeout_sec:15});
  assert.equal(loopReport.status,'failed_loop_detected');
  assert.equal(loopReport.loop_result.status,'failed_loop_detected');
  assert.equal(loopReport.observed_evidence.commands_executed.length,3);
  assert.ok(loopReport.duration_ms<5000);
} finally {
  if(priorCodexBin===undefined)delete process.env.CODEX_BIN;else process.env.CODEX_BIN=priorCodexBin;
}
console.log('PASS 0d: modular CodexRunner kills a repeated mock worker after three identical actions');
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
const emptyJobs=fs.mkdtempSync(path.join(os.tmpdir(),'neon-empty-jobs-'));
const noJobs=spawnSync(process.execPath,[path.join(portableRoot,'bin','neon-wait-jobs')],{cwd:portableRoot,encoding:'utf8',timeout:3000,env:{...process.env,NEON_JOBS_DIR:emptyJobs}});
assert.equal(noJobs.status,0,`No-job poll should return immediately: ${noJobs.stderr}`);
assert.equal(JSON.parse(noJobs.stdout).reason,'no_jobs_specified_or_active');
fs.rmSync(emptyJobs,{recursive:true,force:true});
console.log('PASS 0e: neon-wait-jobs exits immediately when no jobs are active');
const supervisorState=fs.existsSync(sessionStateFile)?fs.readFileSync(sessionStateFile,'utf8'):null;
const now=Date.now();fs.writeFileSync(sessionStateFile,JSON.stringify({session_started_at:new Date(now).toISOString(),last_orchestrator_run_at:new Date(now).toISOString(),next_orchestrator_due_at:new Date(now+800).toISOString(),jobs:{}},null,2));
try {
  const tick=spawnSync(process.execPath,[path.join(portableRoot,'bin','neon-supervisor'),'--watch','--poll-sec=1'],{cwd:portableRoot,encoding:'utf8',timeout:5000,env:{...process.env,NEON_ORCHESTRATOR_INTERVAL_MIN:'0.1',NEON_DEV_HOURS:'1'}});
  assert.equal(tick.status,10,`Supervisor watch should report the due tick: ${tick.stderr}`);
  assert.equal(JSON.parse(tick.stdout).reason,'orchestrator_interval_elapsed');
  console.log('PASS 0f: neon-supervisor watch detects cadence deadlines and emits a host tick');
} finally {
  if(supervisorState===null)fs.rmSync(sessionStateFile,{force:true}); else fs.writeFileSync(sessionStateFile,supervisorState);
}
}
