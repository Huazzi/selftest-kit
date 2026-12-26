import { observeTool } from "../core/tool-fingerprint.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describeEvidenceAction } from "../core/assertion-evidence.js";
import { loadCaseResultsFile } from "../core/case-store.js";
import { assertReviewedScope } from "../core/charter-review.js";
import { sortTablesChildFirst } from "../core/cleanup-planner.js";
import { decideRound } from "../core/round-decision.js";
import {
  type LoadedConfig,
  deriveEnvLabel,
  loadConfig,
  resolveTargetRepos,
} from "../core/config.js";
import { getCurrentBranch, getHeadCommit } from "../core/git.js";
import { computePrdFingerprints } from "../core/prd-fingerprint.js";
import { declaredRoles, runConflictWarning } from "../core/run-conflicts.js";
import {
  addRoundAmendment,
  compareRounds,
  findRunDir,
  loadRunFile,
  nextRound,
  saveRunFile,
  startRun,
  updateRoundMetrics,
} from "../core/run-store.js";
import {
  type BrowserDriver,
  BrowserDriverSchema,
  type RepoSnapshot,
  type RunFile,
  type RunRound,
  type RoundMetrics,
  StepPhaseSchema,
} from "../core/schemas.js";
import { categoryOf, detailedTiming, executionDiagnostics, shortActivity, stepContext, type StepContext } from "../core/timing.js";
import {
  activityOverlap, activityNames,
  appendStepLog,
  branchLabel,
  computeRoundPace,
  corePaceWarning,
  dbRecovery,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import { CliError } from "../utils/output.js";
import { coverageText, reviewCore, type CoreGap } from "../core/core-coverage.js";

function parseDriver(raw?: string): BrowserDriver | undefined {
  if (!raw) return undefined;
  const res = BrowserDriverSchema.safeParse(raw);
  if (!res.success) {
    throw new CliError(
      `Invalid driver "${raw}". Expected "agent-browser", "playwright-mcp", or "ego-browser".`,
      2,
    );
  }
  return res.data;
}

function collectGitMetadata(loaded: LoadedConfig): {
  branch: string;
  commit: string;
  repos?: RepoSnapshot[];
  repoCommits?: Record<string, string>;
} {
  const targets = resolveTargetRepos(loaded);
  if (targets.length === 0) {
    return {
      branch: "blackbox",
      commit: "none",
    };
  }
  if (targets.length === 1 && targets[0]?.role === "single") {
    return {
      branch: getCurrentBranch(targets[0].path),
      commit: getHeadCommit(targets[0].path),
    };
  }

  const repos: RepoSnapshot[] = [];
  const repoCommits: Record<string, string> = {};
  for (const t of targets) {
    if (t.role === "single") continue;
    const branch = getCurrentBranch(t.path);
    const commit = getHeadCommit(t.path);
    repos.push({
      role: t.role,
      path: t.path,
      branch,
      commit,
    });
    repoCommits[t.role] = commit;
  }

  return {
    branch: repos.map((r) => `${r.role}:${r.branch}`).join(" | "),
    commit: repos.map((r) => `${r.role}:${r.commit}`).join(" | "),
    repos,
    repoCommits,
  };
}

export function runStartCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  slug: string;
  title?: string;
  branch?: string;
  targetRef?: string;
  deployedVersion?: string;
  driver?: string;
  prdPaths?: string[];
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const gitMeta = collectGitMetadata(loaded);
  const browserDriver =
    parseDriver(params.driver) ??
    (loaded.config.browser.enabled ? loaded.config.browser.driver : undefined);
  const prdFingerprints =
    params.prdPaths && params.prdPaths.length > 0
      ? computePrdFingerprints(params.prdPaths, params.cwd)
      : undefined;

  const started = startRun({
    runsDir,
    slug: params.slug,
    title: params.title,
    branch: params.branch || gitMeta.branch,
    commit: gitMeta.commit,
    repos: gitMeta.repos,
    repoCommits: gitMeta.repoCommits,
    targetRef: params.targetRef?.trim() || undefined,
    deployedVersion: params.deployedVersion?.trim() || undefined,
    env: deriveEnvLabel(loaded.config.env),
    browserDriver,
    prdFingerprints,
  });
  observeTool(started.runDir,"R1",browserDriver,true);
  return started;
}

