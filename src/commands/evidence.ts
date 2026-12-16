import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveCoverageMatrix } from "../ui-server/report-parser.js";
import { loadConfig } from "../core/config.js";
import {
  type EvidenceVerifyReport,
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
}): EvidenceVerifyReport {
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
  if (params.requireActions) {
    const details = join(runDir, `details-${params.round}.md`);
    const matrix = resolveCoverageMatrix({
      runDir, roundName: params.round,
      detailsMarkdown: existsSync(details) ? readFileSync(details, "utf8") : null,
      reportMarkdown: readFileSync(report.reportPath, "utf8"),
    });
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
  return report;
}
