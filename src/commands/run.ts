import { join } from "node:path";
import {
  type LoadedConfig,
  loadConfig,
  resolveTargetRepos,
} from "../core/config.js";
import { getCurrentBranch, getHeadCommit } from "../core/git.js";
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
  appendStepLog,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import { CliError } from "../utils/output.js";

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
  });
}

export function runNextRoundCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  driver?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const gitMeta = collectGitMetadata(loaded);
  const browserDriver = parseDriver(params.driver);

  return nextRound({
    runsDir,
    runId: params.runId,
    commit: gitMeta.commit,
    repoCommits: gitMeta.repoCommits,
    browserDriver,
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

  return appendStepLog(runDir, {
    ts: new Date().toISOString(),
    round: params.round,
    phase: phaseRes.data,
    driver: parseDriver(params.driver) ?? roundObj.browserDriver,
    action: params.action,
    ok: params.ok,
    durationMs: params.durationMs,
    retry: Boolean(params.retry),
    ...(params.note ? { note: params.note } : {}),
  });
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