export function runNextRoundCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  targetRef?: string;
  deployedVersion?: string;
  driver?: string;
  prdPaths?: string[];
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const gitMeta = collectGitMetadata(loaded);
  const browserDriver = parseDriver(params.driver);
  const prdFingerprints =
    params.prdPaths && params.prdPaths.length > 0
      ? computePrdFingerprints(params.prdPaths, params.cwd)
      : undefined;

  const opened = nextRound({
    runsDir,
    runId: params.runId,
    commit: gitMeta.commit,
    repoCommits: gitMeta.repoCommits,
    targetRef: params.targetRef?.trim() || undefined,
    deployedVersion: params.deployedVersion?.trim() || undefined,
    browserDriver,
    prdFingerprints,
  });
  observeTool(opened.runDir,opened.round,browserDriver??loaded.config.browser.driver,true);
  return opened;
}

export function runStatusCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  return readRunStatus(loaded, params.runId);
}

function readRunStatus(loaded: LoadedConfig, runId: string) {
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), runId);
  const runFile = loadRunFile(runDir);
  return { runDir, runFile };
}

export function runPaceCommand(params: Parameters<typeof runStatusCommand>[0] & {
  round: string;
  targetMin?: number;
}) {
  const loaded = loadConfig(params.cwd, params);
  const { runDir, runFile } = readRunStatus(loaded, params.runId);
  const round = runFile.rounds.find(r => r.round === params.round);
  if (!round) throw new CliError("Unknown round", 2);
  if (
    params.targetMin !== undefined &&
    (!Number.isInteger(params.targetMin) || params.targetMin < 5 || params.targetMin > 120)
  ) {
    throw new CliError("Expected --target-min to be an integer between 5 and 120 (recommended: 15 or 30)", 2);
  }
  const steps = readStepLog(runDir, params.round);
  const pace = computeRoundPace(steps, {
    live: round.status === "open",
    targetMin: params.targetMin,
  });
  if (!pace) throw new CliError("Need a step log with valid timestamps", 1);
  const work = roundWork(runDir, runFile, round, loaded.config.database.cleanup_table_order);
  const sealPath = join(runDir, "baseline-seal-" + round.round + ".json");
  let sealedAt: string | undefined;
  if (existsSync(sealPath)) {
    try {
      const seal = JSON.parse(readFileSync(sealPath, "utf8"));
      if (seal.runId === runFile.runId && seal.round === round.round && typeof seal.sealedAt === "string") {
        sealedAt = seal.sealedAt;
      }
    } catch { /* An incomplete manifest has no usable boundary. */ }
  }
  return { ...pace, ...work, diagnostics: executionDiagnostics(steps, sealedAt) };
}

export interface ResumeWorkItem {
  id: string;
  scope: string;
  group: string;
  status: string;
  pendingAssertions?: string[];
  branches?: CoreGap[];
  next?: string;
  reason?: string;
}

function onlyBlocked(item: { branches?: CoreGap[] }) {
  return item.branches?.every(g => g.status === "blocked") ?? false;
}

function pendingFirst(a: ResumeWorkItem | { branches: CoreGap[] }, b: typeof a) {
  return Number(onlyBlocked(a)) - Number(onlyBlocked(b));
}

