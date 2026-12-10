import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function git(cwd, args) { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 30_000, maxBuffer: 8 * 1024 * 1024 }).trim(); }
export function changedPaths(cwd) {
  const changed=git(cwd, ['diff','--name-only','HEAD']).split(/\r?\n/).filter(Boolean);
  const untracked=git(cwd,['ls-files','--others','--exclude-standard']).split(/\r?\n/).filter(Boolean);
  return [...new Set([...changed,...untracked])].map((p) => p.replaceAll('\\','/')).filter((p)=>!p.startsWith('.neon/'));
}
function matches(file, pattern) {
  const p = String(pattern).replaceAll('\\','/');
  if (p.endsWith('/**')) return file.startsWith(p.slice(0,-3));
  if (p.endsWith('/')) return file.startsWith(p);
  if (p.includes('*')) { const re = new RegExp(`^${p.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('.*')}$`); return re.test(file); }
  return file === p || file.startsWith(`${p}/`);
}
export function validateOwnership(cwd, allowedPaths = [], readonlyPaths = []) {
  const changes = changedPaths(cwd);
  const rejected = changes.filter((file) => readonlyPaths.some((p) => matches(file,p)) || !allowedPaths.some((p) => matches(file,p)));
  return { passed: rejected.length === 0, changed_paths: changes, rejected_paths: rejected };
}
export function createLaneWorktree(repo, worktreesDir, waveId, laneId, base = 'HEAD') {
  fs.mkdirSync(worktreesDir,{recursive:true});
  const name = `w${String(waveId).replace(/[^a-zA-Z0-9_-]/g,'-')}-${String(laneId).replace(/[^a-zA-Z0-9_-]/g,'-')}`;
  const dir = path.join(worktreesDir, name); const branch = `neon/${name}`;
  git(repo, ['worktree','add','-b',branch,dir,base]);
  return { path: dir, branch, base };
}
export function createIntegrationWorktree(repo, worktreesDir, waveId, base = 'HEAD') {
  fs.mkdirSync(worktreesDir,{recursive:true});
  const name=`w${String(waveId).replace(/[^a-zA-Z0-9_-]/g,'-')}-integration`;
  const dir=path.join(worktreesDir,name);const branch=`neon/${name}`;
  git(repo,['worktree','add','-b',branch,dir,base]);return {path:dir,branch,base};
}
export function commitOwnedChanges(cwd, allowedPaths = [], readonlyPaths = [], message = 'Neon lane changes') {
  const ownership=validateOwnership(cwd,allowedPaths,readonlyPaths);
  if(!ownership.passed)return {passed:false,ownership,commit:null};
  if(!ownership.changed_paths.length)return {passed:true,ownership,commit:null};
  git(cwd,['add','--',...ownership.changed_paths]);
  try { git(cwd,['-c','user.name=Neon Worker','-c','user.email=neon-worker@localhost','commit','-m',message]); }
  catch(error) { return {passed:false,ownership,error:error.stderr?.toString()||error.message,commit:null}; }
  return {passed:true,ownership,commit:git(cwd,['rev-parse','HEAD'])};
}
export function mergeLaneBranches(integrationCwd, branches) {
  const merged=[];
  for(const branch of branches){
    try { git(integrationCwd,['merge','--no-edit',branch]); merged.push(branch); }
    catch(error){try{git(integrationCwd,['merge','--abort']);}catch{} return {passed:false,merged,conflict_branch:branch,error:error.stderr?.toString()||error.message};}
  }
  return {passed:true,merged};
}
export function finalizeIntegration(repo, integrationBranch) {
  try { git(repo,['merge','--no-ff','--no-edit',integrationBranch]); return {passed:true,head:git(repo,['rev-parse','HEAD'])}; }
  catch(error){try{git(repo,['merge','--abort']);}catch{} return {passed:false,error:error.stderr?.toString()||error.message};}
}
export function removeWorktree(repo, worktree) {
  try { git(repo,['worktree','remove','--force',worktree.path]); } catch {}
  try { git(repo,['branch','-D',worktree.branch]); } catch {}
}
export function integrateLane(repo, branch, integrationBranch) {
  git(repo, ['checkout', integrationBranch]);
  try { git(repo, ['merge','--no-edit',branch]); return { passed: true }; }
  catch (error) { return { passed: false, conflict: true, error: error.stderr?.toString() || error.message }; }
}
