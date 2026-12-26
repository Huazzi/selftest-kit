import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { planCleanup, sortTablesChildFirst } from "../core/cleanup-planner.js";
import { loadConfig } from "../core/config.js";
import { findRunDir, loadRunFile, saveRunFile } from "../core/run-store.js";
import type { RunFile, RunRound } from "../core/schemas.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

// A legacy script may contain both a cycle warning and DELETEs. Recheck the
// active configuration too, since it can change independently of the ledger.
export function readCleanupScript(
  runDir: string, runFile: RunFile, round: RunRound, configuredTableOrder: string[],
) {
  const fileName = `cleanup-${round.round}.sql`;
  const path = join(runDir, fileName);
  const sql = existsSync(path) ? readFileSync(path, "utf8") : null;
  const blocked = (reason: string) => ({ fileName, blocked: true, sql: `-- ${reason}\n` });
  if (runFile.unregistered.some(u => u.round === round.round && !u.resolution)) {
    return blocked("BLOCKED: unresolved ledger exceptions. Review with record list and record correct.");
  }
  if (!sql?.trim()) return { fileName, blocked: true, sql: null };
  const { conflict } = sortTablesChildFirst(runFile.records.filter(r => r.round === round.round), configuredTableOrder);
  if (conflict) return blocked(conflict);
  if (/^-- WARNING: Detected circular table dependency/m.test(sql)) {
    return blocked("BLOCKED: legacy script contains a circular table dependency. Review record.parent and database.cleanup_table_order, then rerun selftest cleanup gen.");
  }
  if (round.cleanup.sqlFile !== fileName || /^-- BLOCKED/m.test(sql)) {
    return blocked("BLOCKED: regenerate with selftest cleanup gen.");
  }
  return { fileName, blocked: false, sql };
}

export function cleanupGenCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
}) {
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

  const plan = planCleanup(
    runFile,
    params.round,
    loaded.config.database.cleanup_table_order,
  );
  const sqlFileName = `cleanup-${params.round}.sql`;
  const sqlFilePath = join(runDir, sqlFileName);
  atomicWriteFile(sqlFilePath, plan.sql);

  roundObj.cleanup.sqlFile = plan.blocked ? null : sqlFileName;
  if (roundObj.status === "open") {
    roundObj.status = "closed";
    // Only a current handoff opts in. Regenerating old SQL must not start a timer.
    if (loaded.config.execution?.metrics?.detailed_timing) roundObj.deliveryTiming = true;
  }
  saveRunFile(runDir, runFile);

  return {
    sqlFilePath,
    sqlFileName,
    plan,
  };
}

export function cleanupMarkCleanedCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  now?: Date;
}) {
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

  const script = readCleanupScript(runDir, runFile, roundObj, loaded.config.database.cleanup_table_order);
  if (script.blocked) {
    throw new CliError(`Cleanup blocked. ${script.sql?.trim() ?? "Regenerate cleanup SQL first."}`, 2);
  }
  const executedAt = (params.now ?? new Date()).toISOString();
  roundObj.status = "cleaned";
  roundObj.cleanup.executedAt = executedAt;
  saveRunFile(runDir, runFile);

  return {
    runId: runFile.runId,
    round: params.round,
    status: roundObj.status,
    sqlFile: roundObj.cleanup.sqlFile,
    executedAt,
  };
}