function roundWork(runDir: string, run: RunFile, round: RunRound, cleanupOrder: string[]) {
  const review = reviewCore(runDir, round.round);
  const { matrix, coreCoverage, coreGaps, assertionCoverage, reqCoverage } = review;
  const decision = decideRound({ round, review });
  const rows = new Map(matrix.rows.map(row => [row.caseId.split(/\s+/)[0]!, row]));
  const planned = new Map(review.plan?.allCases.map(c => [c.id, c]));
  const actions = assertionCoverage ? [...assertionCoverage.supplements, ...assertionCoverage.reviews] : [];
  const reusableCases: Array<{ id: string; status: string }> = [];
  const remainingCases: ResumeWorkItem[] = [];
  const optionalCases: ResumeWorkItem[] = [];
  const deferredCases: ResumeWorkItem[] = [];

  // Keep each original branch ID. Only an explicit, still active link moves work to a defect.
  const defectRetests = decision.activeDefects.flatMap(card => {
    const defect = review.defects.find(d => d.id === card.id)!;
    return card.blockedBranches.length || defect.status === "not_retested"
      ? [{ ...card, acceptance: defect.acceptance, cases: defect.cases }] : [];
  });
  const activeIds = new Set(defectRetests.map(d => d.id));
  const unique = (values: Array<string | undefined>) => [...new Set(values.filter(Boolean))].join("。") || undefined;
  for (const id of new Set([...planned.keys(), ...rows.keys()])) {
    const row = rows.get(id);
    const plan = planned.get(id);
    const status = row?.result ?? "未执行";
    const scope = plan?.scope ?? "其他";
    const group = plan?.group ?? "—";
    const gaps = coreGaps.filter(g => g.caseId === id);
    if (gaps.length) {
      const branches = gaps.filter(g => !g.blockedBy || !activeIds.has(g.blockedBy)).map(g => {
        if (!g.blockedBy) return g;
        // The defect is gone. Use the same recovery text as the decision, never the case's shared cause.
        const risk = decision.coreRisks.find(r => r.branches.includes(g));
        return { ...g, reason: risk?.reason, next: risk?.next };
      });
      if (!branches.length) continue;
      const proof = actions.filter(a => a.caseId === id && a.recordedStatus === "pass" &&
        branches.some(g => g.assertionId === a.assertionId && g.behavior === a.text));
      remainingCases.push({
        id, scope, group, branches,
        status: row?.normalizedStatus === "fail" ? "失败(待补独立分支)" : status,
        pendingAssertions: row?.checks?.length ? branches.map(g => g.behavior) : undefined,
        reason: unique(branches.map(g => g.reason)),
        next: unique([...proof.map(describeEvidenceAction), ...branches.map(g => g.next)]),
      });
      continue;
    }

    const open = row?.checks?.filter(c => (c.status === "pending" || c.status === "blocked") &&
      c.recordedStatus !== "fail") ?? [];
    if (!open.length && !row?.unverifiedFailure && (row?.normalizedStatus === "pass" || row?.normalizedStatus === "fail")) {
      reusableCases.push({ id, status });
    } else if (scope !== "核心") {
      const list = scope === "暂缓" || scope === "待确认" || row?.normalizedStatus === "pending"
        ? deferredCases : optionalCases;
      list.push({ id, scope, group, status, reason: row?.followUp?.reason ?? plan?.condition,
        pendingAssertions: open.length ? open.map(c => c.text) : undefined });
    }
  }
  remainingCases.sort(pendingFirst);

  const unresolved = run.unregistered.filter(u => u.round === round.round && !u.resolution);
  const ledgerWarning = unresolved.length
    ? `${unresolved.length} 项未核销（含 ${unresolved.filter(u => u.write).length} 项未决写入），先只读对账并核销，勿重放写请求或执行清理。`
    : sortTablesChildFirst(run.records.filter(r => r.round === round.round), cleanupOrder).conflict;
  return {
    decision, coreGaps, remainingCases, defectRetests, optionalCases, deferredCases, reusableCases,
    hasManualDecision: !!round.verdict || round.amendments.length > 0,
    coreCoverage, reqCoverage, assertionCoverage, coreWarning: corePaceWarning(decision), ledgerWarning,
  };
}

