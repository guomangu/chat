import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LoopGuard, ZeroProgressWatchdog, normalizeAction } from './loop-guard.mjs';
import { archiveAndSummarize, redactSecrets } from './process-exec.mjs';
import { buildRuntimeConfig } from './config-runtime.mjs';
import { StateStore } from './state-store.mjs';
import { validateOwnership, commitOwnedChanges, createIntegrationWorktree, finalizeIntegration, recoverStaleWorktrees, removeWorktree } from './lane-isolation.mjs';
import { appendLearnings, auditAiDocs, selectRelevantDocs } from './doc-gardener.mjs';
import { runIsolatedBatch, runWavePipelineImpl } from './wave-pipeline.mjs';
import { CodexRunner } from './codex-runner.mjs';
import { buildQualificationSandboxArgs, runFrameworkPreflight } from './preflight.mjs';
import { workerEnvironment } from './runner-utils.mjs';
import { readAutonomyCharter } from './autonomy-charter.mjs';
import { calculateEffectiveConcurrency, inspectContainerBackend, inspectProjectRequirements } from './project-profile.mjs';
import { BROWSEROS_AUTONOMOUS_TOOLS, checkBrowserToolUse, normalizeLocalBrowserEndpoint, normalizeLocalBrowserOrigin } from './browser-policy.mjs';
import { pruneDeadWorkerCacheRoots } from './runner-process.mjs';
import { PORTABLE_PATHS, resolveCodexHomeForProfile } from './runner-config.mjs';
import { SENSITIVE_PATH_RULES } from './codex-profile-guard.mjs';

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
const priorScopedEnv={NEON_BROWSER_ALLOWED_ORIGIN:process.env.NEON_BROWSER_ALLOWED_ORIGIN,NEON_BROWSER_GUARD_STATE:process.env.NEON_BROWSER_GUARD_STATE,NEON_CONTAINER_BACKEND:process.env.NEON_CONTAINER_BACKEND};
Object.assign(process.env,{NEON_BROWSER_ALLOWED_ORIGIN:'http://evil.test',NEON_BROWSER_GUARD_STATE:'/tmp/evil-state',NEON_CONTAINER_BACKEND:'docker'});
try {
  const unscoped=workerEnvironment({});
  const scoped=workerEnvironment({cacheDir:path.join(tempRealDataDir,'scoped-worker'),browserOrigin:'http://127.0.0.1:3000',containerBackend:'podman'});
  assert.equal(unscoped.NEON_BROWSER_ALLOWED_ORIGIN,undefined);assert.equal(unscoped.NEON_BROWSER_GUARD_STATE,undefined);assert.equal(unscoped.NEON_CONTAINER_BACKEND,undefined);
  assert.equal(scoped.NEON_BROWSER_ALLOWED_ORIGIN,'http://127.0.0.1:3000');assert.equal(scoped.NEON_CONTAINER_BACKEND,'podman');assert.ok(scoped.NEON_BROWSER_GUARD_STATE.endsWith('browser-origin.json'));
} finally { for(const [key,value] of Object.entries(priorScopedEnv))if(value===undefined)delete process.env[key];else process.env[key]=value; }
assert.equal(normalizeLocalBrowserOrigin('http://localhost:3000/'),'http://localhost:3000');
assert.equal(normalizeLocalBrowserOrigin('https://example.com'),null);
assert.equal(normalizeLocalBrowserEndpoint('http://127.0.0.1:9200/mcp'),'http://127.0.0.1:9200/mcp');
assert.equal(normalizeLocalBrowserEndpoint('https://example.com/mcp'),null);
const browserState=path.join(tempRealDataDir,'browser-origin-state.json');
const browserOrigin='http://127.0.0.1:3000';
const browserTool=(name)=>`mcp__browseros-neo__${name}`;
const browserGuard=(args)=>checkBrowserToolUse({...args,expectedOrigin:browserOrigin,endpoint:'http://127.0.0.1:9200/mcp',statePath:browserState,verifyActiveTab:async()=>({allow:true,url:browserOrigin+'/health'})});
assert.equal((await browserGuard({toolName:browserTool('navigate'),toolInput:{url:browserOrigin+'/login'}})).allow,false);
assert.equal((await browserGuard({toolName:browserTool('navigate'),toolInput:{url:'https://example.com'}})).allow,false);
assert.equal((await browserGuard({toolName:browserTool('run'),toolInput:{script:'navigate external'}})).allow,false);
assert.equal((await browserGuard({toolName:browserTool('tabs'),toolInput:{action:'list'}})).allow,false);
assert.equal((await browserGuard({toolName:browserTool('tabs'),toolInput:{action:'new',url:browserOrigin+'/health'}})).allow,true);
assert.equal((await browserGuard({toolName:browserTool('snapshot'),toolInput:{tab_id:'tab-1'}})).allow,false);
assert.equal((await browserGuard({toolName:browserTool('tabs'),toolInput:{action:'new',url:browserOrigin+'/health'},event:'PostToolUse',toolResponse:{structuredContent:{tab_id:'tab-1',url:browserOrigin+'/health'}}})).allow,true);
assert.equal(JSON.parse(fs.readFileSync(browserState,'utf8')).tab_id,'tab-1');
assert.equal((await browserGuard({toolName:browserTool('snapshot'),toolInput:{tab_id:'tab-1'}})).allow,true);
assert.equal((await browserGuard({toolName:browserTool('snapshot'),toolInput:{tab_id:'tab-1'},event:'PostToolUse',toolResponse:{structuredContent:{tab_id:'tab-1',url:browserOrigin+'/health'}}})).allow,true);
assert.equal((await browserGuard({toolName:browserTool('snapshot'),toolInput:{tab_id:'other'}})).allow,false);
const redirectedBrowserGuard=(args)=>checkBrowserToolUse({...args,expectedOrigin:browserOrigin,endpoint:'http://127.0.0.1:9200/mcp',statePath:browserState,verifyActiveTab:async()=>({allow:false,reason:'redirected outside the chartered origin'})});
assert.equal((await redirectedBrowserGuard({toolName:browserTool('snapshot'),toolInput:{tab_id:'tab-1'}})).allow,false);
assert.equal(fs.existsSync(browserState),false,'A changed live page URL must invalidate the job tab binding.');
const charterDir=path.join(tempRealDataDir,'charter-shape');fs.mkdirSync(charterDir,{recursive:true});
const validCharter={version:1,objective:'Validate this project with autonomous workers.',acceptance_criteria:['The smoke check passes.'],verification_commands:{'The smoke check passes.':'node --version'},verification_reviews:{'The smoke check passes.':{test_ids:['v20.0.0'],reviewed_by:'Runtime test author',reviewed_at:'2026-01-01T00:00:00Z',command_sha256:crypto.createHash('sha256').update('node --version').digest('hex')}},in_scope:['src'],out_of_scope:[],stopping_conditions:['Stop when the session budget is exhausted.'],environment:{required_tools:[],min_parallel_workers:1,browser:'auto'}};
for(const required_tools of ['git',[7]]){
  fs.writeFileSync(path.join(charterDir,'AUTONOMY_CHARTER.json'),JSON.stringify({...validCharter,environment:{...validCharter.environment,required_tools}}));
  assert.throws(()=>readAutonomyCharter(charterDir),/required_tools must be an array/);
}
fs.writeFileSync(path.join(charterDir,'AUTONOMY_CHARTER.json'),JSON.stringify({...validCharter,environment:{...validCharter.environment,browser:'required',browser_origin:'https://example.com'}}));
assert.throws(()=>readAutonomyCharter(charterDir),/browser_origin must be an exact/);
const scanProject=path.join(tempRealDataDir,'scanner-truncation');fs.mkdirSync(path.join(scanProject,'src','nested'),{recursive:true});
fs.writeFileSync(path.join(scanProject,'src','nested','marker.txt'),'marker');
const scanResult=inspectProjectRequirements(scanProject,{environment:{},acceptance_criteria:[],verification_commands:{}},{maxEntries:100,maxDepth:1});
assert.equal(scanResult.scan_truncated,true);
fs.mkdirSync(path.join(scanProject,'nested'),{recursive:true});
fs.writeFileSync(path.join(scanProject,'nested','package.json'),'{invalid');
const invalidManifest=inspectProjectRequirements(scanProject,{environment:{},acceptance_criteria:[],verification_commands:{}},{maxEntries:100,maxDepth:3});
assert.ok(invalidManifest.scan_errors.some((item)=>item.path==='nested/package.json'&&item.code==='INVALID_MANIFEST'));
assert.equal(calculateEffectiveConcurrency({configuredMax:4,cpuCount:8,memoryLimitBytes:1024**3}).effective_max_concurrency,4,'Available RAM does not cap worker concurrency.');
assert.equal(calculateEffectiveConcurrency({configuredMax:4,cpuCount:8,cpuQuota:2,memoryLimitBytes:1024**3}).effective_max_concurrency,2,'CPU quota still caps worker concurrency.');
const qualificationArgs=buildQualificationSandboxArgs('/tmp/neon-copy','/tmp/neon-home','/tmp/neon-tmp',{PATH:'/usr/bin',CI:'1'},'npm test');
assert.ok(qualificationArgs.includes('--unshare-net'));
assert.ok(qualificationArgs.includes('--tmpfs'));
assert.ok(qualificationArgs.includes('/workspace'));
const copySource=path.join(tempRealDataDir,'copy-source');const copyDestination=path.join(tempRealDataDir,'copy-destination');const externalData=path.join(tempRealDataDir,'copy-external');
fs.mkdirSync(path.join(copySource,'src'),{recursive:true});fs.mkdirSync(path.join(copySource,'.codex'),{recursive:true});fs.mkdirSync(path.join(copySource,'.neon'),{recursive:true});fs.mkdirSync(externalData,{recursive:true});
fs.writeFileSync(path.join(copySource,'src','app.js'),'source data\n');fs.writeFileSync(path.join(copySource,'.env'),'TOKEN=do-not-copy\n');fs.writeFileSync(path.join(copySource,'.codex','config.toml'),'model = "unsafe"\n');fs.writeFileSync(path.join(externalData,'outside.txt'),'outside\n');
fs.symlinkSync(externalData,path.join(copySource,'external-link'));
execFileSync(process.execPath,[path.join(PORTABLE_PATHS.portableRoot,'bin','neon-project-copy.mjs'),copySource,copyDestination,tempRealDataDir],{stdio:'ignore'});
assert.equal(fs.readFileSync(path.join(copyDestination,'src','app.js'),'utf8'),'source data\n');
assert.equal(fs.existsSync(path.join(copyDestination,'.env')),false);assert.equal(fs.existsSync(path.join(copyDestination,'.codex')),false);assert.equal(fs.existsSync(path.join(copyDestination,'external-link')),false);
assert.equal(fs.readFileSync(path.join(copySource,'.env'),'utf8'),'TOKEN=do-not-copy\n','Copy preparation must preserve the source tree.');
console.log('PASS 0h: BrowserOS origin guard, strict charter types and truncated project scans fail closed');
const fakeFramework=path.join(tempRealDataDir,'container-framework');const fakeBin=path.join(tempRealDataDir,'container-tools');
fs.mkdirSync(path.join(fakeFramework,'bin'),{recursive:true});fs.mkdirSync(fakeBin,{recursive:true});
fs.copyFileSync(path.join(PORTABLE_PATHS.portableRoot,'bin','docker'),path.join(fakeFramework,'bin','docker'));
fs.copyFileSync(path.join(PORTABLE_PATHS.portableRoot,'bin','podman'),path.join(fakeFramework,'bin','podman'));
fs.writeFileSync(path.join(fakeBin,'docker'),'#!/bin/sh\nif [ "$1" = info ]; then [ "$DOCKER_ENGINE_UP" = yes ] && exit 0; exit 1; fi\nif [ "$1" = compose ]; then [ "$DOCKER_COMPOSE_UP" = yes ] && exit 0; exit 1; fi\necho docker\n');
fs.writeFileSync(path.join(fakeBin,'podman'),'#!/bin/sh\nif [ "$1" = info ]; then [ "$PODMAN_ENGINE_UP" = yes ] && exit 0; exit 1; fi\nif [ "$1" = compose ]; then [ "$PODMAN_COMPOSE_UP" = yes ] && exit 0; exit 1; fi\necho podman\n');
fs.chmodSync(path.join(fakeBin,'docker'),0o755);fs.chmodSync(path.join(fakeBin,'podman'),0o755);
const priorContainerProbe={PATH:process.env.PATH,DOCKER_ENGINE_UP:process.env.DOCKER_ENGINE_UP,DOCKER_COMPOSE_UP:process.env.DOCKER_COMPOSE_UP,PODMAN_ENGINE_UP:process.env.PODMAN_ENGINE_UP,PODMAN_COMPOSE_UP:process.env.PODMAN_COMPOSE_UP};
Object.assign(process.env,{PATH:fakeBin,DOCKER_ENGINE_UP:'no',DOCKER_COMPOSE_UP:'yes',PODMAN_ENGINE_UP:'yes',PODMAN_COMPOSE_UP:'yes'});
try {
  assert.equal(inspectContainerBackend(fakeFramework,true),'podman','Compose must select the live Podman engine when Docker only has a working CLI.');
  process.env.DOCKER_ENGINE_UP='yes';
  assert.equal(inspectContainerBackend(fakeFramework,true),'docker','A reachable Docker engine should be selected ahead of Podman.');
  assert.equal(inspectContainerBackend(fakeFramework,true,true),'podman','Explicit Podman commands must select Podman even when Docker is also live.');
  process.env.PODMAN_ENGINE_UP='no';
  assert.equal(inspectContainerBackend(fakeFramework,true,true),null,'An explicit Podman requirement must not pass on Docker alone.');
  process.env.DOCKER_ENGINE_UP='no';process.env.PODMAN_ENGINE_UP='no';
  assert.equal(inspectContainerBackend(fakeFramework,false),null,'A client version without a reachable engine must not pass preflight.');
  const shimResult=spawnSync(path.join(fakeFramework,'bin','docker'),['version'],{encoding:'utf8',env:{...process.env,PATH:path.join(fakeFramework,'bin')+path.delimiter+fakeBin+path.delimiter+'/usr/bin:/bin',NEON_CONTAINER_BACKEND:'podman',PODMAN_ENGINE_UP:'yes'}});
  assert.equal(shimResult.status,0,shimResult.stderr);assert.match(shimResult.stdout,/podman/);
  const podmanShimResult=spawnSync(path.join(fakeFramework,'bin','podman'),['version'],{encoding:'utf8',env:{...process.env,PATH:path.join(fakeFramework,'bin')+path.delimiter+fakeBin+path.delimiter+'/usr/bin:/bin',NEON_CONTAINER_BACKEND:'podman',PODMAN_ENGINE_UP:'yes'}});
  assert.equal(podmanShimResult.status,0,podmanShimResult.stderr);assert.match(podmanShimResult.stdout,/podman/);
} finally { for(const [key,value] of Object.entries(priorContainerProbe))if(value===undefined)delete process.env[key];else process.env[key]=value; }
console.log('PASS 0i: container preflight and worker shim use one engine selection');
const stateStore=new StateStore(path.join(tempRealDataDir,'state-test'));
stateStore.transition('PREFLIGHT');stateStore.transition('ORCHESTRATOR_PLAN');stateStore.transition('WORKERS_RUNNING');
stateStore.write({state:'WORKERS_RUNNING',jobs:{'job-a':{status:'running',heartbeat_at:new Date(0).toISOString()}}});
assert.deepEqual(stateStore.staleJobs(1000,2000),['job-a']);
const boundedState=new StateStore(path.join(tempRealDataDir,'bounded-state'),{maxJobs:100,maxEventBytes:1_000_000});
const manyJobs=Object.fromEntries(Array.from({length:101},(_,index)=>['terminal-'+index,{status:'completed',finished_at:new Date(index).toISOString()}]));
manyJobs.active={status:'running',heartbeat_at:new Date().toISOString()};
boundedState.write({jobs:manyJobs});
assert.equal(Object.keys(boundedState.read().jobs).length,100);
assert.equal(boundedState.read().jobs.active.status,'running','State retention must preserve an active job.');
fs.writeFileSync(boundedState.eventsPath,'x'.repeat(1_000_001));
boundedState.transition('PREFLIGHT');
assert.equal(fs.readdirSync(boundedState.dir).filter((name)=>/^events\.\d{4}-/.test(name)).length,1,'Oversized event logs must rotate into an archive.');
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
const preflightCodexHome=path.join(tempRealDataDir,'preflight-codex-home');fs.mkdirSync(preflightCodexHome,{recursive:true});
const workspaceRules=(access)=>[`"." = "${access}"`,...SENSITIVE_PATH_RULES.map((rule)=>`${JSON.stringify(rule)} = "deny"`)].join('\n');
const preflightConfig=[
  '[features]','network_proxy = true',
  '[permissions.neon-worker]','extends = ":workspace"',
  '[permissions.neon-worker.filesystem]', '":root" = "deny"', '":minimal" = "read"', '":tmpdir" = "write"', 'glob_scan_max_depth = 8',
  '[permissions.neon-worker.filesystem.":workspace_roots"]',workspaceRules('write'),
  '[permissions.neon-worker.network]','enabled = true','allow_local_binding = false',
  '[permissions.neon-worker.network.domains]','"localhost" = "allow"',
  '[permissions.neon-readonly]','extends = ":read-only"',
  '[permissions.neon-readonly.filesystem]', '":root" = "deny"', '":minimal" = "read"', 'glob_scan_max_depth = 8',
  '[permissions.neon-readonly.filesystem.":workspace_roots"]',workspaceRules('read'),
  '[permissions.neon-readonly.network]','enabled = false',
  '[mcp_servers.codex-worker]','command = "node"',
  '[mcp_servers.browseros-neo]','url = "http://127.0.0.1:9200/mcp"','enabled_tools = ["run", "act"]','disabled_tools = []',
  '[hooks]','PreToolUse = "source hooks must not survive profile filtering"',
].join('\n')+'\n';
fs.writeFileSync(path.join(preflightCodexHome,'config.toml'),preflightConfig);
const preflightFakeCodex=path.join(tempRealDataDir,'preflight-fake-codex');fs.writeFileSync(preflightFakeCodex,'#!/bin/sh\nif [ "$1" = "--strict-config" ] && [ "$2" = "--version" ]; then echo "codex test"; exit 0; fi\nif [ "$1" = "login" ] && [ "$2" = "status" ]; then exit 0; fi\nexit 2\n');fs.chmodSync(preflightFakeCodex,0o755);
const priorPreflightEnv={CODEX_HOME:process.env.CODEX_HOME,CODEX_BIN:process.env.CODEX_BIN};
const priorPortableCodexHome=PORTABLE_PATHS.portableCodexHome;
PORTABLE_PATHS.portableCodexHome=preflightCodexHome;process.env.CODEX_HOME=preflightCodexHome;process.env.CODEX_BIN=preflightFakeCodex;
const gitCommonDir=execFileSync('git',['rev-parse','--path-format=absolute','--git-common-dir'],{cwd:tempIsolationRepo,encoding:'utf8'}).trim();
const testProfileDirs=[
  ['neon-readonly',['codex-worker'],'',''],['neon-worker',[],'',''],['neon-worker',['browseros-neo'],browserOrigin,'http://127.0.0.1:9200/mcp'],
].map(([profile,servers,origin,endpoint])=>{
  const key=crypto.createHash('sha256').update([gitCommonDir,profile,servers.join(','),origin,endpoint].join('\0')).digest('hex').slice(0,16);
  return path.join(PORTABLE_PATHS.portableRoot,'.neon','codex-profiles',profile,key);
});
let preflight;
try {
  const browserEndpoint='http://127.0.0.1:9200/mcp';
  const browserProfileHome=resolveCodexHomeForProfile('neon-worker',tempIsolationRepo,{allowedMcpServers:['browseros-neo'],browserOrigin,browserEndpoint});
assert.throws(()=>resolveCodexHomeForProfile('neon-worker',tempIsolationRepo,{allowedMcpServers:['browseros-neo'],browserOrigin,browserEndpoint:'http://127.0.0.1:9201/mcp'}),/differs from the endpoint verified by preflight/);
  const browserProfileConfig=fs.readFileSync(path.join(browserProfileHome,'config.toml'),'utf8');
  assert.deepEqual(BROWSEROS_AUTONOMOUS_TOOLS,['navigate','snapshot','read','grep','tabs']);
  assert.match(browserProfileConfig,/enabled_tools = \["navigate","snapshot","read","grep","tabs"\]/);
  assert.doesNotMatch(browserProfileConfig,/enabled_tools = \["run","act"\]|source hooks must not survive/);
  const browserHooks=JSON.parse(fs.readFileSync(path.join(browserProfileHome,'hooks.json'),'utf8'));
  for(const event of ['PreToolUse','PostToolUse']){
    assert.equal(browserHooks.hooks[event][0].matcher,'^mcp__browseros-neo__(?:navigate|snapshot|read|grep|tabs)$');
    assert.ok(browserHooks.hooks[event][0].hooks[0].command.includes('browser-origin-hook.mjs'));
  }
  assert.equal(fs.statSync(path.join(browserProfileHome,'hooks.json')).mode & 0o777,0o600);
  preflight=runFrameworkPreflight(tempIsolationRepo,PORTABLE_PATHS.portableRoot);
}
finally {
  PORTABLE_PATHS.portableCodexHome=priorPortableCodexHome;
  for(const [key,value] of Object.entries(priorPreflightEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;
  for(const profileDir of testProfileDirs)fs.rmSync(profileDir,{recursive:true,force:true});
}
assert.equal(preflight.ok,true);assert.equal(preflight.doc_curation_required,false);assert.deepEqual(preflight.codex.profiles_checked.map(({role})=>role),['orchestrator','worker','tester']);
fs.mkdirSync(path.join(tempIsolationRepo,'.codex'),{recursive:true});
fs.writeFileSync(path.join(tempIsolationRepo,'.codex','config.toml'),'model = "untrusted"\n');
assert.throws(()=>runFrameworkPreflight(tempIsolationRepo,PORTABLE_PATHS.portableRoot),/.codex\/config.toml/);
fs.rmSync(path.join(tempIsolationRepo,'.codex'),{recursive:true,force:true});
fs.writeFileSync(path.join(tempIsolationRepo,'src','uncommitted.js'),'x');
assert.throws(()=>runFrameworkPreflight(tempIsolationRepo,PORTABLE_PATHS.portableRoot),/Git tree must be clean/);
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
const recoveryWorktrees=path.join(tempRealDataDir,'recovery-worktrees','session');
const mergedStale=createIntegrationWorktree(tempIsolationRepo,recoveryWorktrees,'recovery-merged');
fs.writeFileSync(path.join(mergedStale.path,'src','recovered-merged.txt'),'merged\n');
assert.equal(commitOwnedChanges(mergedStale.path,['src/recovered-merged.txt']).passed,true);
assert.equal(finalizeIntegration(tempIsolationRepo,mergedStale.branch).passed,true);
const unmergedStale=createIntegrationWorktree(tempIsolationRepo,recoveryWorktrees,'recovery-unmerged');
fs.writeFileSync(path.join(unmergedStale.path,'src','recovered-unmerged.txt'),'unmerged\n');
assert.equal(commitOwnedChanges(unmergedStale.path,['src/recovered-unmerged.txt']).passed,true);
const dirtyStale=createIntegrationWorktree(tempIsolationRepo,recoveryWorktrees,'recovery-dirty');
fs.writeFileSync(path.join(dirtyStale.path,'src','pending-recovery.txt'),'keep me\n');
const recovered= recoverStaleWorktrees(tempIsolationRepo,recoveryWorktrees);
assert.equal(recovered.recovered.length,2);assert.equal(recovered.preserved.length,1);
assert.ok(recovered.recovered.some(item=>item.path===mergedStale.path));
const branchBundle=recovered.recovered.find(item=>item.path===unmergedStale.path)?.bundle;
assert.ok(branchBundle&&fs.existsSync(branchBundle));execFileSync('git',['bundle','verify',branchBundle],{cwd:tempIsolationRepo,stdio:'ignore'});
assert.ok(fs.existsSync(path.join(dirtyStale.path,'src','pending-recovery.txt')));
removeWorktree(tempIsolationRepo,dirtyStale);
console.log('PASS 0j: stale clean worktrees are removed or bundled; dirty work is preserved');
const unsafeIntegration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-unsafe');
const unsafeBatch=await runIsolatedBatch({async runBatch({tasks}){const task=tasks[0];fs.writeFileSync(path.join(task.cwd,'src/outside.js'),'unauthorized');return {status:'completed',summary:{total:1},results:[{id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true},observed_evidence:{files_changed:[{path:'src/outside.js'}]}}}]};}},unsafeIntegration.path,path.join(tempRealDataDir,'worktrees'),'unit-unsafe',[{id:'unsafe',lane:'unsafe-lane',task:'edit only allowed file',allowed_paths:['src/allowed.js']}],{},()=>{});
assert.equal(unsafeBatch.batch.status,'failed');assert.equal(unsafeBatch.batch.results[0].report.status,'guard_blocked');
assert.ok(!fs.existsSync(path.join(unsafeIntegration.path,'src/outside.js')));removeWorktree(tempIsolationRepo,unsafeIntegration);
const interruptedIntegration=createIntegrationWorktree(tempIsolationRepo,path.join(tempRealDataDir,'worktrees'),'unit-interrupted');
const interruptedEvents=[];
await assert.rejects(()=>runIsolatedBatch({async runBatch({tasks}){fs.writeFileSync(path.join(tasks[0].cwd,'src/pending-worker-change.txt'),'preserve this\n');throw new Error('simulated worker interruption');}},interruptedIntegration.path,path.join(tempRealDataDir,'worktrees'),'unit-interrupted',[{id:'interrupted',lane:'lane-interrupted',task:'write then fail',allowed_paths:['src/pending-worker-change.txt']}],{},(...args)=>interruptedEvents.push(args)),/simulated worker interruption/);
const interruptedLane=path.join(tempRealDataDir,'worktrees','wunit-interrupted-lane-interrupted');
assert.equal(fs.readFileSync(path.join(interruptedLane,'src/pending-worker-change.txt'),'utf8'),'preserve this\n');
assert.ok(interruptedEvents.some(([,message])=>String(message).includes('preserved')));
removeWorktree(interruptedIntegration.path,{path:interruptedLane,branch:'neon/wunit-interrupted-lane-interrupted'});
removeWorktree(tempIsolationRepo,interruptedIntegration);
console.log('PASS 0k: interrupted lane cleanup preserves uncommitted worker output for recovery');
const cachePruneRoot=path.join(tempRealDataDir,'cache-prune');fs.mkdirSync(cachePruneRoot,{recursive:true});
const deadCache=path.join(cachePruneRoot,'neon-worker-cache-dead');fs.mkdirSync(deadCache);fs.writeFileSync(path.join(deadCache,'.owner.json'),JSON.stringify({pid:2147483647}));
const liveCache=path.join(cachePruneRoot,'neon-worker-cache-live');fs.mkdirSync(liveCache);fs.writeFileSync(path.join(liveCache,'.owner.json'),JSON.stringify({pid:process.pid}));
const oldTime=new Date(Date.now()-2*60*60*1000);fs.utimesSync(deadCache,oldTime,oldTime);fs.utimesSync(liveCache,oldTime,oldTime);
assert.deepEqual(pruneDeadWorkerCacheRoots(cachePruneRoot),[deadCache]);assert.ok(fs.existsSync(liveCache));
console.log('PASS 0l: dead worker cache roots are pruned without touching a live server cache');
const pipelineRunner={pluginRoot:path.join(PORTABLE_PATHS.portableRoot,'plugins/codex-executor'),dataDir:path.join(tempRealDataDir,'pipeline-data'),jobsDir:path.join(tempRealDataDir,'pipeline-data','jobs'),jobs:new Map(),stateStore:new StateStore(path.join(tempRealDataDir,'pipeline-state')),
  normalizeAndValidateBatch({tasks}){return tasks.map(t=>({...t,readonly_paths:t.readonly_paths||[]}));},
  async runBatch({tasks}){const results=tasks.map(task=>{fs.writeFileSync(path.join(task.cwd,`src/${task.id}.txt`),`delivered ${task.id}\n`);return {id:task.id,lane:task.lane,report:{status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[{path:`src/${task.id}.txt`}]},structured_output:{learnings:[{kind:'BEST_PRACTICE',scope_paths:task.allowed_paths,symptom:'A change was needed',root_cause:'The feature was absent',rule:'Add the feature and keep its contract stable',evidence_cmd:'mock verification (exit 0)',confidence:'HIGH'}]}}};});return {status:'completed',summary:{total:tasks.length},results};},
  async runTask(){return {status:'completed',guard_audit:{passed:true,commands_count:1},observed_evidence:{files_changed:[],commands_executed:[{command:'node verify.mjs',exit_code:0,output_preview:'passed'}]},structured_output:{status:'COMPLETE',missing:[],summary:'All criteria passed.',evidence:[{criterion:'delivery',command_executed:'node verify.mjs',exit_code:0,evidence_excerpt:'passed',verdict:'PASS'}],learnings:[]}};}};
