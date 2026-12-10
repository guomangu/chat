import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { normalizeLocalBrowserOrigin } from './browser-policy.mjs';

export function readAutonomyCharter(projectDir) {
  const project = fs.realpathSync(projectDir);
  const file = path.join(project, 'AUTONOMY_CHARTER.json');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('AUTONOMY_CHARTER.json must be a regular file inside the selected project.');
  if (stat.size > 256_000) throw new Error('AUTONOMY_CHARTER.json exceeds the 256 KB input limit.');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('AUTONOMY_CHARTER.json must contain a JSON object.');
  const objective = String(parsed.objective || '').trim();
  if (typeof parsed.objective !== 'string' || !Array.isArray(parsed.acceptance_criteria) || parsed.acceptance_criteria.some((x) => typeof x !== 'string') || !parsed.verification_commands || typeof parsed.verification_commands !== 'object' || Array.isArray(parsed.verification_commands) || !Array.isArray(parsed.in_scope) || parsed.in_scope.some((x) => typeof x !== 'string') || (parsed.out_of_scope !== undefined && (!Array.isArray(parsed.out_of_scope) || parsed.out_of_scope.some((x) => typeof x !== 'string'))) || !Array.isArray(parsed.stopping_conditions) || parsed.stopping_conditions.some((x) => typeof x !== 'string')) throw new Error('Charter fields must use the required string, array, and verification-command shapes.');
  const acceptance = parsed.acceptance_criteria.map((x) => x.trim());
  if (acceptance.some((x) => !x) || new Set(acceptance).size !== acceptance.length) throw new Error('Charter acceptance criteria must be non-empty and unique.');
  const commands = {};
  for (const criterion of acceptance) {
    const command = parsed.verification_commands[criterion];
    if (typeof command !== 'string' || !command.trim() || command.trim().length > 500 || /[\r\n\0]/.test(command)) throw new Error(`Each acceptance criterion needs one exact single-line verification command (max 500 characters): ${criterion}`);
    commands[criterion] = command.trim();
  }
  if (Object.keys(parsed.verification_commands).some((criterion) => !acceptance.includes(criterion)) || Object.keys(parsed.verification_commands).length !== acceptance.length) throw new Error('verification_commands must contain exactly one command for each acceptance criterion and no extra keys.');
  if (!parsed.verification_reviews || typeof parsed.verification_reviews !== 'object' || Array.isArray(parsed.verification_reviews)) {
    throw new Error('Each verification command needs a reviewer record with stable test_ids, reviewed_by, reviewed_at and a matching command_sha256.');
  }
  const reviews = {};
  for (const criterion of acceptance) {
    const review = parsed.verification_reviews[criterion];
    if (!review || typeof review !== 'object' || Array.isArray(review)) throw new Error(`Missing verification review for acceptance criterion: ${criterion}`);
    const testIds = Array.isArray(review.test_ids) ? [...new Set(review.test_ids.map((item) => typeof item === 'string' ? item.trim() : ''))] : [];
    const reviewedBy = typeof review.reviewed_by === 'string' ? review.reviewed_by.trim() : '';
    const reviewedAt = typeof review.reviewed_at === 'string' ? review.reviewed_at.trim() : '';
    const commandSha256 = typeof review.command_sha256 === 'string' ? review.command_sha256.trim().toLowerCase() : '';
    if (!testIds.length || testIds.length > 20 || testIds.some((item) => !item || item.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9 ._:/#@+-]*$/.test(item))) throw new Error(`verification_reviews[${JSON.stringify(criterion)}].test_ids must list stable test identifiers or output markers.`);
    if (reviewedBy.length < 2 || reviewedBy.length > 100 || !Number.isFinite(Date.parse(reviewedAt)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(reviewedAt)) throw new Error(`verification_reviews[${JSON.stringify(criterion)}] needs a reviewer name and an ISO UTC review timestamp.`);
    const expectedHash = crypto.createHash('sha256').update(commands[criterion]).digest('hex');
    if (commandSha256 !== expectedHash) throw new Error(`verification_reviews[${JSON.stringify(criterion)}].command_sha256 does not match the exact verification command.`);
    reviews[criterion] = { test_ids: testIds, reviewed_by: reviewedBy, reviewed_at: reviewedAt, command_sha256: commandSha256 };
  }
  if (Object.keys(parsed.verification_reviews).some((criterion) => !acceptance.includes(criterion)) || Object.keys(parsed.verification_reviews).length !== acceptance.length) throw new Error('verification_reviews must contain exactly one reviewed record for each acceptance criterion.');
  const normalizeScope = (items) => [...new Set(items.map((x) => x.trim().replaceAll('\\', '/').replace(/\/+$/, '')).filter(Boolean))];
  const inScope = normalizeScope(parsed.in_scope);
  const outOfScope = normalizeScope(parsed.out_of_scope || []);
  const stopping = [...new Set(parsed.stopping_conditions.map((x) => x.trim()).filter(Boolean))];
  const rawEnvironment = parsed.environment === undefined ? {} : parsed.environment;
  if (!rawEnvironment || typeof rawEnvironment !== 'object' || Array.isArray(rawEnvironment)) throw new Error('Charter environment must be an object.');
  if (rawEnvironment.required_tools !== undefined && (!Array.isArray(rawEnvironment.required_tools) || rawEnvironment.required_tools.some((x) => typeof x !== 'string'))) {
    throw new Error('environment.required_tools must be an array of executable-name strings.');
  }
  const requiredTools = [...new Set((rawEnvironment.required_tools || []).map((x) => x.trim()))];
  const minParallelWorkers = rawEnvironment.min_parallel_workers === undefined ? 1 : Number(rawEnvironment.min_parallel_workers);
  const browserMode = rawEnvironment.browser === undefined ? 'auto' : rawEnvironment.browser;
  let browserOrigin = null;
  if (rawEnvironment.browser_origin !== undefined) {
    browserOrigin = normalizeLocalBrowserOrigin(rawEnvironment.browser_origin);
    if (!browserOrigin) throw new Error('environment.browser_origin must be an exact http(s) origin on localhost, 127.0.0.1, or [::1].');
  }
  if (requiredTools.some((tool) => !/^[A-Za-z0-9._+-]{1,60}$/.test(tool)) || requiredTools.length > 40) throw new Error('environment.required_tools must contain executable names only.');
  if (!Number.isInteger(minParallelWorkers) || minParallelWorkers < 1 || minParallelWorkers > 4) throw new Error('environment.min_parallel_workers must be an integer from 1 to 4.');
  if (!['auto', 'required', 'disabled'].includes(browserMode)) throw new Error('environment.browser must be auto, required, or disabled.');
  const protectedPart = (part) => part === '.git' || part === '.neon' || part === '.codex' || part === '.secrets' || part === '.aws' || part === '.ssh' || part === '.netrc' || part === '.git-credentials' || part === '.npmrc' || part === '.pypirc' || part === '.env' || part.startsWith('.env.') || /^(?:(?:credentials?|secrets?|token)(?:[-_.].*)?|service[-_]?account(?:[-_.].*)?|id_(?:rsa|ed25519)|.*\.(?:pem|p12|pfx|key))$/i.test(part);
  const unsafeScope = [...inScope, ...outOfScope].some((item) => !item || item === '.' || item.startsWith('/') || /^[a-z]:/i.test(item) || item.split('/').some((part) => part === '.' || part === '..' || protectedPart(part)) || /[*?]/.test(item) || item.length > 300);
  const overlaps = inScope.some((inside) => outOfScope.some((outside) => inside === outside || inside.startsWith(`${outside}/`) || outside.startsWith(`${inside}/`)));
  if (parsed.version !== 1 || objective.length < 12 || objective.length > 4000 || !acceptance.length || acceptance.length > 40 || acceptance.some((x) => x.length < 8 || x.length > 500) || !inScope.length || inScope.length > 100 || outOfScope.length > 100 || unsafeScope || overlaps || !stopping.length || stopping.length > 20 || stopping.some((x) => x.length < 8 || x.length > 500)) {
    throw new Error('Complete AUTONOMY_CHARTER.json with version=1, a bounded objective, measurable acceptance criteria, at least one literal in_scope path, and stopping_conditions before starting the daemon.');
  }
  const normalized = {
    version: 1,
    objective,
    acceptance_criteria: acceptance,
    verification_commands: commands,
    verification_reviews: reviews,
    in_scope: inScope,
    out_of_scope: outOfScope,
    stopping_conditions: stopping,
    environment: { required_tools: requiredTools, min_parallel_workers: minParallelWorkers, browser: browserMode, browser_origin: browserOrigin },
  };
  return { normalized, digest: crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex') };
}