export function formatRoundWork(work: ReturnType<typeof roundWork>, all = false) {
  const { decision, ledgerWarning, defectRetests, assertionCoverage } = work;
  const branch = (g: CoreGap) => [branchLabel(g), g.behavior !== g.caseId && g.behavior].filter(Boolean).join(" ");
  const lines = [
    decision.recommendation === "conditional" && work.coreGaps.length && !work.hasManualDecision ? decision.headline
      : decision.headline + " · " + decision.reason,
  ];
  if (ledgerWarning) lines.push("[WARN] " + ledgerWarning);
  for (const risk of [...decision.coreRisks].sort(pendingFirst)) {
    const title = onlyBlocked(risk) ? "核心受阻" : "优先核对";
    lines.push([title, risk.branches.map(branch).join("、"), risk.reason, risk.next].filter(Boolean).join(" · "));
  }
  for (const card of defectRetests) {
    lines.push(["随缺陷复测", card.id, card.title, card.blockedBranches.map(branch).join("、"),
      ...card.acceptance].filter(Boolean).join(" · "));
  }
  if (all) {
    for (const [title, cases] of [["可选探索", work.optionalCases], ["暂缓或待确认", work.deferredCases]] as const) {
      for (const c of cases) lines.push([title, c.id, c.status, c.pendingAssertions?.join("、"), c.reason].filter(Boolean).join(" · "));
    }
    if (work.reusableCases.length) lines.push("已有结果 " + work.reusableCases.map(c => c.id + "(" + c.status + ")").join("、"));
    if (work.reqCoverage) lines.push(coverageText(work.reqCoverage));
    if (assertionCoverage) for (const diagnostic of [...assertionCoverage.supplements, ...assertionCoverage.reviews]) {
      lines.push("证据诊断 · " + describeEvidenceAction(diagnostic));
    }
  }
  return lines.join("\n");
}

export function runResumeCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  targetMin?: number;
  roles?: string[];
  note?: string;
}) {
  const targetMin = params.targetMin ?? 30;
  if (!Number.isInteger(targetMin) || targetMin < 5 || targetMin > 120) {
    throw new CliError("Expected --target-min to be an integer between 5 and 120", 2);
  }
  const loaded = loadConfig(params.cwd, params);
  const roles = declaredRoles(loaded, params.roles);
  const { runDir, runFile } = readRunStatus(loaded, params.runId);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  assertReviewedScope(runDir, params.round, loaded.config, { roles });
  // Validate the writable ledger first. The read-only matrix tolerates malformed legacy data.
  if (loadCaseResultsFile(runDir, params.round).round !== params.round) {
    throw new CliError("场景结果与当前轮次不符，请先核对结果文件", 2);
  }
  const work = roundWork(runDir, runFile, roundObj, loaded.config.database.cleanup_table_order);
  let reopened = false;
  if (roundObj.status !== "open") {
    roundObj.status = "open";
    reopened = true;
    saveRunFile(runDir, runFile);
  }

  const noteParts = [`targetMin=${targetMin}`];
  if (params.note?.trim()) {
    noteParts.push(params.note.trim());
  }
  appendStepLog(runDir, {
    ts: new Date().toISOString(),
    kind: "cmd",
    round: params.round,
    phase: "exec",
    driver: roundObj.browserDriver,
    action: "resume",
    roles,
    ok: true,
    durationMs: 0,
    retry: false,
    note: noteParts.join("; "),
  });

  const steps = readStepLog(runDir, params.round);
  const pace = computeRoundPace(steps, { live: true, targetMin });

  const roundRecords = runFile.records.filter((r) => r.round === params.round);
  const existingDbByTable: Record<string, number> = {};
  for (const r of roundRecords) {
    existingDbByTable[r.table] = (existingDbByTable[r.table] ?? 0) + 1;
  }

  return {
    runId: runFile.runId,
    round: params.round,
    warning: runConflictWarning(loaded, {
      current: { runDir, runId: runFile.runId, round: params.round, steps }, driver: roundObj.browserDriver,
    }),
    reopened,
    segmentIndex: pace?.segmentIndex ?? 1,
    targetMin,
    priorActiveMin: pace ? Number(((pace.totalActiveSec - pace.elapsedSec) / 60).toFixed(1)) : 0,
    interSegmentWaitMin: pace ? Number((pace.interSegmentWaitSec / 60).toFixed(1)) : 0,
    ...work,
    dbRecovery: pace?.dbRecovery,
    existingDbRecords: {
      totalRows: roundRecords.length,
      tables: Object.keys(existingDbByTable).length,
      byTable: existingDbByTable,
    },
  };
}

