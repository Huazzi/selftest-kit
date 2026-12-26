import { join } from "node:path";
import { confirmCharter } from "../core/charter-review.js";
import { loadConfig } from "../core/config.js";
import { confirmReport, readDelivery } from "../core/delivery.js";
import { findRunDir } from "../core/run-store.js";
import { containsSecret } from "../core/sanitizer.js";
import { CliError } from "../utils/output.js";

export function reviewRoundCommand(params: {
  cwd: string; configPath?: string; workspaceRoot?: string; runId: string; round: string;
  gate?: string; revision?: string; by?: string; note?: string;
}) {
  const { config, workspaceRoot } = loadConfig(params.cwd, {
    configPath: params.configPath, workspaceRoot: params.workspaceRoot,
  });
  const runDir = findRunDir(join(workspaceRoot, "runs"), params.runId);
  const { round, gate, revision, by, note } = params;
  if ([gate, revision, by, note].every(v => v === undefined)) return readDelivery(runDir, round, config);
  if ((gate !== "charter" && gate !== "report") || !revision || !by?.trim() || !note?.trim()) {
    throw new CliError("记录审核需指定 --gate charter|report、--revision、--by 和 --note", 2);
  }
  if (containsSecret(by) || containsSecret(note)) throw new CliError("请移除审核信息中的敏感内容", 2);
  const input = { revision, by: by.trim(), note: note.trim() };
  if (gate === "report") return confirmReport(runDir, round, config, input);
  confirmCharter(runDir, round, config, input);
  return readDelivery(runDir, round, config);
}