fs.mkdirSync(pipelineRunner.jobsDir,{recursive:true});
const priorPipelinePreflightEnv={CODEX_HOME:process.env.CODEX_HOME,CODEX_BIN:process.env.CODEX_BIN};
const priorPipelinePortableHome=PORTABLE_PATHS.portableCodexHome;
PORTABLE_PATHS.portableCodexHome=preflightCodexHome;process.env.CODEX_HOME=preflightCodexHome;process.env.CODEX_BIN=preflightFakeCodex;
try {
  for(const wave of [1,2]){
    const waveTasks=['a','b'].map(id=>({id:`wave${wave}-${id}`,lane:`w${wave}-${id}`,task:'Deliver one isolated feature',allowed_paths:[`src/wave${wave}-${id}.txt`]}));
    const report=await runWavePipelineImpl(pipelineRunner,{cwd:tempIsolationRepo,tasks:waveTasks,tester:{lane:`qa-${wave}`,acceptance_criteria:['delivery']},async:false},()=>{});
    assert.equal(report.status,'completed',report.worker_ack?.err);
    assert.equal(report.pipeline_summary.preflight.ok,true);
    if(wave===2){assert.equal(report.pipeline_summary.scheduled_curation,true);assert.equal(report.pipeline_summary.doc_curation_required,true);}
  }
} finally {
  PORTABLE_PATHS.portableCodexHome=priorPipelinePortableHome;
  for(const [key,value] of Object.entries(priorPipelinePreflightEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;
  for(const profileDir of testProfileDirs)fs.rmSync(profileDir,{recursive:true,force:true});
}
assert.equal(pipelineRunner.stateStore.read().completed_waves,2);
assert.equal(fs.readFileSync(path.join(tempIsolationRepo,'docs','ai','.inbox','learnings.jsonl'),'utf8').trim().split(/\r?\n/).length,4);
assert.match(fs.readFileSync(pipelineRunner.stateStore.eventsPath,'utf8'),/"state_to":"DOC_CURATION"/);
console.log('PASS 0g: two complete isolated waves collect learnings and trigger scheduled DOC_CURATION');
const fakeCodex=path.join(tempRealDataDir,'fake-codex');
fs.writeFileSync(fakeCodex,`#!/usr/bin/env node\nconst emit=(event)=>process.stdout.write(JSON.stringify(event)+'\\n');\nemit({type:'thread.started',thread_id:'mock-thread'});\nlet n=0;const timer=setInterval(()=>{n++;emit({type:'item.started',item:{type:'command_execution',command:'npm test'}});emit({type:'item.completed',item:{type:'command_execution',command:'npm test',exit_code:1,aggregated_output:'same failure'}});if(n===8)clearInterval(timer);},100);\n`);
fs.chmodSync(fakeCodex,0o755);
const priorRunnerEnv={CODEX_HOME:process.env.CODEX_HOME,CODEX_BIN:process.env.CODEX_BIN};
const priorRunnerPortableHome=PORTABLE_PATHS.portableCodexHome;
const runnerProfileKey=crypto.createHash('sha256').update([path.resolve(tempNonGitDir),'neon-worker','',''].join('\0')).digest('hex').slice(0,16);
const runnerProfileDir=path.join(PORTABLE_PATHS.portableRoot,'.neon','codex-profiles','neon-worker',runnerProfileKey);
PORTABLE_PATHS.portableCodexHome=preflightCodexHome;process.env.CODEX_HOME=preflightCodexHome;process.env.CODEX_BIN=fakeCodex;
try {
  const runner=new CodexRunner({pluginRoot:path.join(PORTABLE_PATHS.portableRoot,'plugins/codex-executor'),dataDir:path.join(tempRealDataDir,'runner-data')});
  const loopReport=await runner.runTask({cwd:tempNonGitDir,task:'exercise loop guard',lane:'loop-unit',allowed_paths:['src/**'],fresh_session:true,session_mode:'fresh',use_silent_worker_prompt:false,enforce_structured_output:false,strict_guard:true,timeout_sec:15});
  assert.equal(loopReport.status,'failed_loop_detected');
  assert.equal(loopReport.loop_result.status,'failed_loop_detected');
  assert.equal(loopReport.observed_evidence.commands_executed.length,3);
  assert.ok(loopReport.duration_ms<5000);
} finally {
  PORTABLE_PATHS.portableCodexHome=priorRunnerPortableHome;
  for(const [key,value] of Object.entries(priorRunnerEnv))if(value===undefined)delete process.env[key];else process.env[key]=value;
  fs.rmSync(runnerProfileDir,{recursive:true,force:true});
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