export function runMetricsCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  fromLog?: boolean;
  driver?: string;
  durationSec?: number;
  authFailures?: number;
  uiStepsTotal?: number;
  uiStepsFailed?: number;
  uiStepsRetries?: number;
  notes?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");

  let fromLogMetrics: RoundMetrics = {};
  if (params.fromLog) {
    const runDir = findRunDir(runsDir, params.runId);
    const entries = readStepLog(runDir, params.round);
    if (entries.length === 0) {
      throw new CliError(
        `No step-log entries found for ${params.runId} ${params.round} (expected step-log-${params.round}.jsonl).`,
        1,
      );
    }
    fromLogMetrics = summarizeStepLog(entries);
    if (loaded.config.execution?.metrics?.detailed_timing) {
      const round = loadRunFile(runDir).rounds.find(r => r.round === params.round);
      if (round) fromLogMetrics.timing = detailedTiming(entries, round.startedAt);
    }
  }

  const metrics: RoundMetrics = {
    ...fromLogMetrics,
    ...(params.driver ? { browserDriver: parseDriver(params.driver) } : {}),
    ...(params.durationSec !== undefined
      ? { durationSec: params.durationSec }
      : {}),
    ...(params.authFailures !== undefined
      ? { authFailures: params.authFailures }
      : {}),
    ...(params.uiStepsTotal !== undefined
      ? { uiStepsTotal: params.uiStepsTotal }
      : {}),
    ...(params.uiStepsFailed !== undefined
      ? { uiStepsFailed: params.uiStepsFailed }
      : {}),
    ...(params.uiStepsRetries !== undefined
      ? { uiStepsRetries: params.uiStepsRetries }
      : {}),
    ...(params.notes !== undefined ? { notes: params.notes } : {}),
  };

  return updateRoundMetrics(runsDir, params.runId, params.round, metrics);
}

