import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { auditAiDocs } from './doc-gardener.mjs';
import { isSensitiveKey } from './config-runtime.mjs';

function git(cwd,args){return execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:4*1024*1024}).trim();}

export function runFrameworkPreflight(projectDir,frameworkRoot){
  const configPath=path.join(frameworkRoot,'.neon','runtime-config.json');
  if(!fs.existsSync(configPath))throw new Error('Preflight: .neon/runtime-config.json is missing.');
  let config;
  try{config=JSON.parse(fs.readFileSync(configPath,'utf8'));}catch{throw new Error('Preflight: runtime-config.json is invalid JSON.');}
  if(!config||typeof config!=='object'||Array.isArray(config)||config.version!==1||!Number.isFinite(Number(config.NEON_DEV_HOURS))||Object.keys(config).some(k=>isSensitiveKey(k)))throw new Error('Preflight: runtime-config.json is invalid or contains a sensitive key.');
  let space;
  try{space=fs.statfsSync(projectDir);}catch(error){throw new Error(`Preflight: cannot inspect free disk space: ${error.message}`);}
  const freeBytes=Number(space.bavail)*Number(space.bsize);
  if(freeBytes<1024**3)throw new Error(`Preflight: less than 1 GiB free (${Math.floor(freeBytes/1024**2)} MiB).`);
  if(git(projectDir,['rev-parse','--is-inside-work-tree'])!=='true')throw new Error('Preflight: project is not inside a Git worktree.');
  const trackedFiles=git(projectDir,['ls-files','-z']).split('\0').filter(Boolean);
  const trackedSecrets=trackedFiles.filter((p)=>{
    const base=path.basename(p).toLowerCase();
    return ((base==='.env'||base.startsWith('.env.'))&&base!=='.env.example')||/(?:^|\/)(?:credentials?(?:[-_.][^/]*)?|secrets?(?:[-_.][^/]*)?|token(?:[-_.][^/]*)?|service[-_]?account(?:[-_.][^/]*)?)\.(?:json|ya?ml|toml|ini|pem|p12|pfx)$/i.test(p)||/(?:^|\/)(?:id_(?:rsa|ed25519)|\.aws|\.ssh|\.config\/gh|\.git-credentials|\.netrc)(?:\/|$)/i.test(p)||/\.(?:pem|p12|pfx|key)$/i.test(base)||['.npmrc','.pypirc'].includes(base);
  });
  if(trackedSecrets.length)throw new Error(`Preflight: secret-bearing files must not be tracked in Git: ${trackedSecrets.slice(0,5).join(', ')}.`);
  const stagedPaths=git(projectDir,['ls-files','--stage','-z']).split('\0').filter(Boolean);
  const externalLinks=[];
  for(const entry of stagedPaths){
    const tab=entry.indexOf('\t'); if(tab<0||!entry.startsWith('120000 '))continue;
    const rel=entry.slice(tab+1); const link=path.join(projectDir,rel);
    let target; try{target=path.resolve(path.dirname(link),fs.readlinkSync(link));}catch{continue;}
    const relative=path.relative(projectDir,target);
    if(relative==='..'||relative.startsWith(`..${path.sep}`)||path.isAbsolute(relative))externalLinks.push(rel);
  }
  if(externalLinks.length)throw new Error(`Preflight: tracked symlinks resolve outside the project root: ${externalLinks.slice(0,5).join(', ')}.`);
  const dirty=git(projectDir,['status','--porcelain','--untracked-files=all']).split(/\r?\n/).filter(Boolean).filter(line=>{const p=line.slice(3).replaceAll('\\','/');return !p.startsWith('.neon/')&&p!=='docs/ai/.inbox/learnings.jsonl';});
  if(dirty.length)throw new Error(`Preflight: project Git tree must be clean (${dirty.slice(0,5).join(', ')}).`);
  const portChecks=[];
  try{
    for(const port of [9222,9010]){
      let pids=[];
      try{pids=execFileSync('lsof',['-tiTCP:'+port,'-sTCP:LISTEN'],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5_000}).trim().split(/\s+/).filter(Boolean);}catch{}
      for(const pid of pids){
        let status='';try{status=execFileSync('ps',['-o','stat=','-p',pid],{encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:5_000}).trim();}catch{}
        if(status.startsWith('Z'))throw new Error(`Preflight: zombie process ${pid} owns port ${port}.`);
      }
      portChecks.push({port,pids});
    }
  }catch(error){throw error;}
  const docAudit=auditAiDocs(projectDir,{maxBytes:config.NEON_DOC_MAX_BYTES,indexMaxBytes:config.NEON_DOC_INDEX_MAX_BYTES});
  return {ok:true,free_bytes:freeBytes,port_checks:portChecks,doc_audit:docAudit,doc_curation_required:!docAudit.ok};
}
