import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { pendingPreview } from "../ui-server/report-parser.js";
import { reviewCore } from "../core/core-coverage.js";
import { loadConfig } from "../core/config.js";
import {
  verifyRunEvidence,
} from "../core/evidence-verifier.js";
import { findRunDir } from "../core/run-store.js";
import { sanitizeScan, type SanitizeReport } from "../core/sanitizer.js";

export function evidenceSanitizeCommand(params: {
  cwd: string;
  targetPath: string;
}): SanitizeReport {
  const abs = resolve(params.cwd, params.targetPath);
  return sanitizeScan(abs);
}

export function evidenceVerifyCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  reportFile?: string;
  requireActions?: boolean;
  groupActions?: boolean;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const report = verifyRunEvidence({
    runDir,
    round: params.round,
    reportFileName: params.reportFile,
  });
  const { matrix, coreCoverage, reqCoverage } = reviewCore(runDir, params.round, report.reportPath);
  if (reqCoverage?.issues.length) {
    report.ok = false;
    report.warnings.push(...reqCoverage.issues);
  }
  if (coreCoverage?.warning) report.warnings.push(coreCoverage.warning);
  if (params.requireActions) {
    if (coreCoverage) {
      for (const [reason, ids] of [
        ["矩阵缺少核心用例", coreCoverage.missing],
        ["核心结果重复或无法识别", coreCoverage.invalid],
        ["核心断言缺少有效的本地证据", coreCoverage.withoutEvidence],
      ] as const) {
        if (ids.length) {
          report.ok = false;
          report.warnings.push(reason + "：" + ids.join("、"));
        }
      }
    }
    const missing = matrix.rows.filter(row =>
      ["partial", "blocked", "untested", "pending", "mixed"].includes(row.normalizedStatus) &&
      !row.followUps?.some(item => Object.values(item).every(v => v && !/^[-—]+$/.test(v))),
    );
    if (!matrix.rows.length || missing.length) {
      report.ok = false;
      report.warnings.push(!matrix.rows.length ? "未找到覆盖矩阵" :
        "缺少完整补测建议：" + missing.map(row => row.caseId.split(/\s+/)[0]).join("、"));
    }
  }
  const preview = existsSync(report.reportPath) ? pendingPreview(readFileSync(report.reportPath, "utf8")) : undefined;
  if (preview) report.warnings.push("待补验证可从 " + preview.before + " 行合并到 " + preview.after + " 行，使用 --group-actions 预览。");
  return { ...report, coreCoverage, reqCoverage, groupedActions: params.groupActions ? preview : undefined };
}
