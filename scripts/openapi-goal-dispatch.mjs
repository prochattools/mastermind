const repoPath = {
  type: 'string',
  pattern: '^(?!/)(?!.*(?:^|/)\.\.(?:/|$)).+',
  description: 'Repository-relative path inside the exact Workbench source.'
}

const boundedStringList = (description, maxItems) => ({
  type: 'array',
  maxItems,
  items: { type: 'string', maxLength: 240 },
  description
})

const goalReadSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    mode: { type: 'string', enum: ['read_range', 'read_symbol', 'grep_context'] },
    path: repoPath,
    pattern: { type: 'string', maxLength: 500 },
    regex: { type: 'boolean' },
    symbol: { type: 'string', maxLength: 180 },
    startLine: { type: 'integer', minimum: 1 },
    endLine: { type: 'integer', minimum: 1 },
    before: { type: 'integer', minimum: 0, maximum: 40 },
    after: { type: 'integer', minimum: 0, maximum: 60 },
    maxMatches: { type: 'integer', minimum: 1, maximum: 10 }
  },
  required: ['mode', 'path']
}

const goalCommandSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    commandKind: { type: 'string', enum: ['git_status_short', 'git_diff_name_only', 'git_log_latest', 'run_exact_command'] },
    executable: { type: 'string', enum: ['rg'] },
    args: { type: 'array', maxItems: 24, items: { type: 'string', maxLength: 240 }, description: 'For rg searches, use exact knownFiles as search paths whenever they are available; do not search whole scope directories because -m is per file and does not cap total output. Include -m 1 and --max-columns 200 before the pattern and search paths.' },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 12000 }
  },
  required: ['commandKind']
}

const packetStepSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    type: { type: 'string', enum: ['create', 'overwrite', 'patch', 'append', 'delete_file', 'move'] },
    path: repoPath,
    to: repoPath,
    content: { type: 'string', maxLength: 300000 },
    find: { type: 'string', maxLength: 100000 },
    replace: { type: 'string', maxLength: 100000 }
  },
  required: ['type', 'path']
}

const validationSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    commandKind: { type: 'string', enum: ['git_diff_check', 'type_check_web', 'type_check_cli', 'validate_json_files', 'security_scan_paths', 'run_package_script', 'run_package_test', 'run_package_test_marker'] },
    timeoutMs: { type: 'integer', minimum: 1000, maximum: 900000 },
    paths: { type: 'array', maxItems: 50, items: repoPath },
    packageDir: repoPath,
    scriptName: { type: 'string', maxLength: 120 },
    marker: { type: 'string', maxLength: 200 },
    patternSet: { type: 'string', enum: ['forbidden_runtime_execution', 'forbidden_secret_material', 'forbidden_upload_network', 'forbidden_all_high_risk'] }
  },
  required: ['commandKind']
}

