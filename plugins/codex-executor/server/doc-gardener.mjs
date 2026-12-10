import fs from 'node:fs';
import path from 'node:path';
import { isSensitiveKey } from './config-runtime.mjs';
import { redactSecrets } from './process-exec.mjs';
import { acquireFileLockSync } from './runtime-lock.mjs';

export const LEARNING_KINDS = new Set(['PITFALL','BEST_PRACTICE','INVARIANT','ENV_QUIRK']);
function safeProjectFile(projectDir, filePath) {
  try {
    const root=fs.realpathSync(projectDir); const real=fs.realpathSync(filePath); const rel=path.relative(root,real);
    if(rel==='..'||rel.startsWith(`..${path.sep}`)||path.isAbsolute(rel)||!fs.statSync(real).isFile())return null;
    return real;
  } catch { return null; }
}
export function normalizeLearning(item, metadata = {}) {
  if (!item || !LEARNING_KINDS.has(item.kind) || typeof item.rule !== 'string' || !item.rule.trim()) return null;
  const safe=(value)=>redactSecrets(String(value||'').slice(0,2000));
  return { kind: item.kind, scope_paths: Array.isArray(item.scope_paths) ? item.scope_paths.slice(0,20).map(safe) : [], symptom: safe(item.symptom), root_cause: safe(item.root_cause), rule: safe(item.rule).trim(), evidence_cmd: safe(item.evidence_cmd), confidence: ['HIGH','MEDIUM'].includes(item.confidence) ? item.confidence : 'MEDIUM', verification_status:'unverified_model_claim', ...metadata };
}
export function appendLearnings(projectDir, entries, metadata = {}) {
  const inbox = path.join(projectDir, 'docs','ai','.inbox','learnings.jsonl'); fs.mkdirSync(path.dirname(inbox), { recursive: true });
  const lock=acquireFileLockSync(`${inbox}.lock`,{purpose:'learning-inbox'});
  try {
    const rows = entries.map((x) => normalizeLearning(x, metadata)).filter(Boolean);
    if (rows.length) { fs.appendFileSync(inbox, rows.map((x) => JSON.stringify(x)).join('\n') + '\n', { mode: 0o600 }); fs.chmodSync(inbox,0o600); }
    return { path: inbox, added: rows.length };
  } finally { lock.release(); }
}
export function auditAiDocs(projectDir, { maxBytes = 4000, indexMaxBytes = 1500 } = {}) {
  const root = path.join(projectDir,'docs','ai'); const errors = []; const referenced = new Set();
  if (!fs.existsSync(root)) return { ok: true, errors, files: 0 };
  const index = path.join(root,'INDEX.md');
  if (fs.existsSync(index)) {
    const indexFile=safeProjectFile(projectDir,index);
    if(!indexFile)errors.push({code:'INDEX_UNSAFE_PATH',path:'docs/ai/INDEX.md'});
    const text = indexFile?fs.readFileSync(indexFile,'utf8'):'';
    if (Buffer.byteLength(text) > indexMaxBytes) errors.push({ code:'INDEX_TOO_LARGE', path:'docs/ai/INDEX.md', bytes:Buffer.byteLength(text) });
    for (const match of text.matchAll(/`([^`]+\.(?:md|markdown))`/g)) referenced.add(match[1].replace(/^docs\/ai\//,''));
  } else errors.push({ code:'INDEX_MISSING', path:'docs/ai/INDEX.md' });
  let files = 0;
  const walk = (dir) => { for (const ent of fs.readdirSync(dir,{withFileTypes:true})) { const full=path.join(dir,ent.name); if(ent.isDirectory()){walk(full);continue;} if(!ent.name.endsWith('.md') || full===index || full.includes(`${path.sep}archive${path.sep}`)) continue; files++; const rel=path.relative(root,full).replaceAll(path.sep,'/'); const safeFile=safeProjectFile(projectDir,full); if(!safeFile){errors.push({code:'DOC_UNSAFE_PATH',path:`docs/ai/${rel}`});continue;} const content=fs.readFileSync(safeFile,'utf8'); const limit=rel.startsWith('domains/')?2500:maxBytes; if(Buffer.byteLength(content)>limit) errors.push({code:'DOC_TOO_LARGE',path:`docs/ai/${rel}`,bytes:Buffer.byteLength(content),limit}); if(!referenced.has(rel)) errors.push({code:'DOC_ORPHAN',path:`docs/ai/${rel}`}); for(const m of content.matchAll(/`((?:src|app|lib|tests?|prisma|server|client|components|packages)\/[^`]+)`/g)){ if(m[1].includes('*')) continue; const candidate=path.join(projectDir,m[1].split(/[?#]/)[0]); if(!fs.existsSync(candidate)) errors.push({code:'PATH_MISSING',path:m[1]}); } if(/(?:GITHUB_TOKEN|[A-Z0-9_]*(?:PASSWORD|SECRET|API_KEY))["']?\s*[:=]\s*["']?[^\s"',}]+/i.test(content)) errors.push({code:'SECRET_PATTERN',path:`docs/ai/${rel}`}); } };
  walk(root); return { ok:errors.length===0, errors, files };
}
export function selectRelevantDocs(projectDir, allowedPaths = []) {
  const root=path.join(projectDir,'docs','ai'); const chosen=[]; const read=(rel)=>{const f=path.join(root,rel); const safe=safeProjectFile(projectDir,f); if(safe) chosen.push({path:`docs/ai/${rel}`,content:fs.readFileSync(safe,'utf8')});};
  read('INDEX.md');
  for(const name of ['PITFALLS_AND_FIXES.md','BEST_PRACTICES.md','ARCHITECTURE_MAP.md']) { const f=path.join(root,name); const safe=safeProjectFile(projectDir,f); if(!safe)continue; const lines=fs.readFileSync(safe,'utf8').split(/\r?\n/); let keep=false; const selected=[]; for(const line of lines){ if(/^#{1,4}\s/.test(line)) keep=false; if(allowedPaths.some((p)=>line.includes(p.replace(/\*\*?$/,'')))) keep=true; if(keep)selected.push(line); } if(selected.length)chosen.push({path:`docs/ai/${name}`,content:selected.join('\n')}); }
  const domainDir=path.join(root,'domains'); let safeDomainDir=null; try{const real=fs.realpathSync(domainDir);const rel=path.relative(fs.realpathSync(projectDir),real);if(rel!=='..'&&!rel.startsWith(`..${path.sep}`)&&!path.isAbsolute(rel)&&fs.statSync(real).isDirectory())safeDomainDir=real;}catch{} if(safeDomainDir) for(const file of fs.readdirSync(safeDomainDir).filter(x=>x.endsWith('.md'))){const full=path.join(safeDomainDir,file);const safe=safeProjectFile(projectDir,full);if(!safe)continue;const text=fs.readFileSync(safe,'utf8');if(allowedPaths.some(p=>text.includes(p.replace(/\*\*?$/,''))))chosen.push({path:`docs/ai/domains/${file}`,content:text});}
  return chosen;
}

export { isSensitiveKey };
