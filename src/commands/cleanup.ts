import { existsSync } from "node:fs";
import { join } from "node:path";
import { planCleanup } from "../core/cleanup-planner.js";
import { loadConfig } from "../core/config.js";
import { findRunDir, loadRunFile, saveRunFile } from "../core/run-store.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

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

  const expected = `cleanup-${params.round}.sql`;
  if (runFile.unregistered.some(u => u.round === params.round && !u.resolution) ||
      roundObj.cleanup.sqlFile !== expected || !existsSync(join(runDir, expected))) {
    throw new CliError("Cleanup blocked. Resolve exceptions and regenerate cleanup SQL first.", 2);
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
