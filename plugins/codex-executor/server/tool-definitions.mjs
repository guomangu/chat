import { DEFAULT_CONFIG } from './codex-runner.mjs';

export const TOOLS = [
  {
    name: 'codex_exec',
    description:
      `Execute a scoped, guarded coding or shell Work Order on Codex CLI (default model="${DEFAULT_CONFIG.model}", reasoning_effort="${DEFAULT_CONFIG.reasoning_effort}"). Enforces real-time destructive command blocking, file-scope whitelist/blacklist verification (allowed_paths/forbidden_paths with auto-revert), spin-loop circuit breaking, lean prefix stripping, persistent workspace cache lanes, and 2-field {"ok","err"} JSON ACK.`,
    inputSchema: {
      type: 'object',
      required: ['task', 'cwd'],
      properties: {
        task: {
          type: 'string',
          description:
            'Imperative Work Order specifying exact objective, target files, specifications, constraints, and verification commands.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute path to the target workspace directory.',
        },
        allowed_paths: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Strict file or directory whitelist relative to cwd (supports prefixes like "src/" and globs like "tests/*.test.ts"). Any mutation outside allowed_paths triggers a guard violation and optional auto-revert.',
        },
        forbidden_paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Blacklist of relative files, directories, or globs Codex must never modify.',
        },
        readonly_paths: { type: 'array', items: { type: 'string' }, description: 'Paths that are explicitly read-only, even if they appear in allowed_paths.' },
        strict_guard: {
          type: 'boolean',
          default: true,
          description:
            'Enable real-time destructive command blocking, live scope watchdog, max_commands cap, and spin-loop breaker (default true).',
        },
        allow_destructive: {
          type: 'boolean',
          default: false,
          description: 'Explicitly allow destructive git/filesystem commands (default false).',
        },
        auto_revert_violations: {
          type: 'boolean',
          description:
            'Automatically revert unauthorized file mutations in Git repositories and delete unauthorized newly created files (defaults to true when allowed_paths or forbidden_paths is provided).',
        },
        kill_on_scope_violation: {
          type: 'boolean',
          description:
            'Immediately terminate the worker if a live file_change event violates allowed_paths or forbidden_paths (defaults to true when strict_guard and scope paths are set).',
        },
        max_commands: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          default: DEFAULT_CONFIG.max_commands,
          description: 'Maximum shell commands allowed in a single work order before terminating.',
        },
        max_files_changed: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Optional hard cap on the number of distinct files allowed to change.',
        },
        profile: {
          type: 'string',
          enum: ['max', 'heavy', 'logic', 'worker', 'fast'],
          description:
            `Reasoning effort preset: max=max, heavy=high, logic=medium, worker/fast=low (defaults to "${DEFAULT_CONFIG.profile}" -> "${DEFAULT_CONFIG.reasoning_effort}").`,
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
          description: `Explicit reasoning_effort override (defaults to "${DEFAULT_CONFIG.reasoning_effort}").`,
        },
        model: {
          type: 'string',
          default: DEFAULT_CONFIG.model,
          description: `Codex model slug. Defaults to "${DEFAULT_CONFIG.model}".`,
        },
        service_tier: {
          type: 'string',
          description: 'Optional explicit Codex service_tier override.',
        },
        lane: {
          type: 'string',
          default: 'default',
          description: 'Named cache lane within cwd. Keep "default" sequentially; use distinct names for parallel workers.',
        },
        session_mode: {
          type: 'string',
          enum: ['auto', 'fresh'],
          default: 'auto',
          description: '"auto" (default) reuses the warm thread for (cwd, lane, model, effort, sandbox); "fresh" starts a new thread.',
        },
        fresh_session: {
          type: 'boolean',
          default: false,
          description: 'Shortcut for session_mode="fresh".',
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'danger-full-access', 'read-only'],
          default: DEFAULT_CONFIG.sandbox,
        },
        writable_dirs: {
          type: 'array',
          items: { type: 'string' },
        },
        images: {
          type: 'array',
          items: { type: 'string' },
        },
        timeout_sec: {
          type: 'integer',
          minimum: 15,
          maximum: 1500,
          default: DEFAULT_CONFIG.worker_timeout_sec,
        },
        async: {
          type: 'boolean',
          default: false,
        },
        auto_rotate_tokens: {
          type: 'integer',
          minimum: 32000,
          maximum: 235000,
          default: DEFAULT_CONFIG.auto_rotate_tokens,
        },
        lean_mode: {
          type: 'boolean',
          default: true,
        },
        use_silent_worker_prompt: {
          type: 'boolean',
          default: true,
        },
        enforce_structured_output: {
          type: 'boolean',
          default: true,
        },
      },
    },
  },
  {
    name: 'codex_batch_exec',
    description:
      'Execute up to 6 independent Codex work orders in parallel on separate cache lanes. Enforces strictly disjoint allowed_paths for write tasks sharing a workspace, isolates concurrent sibling edits in Git, runs all runtime guardrails on each worker, and returns consolidated ground-truth reports.',
    inputSchema: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'High-level objective sent to the Testeur-Contrôleur, which splits it into 3 disjoint worker tasks and loops with Workers until COMPLETE or VETO.',
        },
        tasks_json: {
          type: 'string',
          description: 'Optional JSON-stringified array of worker task objects (fallback when nested objects in tasks[] are unavailable).',
        },
        tester_json: {
          type: 'string',
          description: 'Optional JSON-stringified tester config object.',
        },
        cwd: {
          type: 'string',
          description: 'Default workspace directory for tasks that omit cwd.',
        },
        max_concurrency: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: DEFAULT_CONFIG.max_concurrency,
          description: `Maximum concurrent Codex workers (1-4, default ${DEFAULT_CONFIG.max_concurrency}).`,
        },
        profile: {
          type: 'string',
          enum: ['max', 'heavy', 'logic', 'worker', 'fast'],
          description: `Reasoning effort preset (defaults to "${DEFAULT_CONFIG.profile}" -> "${DEFAULT_CONFIG.reasoning_effort}").`,
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'danger-full-access', 'read-only'],
          default: DEFAULT_CONFIG.sandbox,
        },
        strict_guard: {
          type: 'boolean',
          default: true,
        },
        auto_revert_violations: {
          type: 'boolean',
          default: true,
        },
        session_mode: {
          type: 'string',
          enum: ['auto', 'fresh'],
          default: 'auto',
        },
        timeout_sec: {
          type: 'integer',
          minimum: 15,
          maximum: 1500,
          default: DEFAULT_CONFIG.worker_timeout_sec,
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            required: ['task'],
            properties: {
              id: { type: 'string', description: 'Logical task label (e.g. "api-module").' },
              lane: { type: 'string', description: 'Unique cache lane name (auto-assigned if omitted).' },
              cwd: { type: 'string', description: 'Override workspace directory for this task.' },
              task: { type: 'string', description: 'Concrete imperative Work Order.' },
              allowed_paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Required disjoint whitelist when multiple write tasks share one cwd.',
              },
              forbidden_paths: {
                type: 'array',
                items: { type: 'string' },
              },
              readonly_paths: { type: 'array', items: { type: 'string' } },
              profile: { type: 'string', enum: ['max', 'heavy', 'logic', 'worker', 'fast'] },
              reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
              sandbox: { type: 'string', enum: ['workspace-write', 'danger-full-access', 'read-only'] },
              timeout_sec: { type: 'integer', minimum: 15, maximum: 1500 },
              max_commands: { type: 'integer', minimum: 1, maximum: 120 },
              max_files_changed: { type: 'integer', minimum: 1, maximum: 500 },
            },
          },
        },
      },
    },
  },
  {
    name: 'codex_wave_pipeline',
    description:
      'Execute one project-scoped isolated git-worktree wave with ownership checks and controlled integration. Requires measurable acceptance criteria; COMPLETE is accepted only when every criterion maps to an exact command and successful exit code observed by the runtime. Enforces the session budget and single-pipeline lock.',
    inputSchema: {
      type: 'object',
      properties: {
        objective: {
          type: 'string',
          description: 'High-level objective sent to the Testeur-Contrôleur, which splits it into 3 disjoint worker tasks and loops with Workers until COMPLETE or VETO.',
        },
        tasks_json: {
          type: 'string',
          description: 'Optional JSON-stringified array of worker task objects (fallback when nested objects in tasks[] are unavailable).',
        },
        tester_json: {
          type: 'string',
          description: 'Optional JSON-stringified tester config object.',
        },
        cwd: {
          type: 'string',
          description: 'Default workspace directory for tasks and Tester.',
        },
        max_concurrency: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: DEFAULT_CONFIG.max_concurrency,
        },
        profile: {
          type: 'string',
          enum: ['max', 'heavy', 'logic', 'worker', 'fast'],
        },
        reasoning_effort: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        sandbox: {
          type: 'string',
          enum: ['workspace-write', 'danger-full-access', 'read-only'],
          default: DEFAULT_CONFIG.sandbox,
        },
        strict_guard: {
          type: 'boolean',
          default: true,
        },
        auto_revert_violations: {
          type: 'boolean',
          default: true,
        },
        timeout_sec: {
          type: 'integer',
          minimum: 15,
          maximum: 1500,
          default: DEFAULT_CONFIG.worker_timeout_sec,
        },
        max_commands: {
          type: 'integer',
          minimum: 1,
          maximum: 120,
          default: DEFAULT_CONFIG.max_commands,
        },
        async: {
          type: 'boolean',
          default: true,
          description: 'Defaults to true so Concepteur waits cleanly via neon-wait-jobs on pl_* job_id.',
        },
        tester: {
          type: 'object',
          description: 'Configuration for the warm Testeur-Contrôleur lane (gpt-6-luna).',
          properties: {
            lane: { type: 'string', default: 'testeur-controleur' },
            acceptance_criteria: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 8 },
              description: 'Required measurable criteria. The tester must cite each exact criterion and a successful command that the runtime observed.',
            },
            max_loops: {
              type: 'integer',
              minimum: 0,
              maximum: 2,
              default: 2,
              description: 'Max Worker <- Tester gap-feedback follow-up rounds before escalating.',
            },
            allowed_paths: { type: 'array', items: { type: 'string' } },
            forbidden_paths: { type: 'array', items: { type: 'string' } },
            readonly_paths: { type: 'array', items: { type: 'string' } },
            model: { type: 'string' },
            profile: { type: 'string', enum: ['max', 'heavy', 'logic', 'worker', 'fast'] },
            reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
            sandbox: { type: 'string', enum: ['workspace-write', 'danger-full-access', 'read-only'] },
            timeout_sec: { type: 'integer', minimum: 15, maximum: 1500 },
            max_commands: { type: 'integer', minimum: 1, maximum: 120 },
          },
        },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          items: {
            type: 'object',
            required: ['task'],
            properties: {
              id: { type: 'string' },
              lane: { type: 'string' },
              cwd: { type: 'string' },
              task: { type: 'string' },
              allowed_paths: { type: 'array', items: { type: 'string' } },
              forbidden_paths: { type: 'array', items: { type: 'string' } },
              readonly_paths: { type: 'array', items: { type: 'string' } },
              profile: { type: 'string', enum: ['max', 'heavy', 'logic', 'worker', 'fast'] },
              reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
              sandbox: { type: 'string', enum: ['workspace-write', 'danger-full-access', 'read-only'] },
              timeout_sec: { type: 'integer', minimum: 15, maximum: 1500 },
              max_commands: { type: 'integer', minimum: 1, maximum: 120 },
              max_files_changed: { type: 'integer', minimum: 1, maximum: 500 },
            },
          },
        },
      },
    },
  },
  {
    name: 'codex_resume',
    description:
      'Send a guarded follow-up or fix directive to an existing thread_id while preserving cache-identical flags and runtime guardrails.',
    inputSchema: {
      type: 'object',
      required: ['thread_id', 'instruction'],
      properties: {
        thread_id: { type: 'string' },
        instruction: { type: 'string' },
        cwd: { type: 'string' },
        allowed_paths: { type: 'array', items: { type: 'string' } },
        forbidden_paths: { type: 'array', items: { type: 'string' } },
        readonly_paths: { type: 'array', items: { type: 'string' } },
        strict_guard: { type: 'boolean', default: true },
        allow_destructive: { type: 'boolean', default: false },
        auto_revert_violations: { type: 'boolean' },
        kill_on_scope_violation: { type: 'boolean' },
        max_commands: { type: 'integer', minimum: 1, maximum: 120, default: DEFAULT_CONFIG.max_commands },
        max_files_changed: { type: 'integer', minimum: 1, maximum: 500 },
        profile: { type: 'string', enum: ['max', 'heavy', 'logic', 'worker', 'fast'] },
        reasoning_effort: { type: 'string', enum: ['low', 'medium', 'high', 'xhigh', 'max'] },
        model: { type: 'string', default: DEFAULT_CONFIG.model },
        sandbox: { type: 'string', enum: ['workspace-write', 'danger-full-access', 'read-only'], default: DEFAULT_CONFIG.sandbox },
        images: { type: 'array', items: { type: 'string' } },
        timeout_sec: { type: 'integer', minimum: 15, maximum: 1500, default: DEFAULT_CONFIG.worker_timeout_sec },
        async: { type: 'boolean', default: false },
        lean_mode: { type: 'boolean', default: true },
        use_silent_worker_prompt: { type: 'boolean', default: true },
        enforce_structured_output: { type: 'boolean', default: true },
      },
    },
  },
  {
    name: 'codex_job_status',
    description:
      'Inspect live progress (active command, commands executed) or final ground-truth report, guard_audit, and cache_metrics for a job. Omit job_id to list recent jobs. Supports wait_sec (0-60).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        wait_sec: { type: 'integer', minimum: 0, maximum: 60, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 },
      },
    },
  },
  {
    name: 'codex_job_cancel',
    description: 'Immediately terminate a stuck, looping, or off-track Codex worker process tree.',
    inputSchema: {
      type: 'object',
      required: ['job_id'],
      properties: {
        job_id: { type: 'string' },
      },
    },
  },
  {
    name: 'codex_cache_manage',
    description:
      'Inspect, reset, or prune persistent workspace cache lanes (thread_id, context fill %, last-call cache hit %, idle age, busy state).',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'reset', 'prune'], default: 'status' },
        cwd: { type: 'string' },
        lane: { type: 'string' },
        max_idle_minutes: { type: 'integer', minimum: 1, maximum: 1440 },
      },
    },
  },
  {
    name: 'codex_health',
    description:
      'Verify Codex binary discovery, CLI version, model catalog readiness, runtime guardrail defaults, active cache lanes, and recent jobs.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];
