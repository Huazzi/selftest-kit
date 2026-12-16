import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { loadConfig } from "../core/config.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import {
  type BrowserDriver,
  BrowserDriverSchema,
  type StepLogEntry,
  type StepPhase,
  StepPhaseSchema,
} from "../core/schemas.js";
import {
  appendStepLog,
  buildPaceHint,
  computeRoundPace,
  type PaceHint,
  readStepLog,
} from "../core/step-log.js";
import { CliError } from "../utils/output.js";

function sanitizeActionText(parts: string[]): string {
  const joined = parts
    .map((p) => (/\s/.test(p) ? `"${p}"` : p))
    .join(" ");
  // Basic redaction for common inline secret flags/tokens before logging
  return joined
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer ***REDACTED***")
    .replace(
      /(password|passwd|token|secret|cookie)\s*[:=]\s*[^\s"']+/gi,
      "$1=***REDACTED***",
    )
    .slice(0, 300);
}

export interface ExecCommandResult {
  exitCode: number;
  logFile: string;
  entry: StepLogEntry;
  pace?: PaceHint;
}

export function runExecCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  phase?: string;
  driver?: string;
  retry?: boolean;
  note?: string;
  commandArgs: string[];
}): ExecCommandResult {
  if (params.commandArgs.length === 0) {
    throw new CliError(
      "No command specified after '--'. Example: selftest exec --run <id> --round R1 -- agent-browser snapshot -i",
      2,
    );
  }

  const phaseRes = StepPhaseSchema.safeParse(params.phase ?? "exec");
  if (!phaseRes.success) {
    throw new CliError(
      `Invalid --phase "${params.phase}". Expected: prep | exec | evidence | recover`,
      2,
    );
  }
  const phase: StepPhase = phaseRes.data;

  let driver: BrowserDriver | undefined;
  if (params.driver) {
    const dRes = BrowserDriverSchema.safeParse(params.driver);
    if (!dRes.success) {
      throw new CliError(
        `Invalid --driver "${params.driver}". Expected: agent-browser | playwright-mcp | ego-browser`,
        2,
      );
    }
    driver = dRes.data;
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

  const [cmd, ...args] = params.commandArgs;
  const startedMs = Date.now();
  const child = spawnSync(cmd!, args, {
    cwd: params.cwd,
    stdio: "inherit",
    shell: false,
  });
  const durationMs = Math.max(0, Date.now() - startedMs);

  const exitCode =
    child.error !== undefined ? 1 : (child.status ?? (child.signal ? 1 : 0));
  const ok = exitCode === 0;

  const note = child.error
    ? `${params.note ? `${params.note}; ` : ""}spawn error: ${child.error.message}`
    : params.note;

  const logged = appendStepLog(runDir, {
    ts: new Date().toISOString(),
    round: params.round,
    phase,
    driver: driver ?? roundObj.browserDriver,
    action: sanitizeActionText(params.commandArgs),
    ok,
    exitCode,
    durationMs,
    retry: Boolean(params.retry),
    ...(note ? { note } : {}),
  });

  let pace: PaceHint | undefined;
  try {
    const entries = readStepLog(runDir, params.round);
    const computed = computeRoundPace(entries, {
      live: roundObj.status === "open",
    });
    if (computed) pace = buildPaceHint(computed, runDir, params.round);
  } catch {
    // Non-fatal: never block exec return on pace summary
  }

  return {
    exitCode,
    logFile: logged.filePath,
    entry: logged.entry,
    ...(pace ? { pace } : {}),
  };
}
