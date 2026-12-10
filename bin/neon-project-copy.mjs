import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [source, destination, framework] = process.argv.slice(2);
if (!source || !destination || !framework) throw new Error('Usage: neon-project-copy SOURCE DESTINATION FRAMEWORK');
const sourceReal = fs.realpathSync(source);
const resolvePotentialPath = (targetPath) => {
  let existing = path.resolve(targetPath);
  const missing = [];
  while (!fs.existsSync(existing) && existing !== path.dirname(existing)) {
    missing.unshift(path.basename(existing));
    existing = path.dirname(existing);
  }
  return path.resolve(fs.realpathSync(existing), ...missing);
};
const destinationInput = path.resolve(destination);
try { if (fs.lstatSync(destinationInput).isSymbolicLink()) throw new Error('La destination ne peut pas être un lien symbolique.'); }
catch (error) { if (error?.code !== 'ENOENT') throw error; }
const destinationReal = resolvePotentialPath(destination);
if (sourceReal === destinationReal) throw new Error('La source et la destination doivent être différentes.');
const relativeDestination = path.relative(sourceReal, destinationReal);
if (!path.isAbsolute(relativeDestination) && relativeDestination !== '..' && !relativeDestination.startsWith('..' + path.sep)) throw new Error('La destination isolée ne peut pas être dans la source.');
if (fs.existsSync(destinationReal)) {
  const destinationStat = fs.lstatSync(destinationReal);
  if (destinationStat.isSymbolicLink() || !destinationStat.isDirectory() || fs.readdirSync(destinationReal).length) throw new Error('La destination existe déjà et n’est pas vide ou sûre.');
  fs.rmdirSync(destinationReal);
}
const staging = destinationReal + '.neon-' + process.pid + '.tmp';
if (fs.existsSync(staging)) throw new Error('Le chemin temporaire de préparation existe déjà.');
fs.mkdirSync(staging, { recursive: false, mode: 0o700 });
const secretName = (base) => {
  const name = base.toLowerCase();
  return ((name === '.env' || name.startsWith('.env.')) && name !== '.env.example')
    || ['.npmrc', '.pypirc', '.netrc', '.git-credentials'].includes(name)
    || /(?:credential|secret|token|service[-_]?account|id_rsa|id_ed25519).*(?:\.json|\.ya?ml|\.toml|\.ini|\.pem|\.p12|\.pfx)$/i.test(name)
    || /\.(?:pem|p12|pfx|key)$/i.test(name);
};
const resolvedTargetPath = (targetPath) => {
  return resolvePotentialPath(targetPath);
};
const excluded = (item) => {
  const relative = path.relative(sourceReal, item).replaceAll('\\', '/');
  if (!relative) return false;
  const parts = relative.split('/');
  if (parts.some((part) => ['.git', '.neon', '.codex', '.aws', '.ssh', '.secrets'].includes(part))) return true;
  if (parts.some(secretName)) return true;
  try {
    const stat = fs.lstatSync(item);
    if (stat.isSymbolicLink()) {
      const target = resolvedTargetPath(path.resolve(path.dirname(item), fs.readlinkSync(item)));
      const relativeTarget = path.relative(sourceReal, target);
      if (relativeTarget === '..' || relativeTarget.startsWith('..' + path.sep) || path.isAbsolute(relativeTarget)) return true;
    }
  } catch { return true; }
  return false;
};
let dirtyCount = 0;
let sourceHead = null;
let sourceIsGit = false;
try {
  sourceIsGit = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: sourceReal, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'true';
  if (sourceIsGit) {
    sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceReal, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    dirtyCount = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: sourceReal, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).filter(Boolean).length;
  }
} catch {}
try {
  fs.cpSync(sourceReal, staging, { recursive: true, dereference: false, filter: (item) => !excluded(item) });
  fs.renameSync(staging, destinationReal);
} catch (error) {
  fs.rmSync(staging, { recursive: true, force: true });
  throw error;
}
const id = crypto.createHash('sha256').update(sourceReal + '\0' + destinationReal + '\0' + Date.now()).digest('hex').slice(0, 20);
const reportDir = path.join(framework, '.neon', 'preparations');
fs.mkdirSync(reportDir, { recursive: true, mode: 0o700 });
try { fs.chmodSync(reportDir, 0o700); } catch {}
const report = { version: 1, source: sourceReal, destination: destinationReal, source_is_git: sourceIsGit, source_head: sourceHead, source_dirty_entry_count: dirtyCount, source_modified: false, copied_at: new Date().toISOString() };
fs.writeFileSync(path.join(reportDir, id + '.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log('[neon-project-init] Copie de travail isolée créée : ' + destinationReal);
console.log('[neon-project-init] Source préservée; ' + dirtyCount + ' entrée(s) Git modifiée(s) observée(s). Rapport local : ' + path.join(reportDir, id + '.json'));
