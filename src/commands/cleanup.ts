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
  const blocked = (reason: string, warning: string) =>
    ({ fileName, blocked: true, sql: `-- ${reason}\n`, warning: warning + "。禁止执行清理。" });
  const unresolved = runFile.unregistered.filter(u => u.round === round.round && !u.resolution);
  if (unresolved.length) {
    const writes = unresolved.filter(u => u.write).length;
    return blocked("BLOCKED: unresolved ledger exceptions. Review with record list and record correct.",
      `有 ${unresolved.length} 项未核销例外${writes ? `，含 ${writes} 项未决写入` : ""}。先只读对账，确认归属并核销后重新生成脚本`);
  }
  // A dependency conflict exists even before a script is generated.
  const { conflict } = sortTablesChildFirst(runFile.records.filter(r => r.round === round.round), configuredTableOrder);
  if (conflict) return blocked(conflict, "清理依赖冲突，请核对父子表关系和 database.cleanup_table_order");
  if (!sql?.trim()) return { fileName, blocked: true, sql: null, warning: undefined };
  if (/^-- WARNING: Detected circular table dependency/m.test(sql)) {
    return blocked("BLOCKED: legacy script contains a circular table dependency. Review record.parent and database.cleanup_table_order, then rerun selftest cleanup gen.",
      "原清理脚本存在循环依赖，请核对父子表关系后重新生成");
  }
  if (round.cleanup.sqlFile !== fileName || /^-- BLOCKED/m.test(sql)) {
    return blocked("BLOCKED: regenerate with selftest cleanup gen.", "原脚本已失效，请核对账本后重新生成");
  }
  return { fileName, blocked: false, sql, warning: undefined };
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