export const goalDispatchSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'One bounded task packet within a durable project goal. For a read-only packet set readOnly=true, provide bounded reads or commands, and set steps to []; for implementation include bounded mutation steps. For a multi-task roadmap, set continueRoadmap=true and dispatch each next active task after the prior packet completes. Workbench performs permitted reads, edits, validation, and explicitly authorized commit locally; do not issue per-command Actions within a packet.',
  properties: {
    version: { type: 'integer', enum: [1] },
    continueRoadmap: { type: 'boolean', description: 'Set true when this packet completes one task in a persisted multi-task roadmap; the run remains active for planning and dispatching the next task. Omit for a terminal single-packet Quick Mode goal.' },
    expectedOutcome: { type: 'string', minLength: 1, maxLength: 500 },
    scope: boundedStringList('Bounded repository-relative scope: exact files or directory prefixes for this goal.', 20),
    knownFiles: boundedStringList('Optional files already known to be relevant.', 20),
    knownSymbols: boundedStringList('Optional symbols already known to be relevant.', 20),
    constraints: boundedStringList('Bounded safety or implementation constraints.', 12),
    nonGoals: boundedStringList('Explicit work that must not be performed.', 12),
    stopConditions: boundedStringList('Conditions that stop local execution and produce a blocker.', 8),
    confirmationPolicy: { type: 'string', enum: ['none', 'single_exact'] },
    confirmedByUser: { type: 'boolean', description: 'Set true only when the user explicitly approved the exact goal scope and commit scope.' },
    terminalResult: {
      type: 'object',
      additionalProperties: false,
      properties: {
        style: { type: 'string', enum: ['natural_language'] },
        include: { type: 'array', minItems: 1, maxItems: 6, items: { type: 'string', enum: ['summary', 'changed_files', 'validation', 'commit', 'warnings', 'blocker'] } }
      },
      required: ['style', 'include']
    },
    reads: { type: 'array', maxItems: 5, items: goalReadSchema },
    commands: { type: 'array', maxItems: 3, items: goalCommandSchema },
    readOnly: { type: 'boolean', description: 'Set true for a read-only goal. Read-only goals may and normally should use steps: [] when bounded reads or commands provide the work.' },
    steps: { type: 'array', maxItems: 5, description: 'Required packet step array. Use [] for a read-only goal; otherwise include only bounded mutation steps inside scope.', items: packetStepSchema },
    validation: { type: 'array', maxItems: 3, items: validationSchema },
    commit: {
      type: 'object',
      additionalProperties: false,
      properties: {
        enabled: { type: 'boolean' },
        authorized: { type: 'boolean', description: 'Required true for a goal-level commit.' },
        message: { type: 'string', maxLength: 200 },
        body: { type: 'string', maxLength: 1000 }
      },
      required: ['enabled']
    },
    push: {
      type: 'object',
      additionalProperties: false,
      description: 'Optional durable goal-level push authority. Set only when the user explicitly authorizes delivery; requires an authorized commit and is bound by Mastermind to the exact configured remote identity and local branch. The owner must still invoke push_run after the roadmap completes.',
      properties: {
        enabled: { type: 'boolean', enum: [true] },
        authorized: { type: 'boolean', enum: [true] },
        remote: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._-]+$' },
        branch: { type: 'string', minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9._/-]+$' }
      },
      required: ['enabled', 'authorized', 'remote', 'branch']
    },
    pushIntent: { type: 'string', enum: ['not_requested', 'explicitly_authorized'], description: 'Legacy governed external-delegation intent; direct Builder delivery uses the bounded push object and explicit push_run lifecycle operation.' }
  },
  required: ['version', 'expectedOutcome', 'scope', 'confirmationPolicy', 'terminalResult', 'steps']
}

const roadmapTaskSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 120 },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    status: { type: 'string', enum: ['pending', 'running'] },
    description: { type: 'string', maxLength: 1000 },
    acceptanceCriteria: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 400 } },
    validation: { type: 'array', maxItems: 10, items: { type: 'string', maxLength: 300 } }
  },
  required: ['id', 'title', 'status', 'description', 'acceptanceCriteria', 'validation']
}

const roadmapPhaseSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 120 },
    title: { type: 'string', minLength: 1, maxLength: 200 },
    status: { type: 'string', enum: ['pending', 'running'] },
    tasks: { type: 'array', minItems: 1, maxItems: 20, items: roadmapTaskSchema }
  },
  required: ['id', 'title', 'tasks']
}

export function applyGoalDispatchSchema(schema) {
  const target = schema?.paths?.['/api/actions/apply-file-change']?.post?.requestBody?.content?.['application/json']?.schema
  if (!target?.properties) throw new Error('Cannot attach goalDispatch: apply-file-change schema is missing')
  const changeTypes = target.properties.changeType?.enum
  if (!Array.isArray(changeTypes)) throw new Error('Cannot attach Builder lifecycle: changeType enum is missing')
  if (!changeTypes.includes('push_run')) changeTypes.push('push_run')
  target.properties.changeType.description = 'File operations or bounded Mastermind run lifecycle: create_run, resume_run, close_run, and push_run (only when the exact goal recorded push authority).'
  target.properties.runId = {
    ...target.properties.runId,
    description: 'Exact durable Mastermind run ID for resume_run, close_run, or explicitly authorized push_run; never infer it.'
  }
  target.properties.goalDispatch = goalDispatchSchema
  target.properties.roadmapPhases = {
    type: 'array',
    minItems: 1,
    maxItems: 20,
    description: 'For create_run, persist the goal-specific roadmap before dispatching the first task. Use unique ids, one running active task, and pending later tasks; the full run may contain up to 100 tasks.',
    items: roadmapPhaseSchema
  }
  return schema
}
