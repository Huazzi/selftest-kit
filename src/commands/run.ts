import { join } from "node:path";
import {
  type LoadedConfig,
  loadConfig,
  resolveTargetRepos,
} from "../core/config.js";
import { getCurrentBranch, getHeadCommit } from "../core/git.js";
import { computePrdFingerprints } from "../core/prd-fingerprint.js";
import {
  addRoundAmendment,
  compareRounds,
  findRunDir,
  loadRunFile,
  nextRound,
  startRun,
  updateRoundMetrics,
} from "../core/run-store.js";
import {
  type BrowserDriver,
  BrowserDriverSchema,
  type RepoSnapshot,
  type RoundMetrics,
  StepPhaseSchema,
} from "../core/schemas.js";
import {
  activityNames,
  appendStepLog,
  computeRoundPace,
  dbRecovery,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import { CliError } from "../utils/output.js";
import { recentSleep } from "../core/sleep.js";
import { reviewCore } from "../core/core-coverage.js";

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

function deriveEnvLabel(envCfg: LoadedConfig["config"]["env"]): string {
  const candidate =
    envCfg.frontend_base_url || envCfg.api_base_url || envCfg.health_check_url;
  if (candidate) {
    try {
      return new URL(candidate).host;
    } catch {
      return candidate;
    }
  }
  return "local";
}

export function runStartCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  slug: string;
  title?: string;
  branch?: string;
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

  return startRun({
    runsDir,
    slug: params.slug,
    title: params.title,
    branch: params.branch || gitMeta.branch,
    commit: gitMeta.commit,
    repos: gitMeta.repos,
    repoCommits: gitMeta.repoCommits,
    env: deriveEnvLabel(loaded.config.env),
    browserDriver,
    prdFingerprints,
  });
}

export function runNextRoundCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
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

  return nextRound({
    runsDir,
    runId: params.runId,
    commit: gitMeta.commit,
    repoCommits: gitMeta.repoCommits,
    browserDriver,
    prdFingerprints,
  });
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
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  return { runDir, runFile };
}

export function runPaceCommand(params: Parameters<typeof runStatusCommand>[0] & {
  round: string;
  targetMin?: number;
}) {
  const { runDir, runFile } = runStatusCommand(params);
  const round = runFile.rounds.find(r => r.round === params.round);
  if (!round) throw new CliError("Unknown round", 2);
  if (
    params.targetMin !== undefined &&
    (!Number.isInteger(params.targetMin) || params.targetMin < 5 || params.targetMin > 120)
  ) {
    throw new CliError("Expected --target-min to be an integer between 5 and 120 (recommended: 15 or 30)", 2);
  }
  const steps = readStepLog(runDir, params.round);
  // pace is read-only. Include a wake since the last logged step without persisting it.
  if (round.status === "open" && steps.length) {
    const recent = recentSleep(steps, Date.now());
    const last = steps.at(-1)!;
    if (recent.length) last.sleepIntervals = [...(last.sleepIntervals ?? []), ...recent];
  }
  const pace = computeRoundPace(steps, {
    live: round.status === "open",
    targetMin: params.targetMin,
  });
  if (!pace) throw new CliError("Need a step log with valid timestamps", 1);
  const { coreCoverage, reqCoverage } = reviewCore(runDir, params.round);
  return { ...pace, coreCoverage, reqCoverage };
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

export function runLogStepCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  phase: string;
  action: string;
  activity?: boolean;
  endedAt?: string;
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

  if (params.activity && !activityNames.includes(params.action)) {
    throw new CliError("Expected activity: " + activityNames.join(", "), 2);
  }
  const dbEvent = params.activity && params.action.startsWith("db-");
  if (dbEvent) {
    const current = dbRecovery(readStepLog(runDir, params.round));
    if (!params.note?.trim()) throw new CliError("DB recovery requires --note with redacted evidence", 2);
    if (params.action === "db-probe" && !current) throw new CliError("Record db-down before db-probe", 2);
    if (params.action === "db-ready" && (current?.next !== "reconcile" || !params.ok)) {
      throw new CliError("db-ready requires a successful db-probe and ledger reconciliation", 2);
    }
  }
  const isSleep = params.activity && params.action === "sleep";
  if (params.endedAt !== undefined && !isSleep) {
    throw new CliError("--ended-at is only valid with --activity --action sleep", 2);
  }
  if (isSleep && (!params.endedAt || !/(Z|[+-]\d\d:\d\d)$/.test(params.endedAt) ||
      !Number.isFinite(Date.parse(params.endedAt)) || Date.parse(params.endedAt) > Date.now() ||
      params.durationMs <= 0 || !params.note?.trim())) {
    throw new CliError("Sleep needs --ended-at <past ISO timestamp with zone>, positive --duration-ms and --note <source>", 2);
  }
  const noteParts: string[] = [];
  if (params.targetMin !== undefined && params.activity && params.action === "start") {
    noteParts.push(`targetMin=${params.targetMin}`);
  }
  if (params.note) {
    noteParts.push(params.note);
  }
  const mergedNote = noteParts.length > 0 ? noteParts.join("; ") : undefined;

  const logged = appendStepLog(runDir, {
    ts: params.endedAt ? new Date(params.endedAt).toISOString() : new Date().toISOString(),
    ...(params.activity && params.action === "start" && process.platform === "darwin"
      ? { monitorSleep: true } : {}),
    ...(params.activity ? { kind: "cmd" as const } : {}),
    round: params.round,
    phase: phaseRes.data,
    driver: parseDriver(params.driver) ?? roundObj.browserDriver,
    action: params.action,
    ok: dbEvent && params.action === "db-down" ? false : params.ok,
    durationMs: params.durationMs,
    retry: Boolean(params.retry),
    ...(mergedNote ? { note: mergedNote } : {}),
  });
  return { ...logged, dbRecovery: dbEvent ? dbRecovery(readStepLog(runDir, params.round)) : undefined };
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