export function runLogStepCommand(params: StepContext & {
  roles?: string[];
  event?: string;
  operationId?: string;
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  phase: string;
  action: string;
  activity?: boolean;
  targetMin?: number;
  ok: boolean;
  durationMs: number;
  driver?: string;
  retry?: boolean;
  note?: string;
}) {
  const phaseRes = StepPhaseSchema.safeParse(params.phase);
  if (!phaseRes.success) {
    throw new CliError(
      `Invalid --phase "${params.phase}". Expected: prep | exec | evidence | recover`,
      2,
    );
  }
  if (
    params.targetMin !== undefined &&
    (!Number.isInteger(params.targetMin) || params.targetMin < 5 || params.targetMin > 120)
  ) {
    throw new CliError("Expected --target-min to be an integer between 5 and 120", 2);
  }
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(
      `Round "${params.round}" not found in run ${params.runId}.`,
      2,
    );
  }

  if (params.action === "verify" && (params.activity || params.category === "report")) {
    throw new CliError("Use evidence verify --require-actions to record a verified endpoint.", 2);
  }
  if (params.activity && !activityNames.includes(params.action)) {
    throw new CliError("Expected activity: " + activityNames.join(", "), 2);
  }
  const detailed = loaded.config.execution?.metrics?.detailed_timing;
  const now = Date.now();
  const kind = params.activity ? "cmd" : "ui";
  const fallback = categoryOf({ kind, phase: phaseRes.data, action: params.action });
  let context = detailed ? stepContext(params, fallback) : undefined;
  let durationMs = params.durationMs;
  let event: "begin" | "end" | undefined;
  if (params.event !== undefined || params.operationId !== undefined) {
    if (!detailed || !params.activity || !params.operationId?.trim() || !fallback ||
        params.action.startsWith("db-") || durationMs !== 0 ||
        (params.event !== "begin" && params.event !== "end")) {
      throw new CliError("Paired timing requires detailed_timing, --activity, --event begin|end and --operation-id without a duration", 2);
    }
    event = params.event;
    const prior = readStepLog(runDir, params.round).filter(e => e.operationId === params.operationId);
    if (event === "begin" && prior.length) throw new CliError("Duplicate --operation-id", 2);
    if (event === "end") {
      const first = prior[0];
      if (prior.length !== 1 || first?.event !== "begin" || first.action !== params.action ||
          (params.worker && params.worker !== first.worker) || (params.group && params.group !== first.group) ||
          (params.testCase && params.testCase !== first.case)) {
        throw new CliError("No matching open activity for --operation-id", 2);
      }
      context = stepContext({ worker: first.worker, group: first.group, testCase: first.case }, first.category);
      durationMs = now - Date.parse(first.ts);
    }
  }
  if (context && params.activity && params.category && params.category !== fallback) {
    throw new CliError("Activity category must match --action", 2);
  }
  const starting = params.activity && params.action === "start";
  if (starting) assertReviewedScope(runDir, params.round, loaded.config, { roles: params.roles });
  if (params.roles && !starting) throw new CliError("--roles requires --activity --action start", 2);
  const roles = declaredRoles(loaded, params.roles);
  const dbEvent = params.activity && params.action.startsWith("db-");
  if (dbEvent) {
    const current = dbRecovery(readStepLog(runDir, params.round));
    if (!params.note?.trim()) throw new CliError("DB recovery requires --note with redacted evidence", 2);
    if (params.action === "db-probe" && !current) throw new CliError("Record db-down before db-probe", 2);
    if (params.action === "db-ready" && (current?.next !== "reconcile" || !params.ok)) {
      throw new CliError("db-ready requires a successful db-probe and ledger reconciliation", 2);
    }
  }
  const noteParts: string[] = [];
  if (params.targetMin !== undefined && params.activity && params.action === "start") {
    noteParts.push(`targetMin=${params.targetMin}`);
  }
  if (params.note) {
    noteParts.push(params.note);
  }
  const overlap = event==="end" ? activityOverlap(readStepLog(runDir,params.round),now-durationMs,now,context?.worker) : undefined;
  if (overlap?.commands) noteParts.push("Automatic steps overlap: "+overlap.overlapMs+"ms; exclusive "+overlap.exclusiveMs+"ms");
  const mergedNote = noteParts.length > 0 ? noteParts.join("; ") : undefined;

  const logged = appendStepLog(runDir, {
    ts: new Date(now).toISOString(),
    roles,
    ...context,
    ...(event ? { event, operationId: params.operationId } : {}),
    ...(params.activity ? { kind: "cmd" as const } : {}),
    round: params.round,
    phase: phaseRes.data,
    driver: parseDriver(params.driver) ?? roundObj.browserDriver,
    action: params.action,
    ok: dbEvent && params.action === "db-down" ? false : params.ok,
    durationMs,
    retry: Boolean(params.retry),
    ...(mergedNote ? { note: mergedNote } : {}),
  });
  const warning = starting ? runConflictWarning(loaded, {
    current: { runDir, runId: runFile.runId, round: params.round, steps: readStepLog(runDir, params.round) },
    driver: logged.entry.driver,
  }) : shortActivity(logged.entry)
    ? "Activity under 1s. Check begin/end bracket the actual work, including MCP calls. Never backfill estimates."
    : undefined;
  return { ...logged, warning, overlap, dbRecovery: dbEvent ? dbRecovery(readStepLog(runDir, params.round)) : undefined };
}

export function runAmendCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  conclusion: string;
  resolvedItems?: string[];
  remainingRisks?: string[];
  note: string;
  ref?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  return addRoundAmendment({
    runsDir,
    runId: params.runId,
    round: params.round,
    conclusion: params.conclusion,
    resolvedItems: params.resolvedItems,
    remainingRisks: params.remainingRisks,
    note: params.note,
    ref: params.ref,
  });
}

export function runCompareCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  rounds?: string[];
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  return compareRounds(runFile, params.rounds);
}
