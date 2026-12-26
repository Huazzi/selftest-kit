import { join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { pendingPreview } from "../ui-server/report-parser.js";
import { reviewCore } from "../core/core-coverage.js";
import { describeEvidenceAction } from "../core/assertion-evidence.js";
import { resolveRoundDefects } from "../core/defect-store.js";
import { decideRound } from "../core/round-decision.js";
import { reportDecisionIssues } from "../core/report-status.js";
import { loadConfig } from "../core/config.js";
import { readDelivery, recordVerification } from "../core/delivery.js";
import {
  verifyRunEvidence,
} from "../core/evidence-verifier.js";
import { appendStepLog, readStepLog } from "../core/step-log.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import { sanitizeScan, type SanitizeReport } from "../core/sanitizer.js";

export function evidenceSanitizeCommand(params: {
  cwd: string;
  targetPath: string;
}): SanitizeReport {
  const abs = resolve(params.cwd, params.targetPath);
  return sanitizeScan(abs);
}

function hasDefectCardsInReport(reportMarkdown: string): boolean {
  const lines = reportMarkdown.split(/\r?\n/);
  const startIdx = lines.findIndex((l) => /^##\s*2\.\s*待处理问题/.test(l.trim()));
  if (startIdx < 0) return false;
  let endIdx = lines.length;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i]!.trim())) {
      endIdx = i;
      break;
    }
  }
  const sectionLines = lines
    .slice(startIdx + 1, endIdx)
    .filter((l) => !/<存在失败场景|<请用|<待补充/.test(l));
  return sectionLines.some((l) =>
    /^(?:###\s+|-\s+\*?\*?\[BUG-\d+\]|\*?\*?\[BUG-\d+\])/.test(l.trim()),
  );
}

export interface EvidenceVerifyGates {
  files: {
    ok: boolean;
    validLinks: number;
    missing: number;
    empty: number;
    escaped: number;
  };
  report: {
    ok: boolean;
    placeholders: number;
    missingDefectCards: boolean;
    issues: string[];
  };
  assertions: {
    ok: boolean;
    issues: string[];
  };
  sanitize: {
    ok: boolean;
    scannedFiles: number;
    skippedBinaryFiles: number;
    findings: number;
  };
  coverage: {
    coreTotal: number;
    coreClosed: number;
    reqVerifiedPercent: number | null;
    warning?: string;
  };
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
  const started = Date.now();
  let delivery = readDelivery(runDir, params.round, loaded.config);
  const report = verifyRunEvidence({
    runDir,
    round: params.round,
    reportFileName: params.reportFile,
  });
  const review = reviewCore(runDir, params.round, report.reportPath);
  const { matrix, coreCoverage, reqCoverage, assertionCoverage } = review;
  const reportText = existsSync(report.reportPath)
    ? readFileSync(report.reportPath, "utf8")
    : "";

  const reportIssues: string[] = [];
  if (report.placeholders.length > 0) {
    reportIssues.push(
      `报告/明细仍含 ${report.placeholders.length} 处未填写模板占位符`,
    );
  }
  const round = loadRunFile(runDir).rounds.find(r => r.round === params.round);
  const decision = round && decideRound({
    round, review, reportMarkdown: reportText,
    defects: resolveRoundDefects({ runDir, round: params.round, reportMarkdown: reportText }).defects,
  });
  if (params.requireActions && round && decision) {
    const issues = reportDecisionIssues(reportText, round, decision);
    if (delivery.charter.status === "stale" || delivery.invalidLog) issues.push(delivery.reason);
    reportIssues.push(...issues);
    report.warnings.push(...issues);
  }
  const hasFailedCases = decision ? decision.failureCount > 0 : matrix.counts.fail > 0;
  const missingDefectCards =
    Boolean(params.requireActions) &&
    hasFailedCases &&
    !hasDefectCardsInReport(reportText);
  if (missingDefectCards) {
    reportIssues.push(
      "存在失败场景但主报告「## 2. 待处理问题」未写出缺陷短卡片（至少包含 ### 或 [BUG-xx]）",
    );
    report.warnings.push(reportIssues[reportIssues.length - 1]!);
  }

  const assertionIssues: string[] = [];
  if (reqCoverage) report.warnings.push(...reqCoverage.warnings);
  if (reqCoverage?.issues.length) {
    assertionIssues.push(...reqCoverage.issues);
    report.warnings.push(...reqCoverage.issues);
  }
  if (assertionCoverage) {
    for (const action of [...assertionCoverage.supplements, ...assertionCoverage.reviews]) {
      const msg = describeEvidenceAction(action);
      if (action.recordedStatus === "pass" || action.recordedStatus === "fail") {
        assertionIssues.push("已判定断言缺少有效本地证据 " + msg);
      }
      report.warnings.push(msg);
    }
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
          const msg = reason + "：" + ids.join("、");
          assertionIssues.push(msg);
          report.warnings.push(msg);
        }
      }
    }
    const missing = matrix.rows.filter(row =>
      ["partial", "blocked", "untested", "pending", "mixed"].includes(row.normalizedStatus) &&
      !row.followUps?.some(item => Object.values(item).every(v => v && !/^[-—]+$/.test(v))),
    );
    if (!matrix.rows.length || missing.length) {
      const msg = !matrix.rows.length
        ? "未找到覆盖矩阵"
        : "缺少完整补测建议：" + missing.map(row => row.caseId.split(/\s+/)[0]).join("、");
      assertionIssues.push(msg);
      report.warnings.push(msg);
    }
  }

  const filesOk =
    report.missingLinks.length === 0 &&
    report.emptyFiles.length === 0 &&
    report.escapedPaths.length === 0;
  const reportOk = reportIssues.length === 0;
  const assertionsOk = assertionIssues.length === 0;
  const sanitizeOk = report.sanitize.clean;

  // Overall ok is gated by the first 4 independent gates (coverage is informational)
  report.ok = filesOk && reportOk && assertionsOk && sanitizeOk;

  const gates: EvidenceVerifyGates = {
    files: {
      ok: filesOk,
      validLinks: report.validLinks.length,
      missing: report.missingLinks.length,
      empty: report.emptyFiles.length,
      escaped: report.escapedPaths.length,
    },
    report: {
      ok: reportOk,
      placeholders: report.placeholders.length,
      missingDefectCards,
      issues: reportIssues,
    },
    assertions: {
      ok: assertionsOk,
      issues: assertionIssues,
    },
    sanitize: {
      ok: sanitizeOk,
      scannedFiles: report.sanitize.scannedFiles,
      skippedBinaryFiles: report.sanitize.skippedBinaryFiles,
      findings: report.sanitize.findings.length,
    },
    coverage: {
      coreTotal: coreCoverage?.total ?? 0,
      coreClosed: coreCoverage ? coreCoverage.passed + coreCoverage.failed : 0,
      reqVerifiedPercent:
        reqCoverage?.verified?.percent ?? reqCoverage?.validVerified?.percent ?? null,
      ...(coreCoverage?.warning ? { warning: coreCoverage.warning } : {}),
    },
  };

  const preview = reportText ? pendingPreview(reportText) : undefined;
  if (preview) report.warnings.push("待补验证可从 " + preview.before + " 行合并到 " + preview.after + " 行，使用 --group-actions 预览。");
  const strict = params.requireActions && params.reportFile === undefined && !params.groupActions;
  if (strict && !delivery.invalidLog) {
    const limits: string[] = [];
    if (delivery.charter.status !== "current") limits.push("缺少有效的清单确认");
    if (!review.charterValid || !coreCoverage?.total || coreCoverage.unfinished.length) limits.push("核心验证不完整");
    if (!reqCoverage?.verified || reqCoverage.verified.ids.length < reqCoverage.total) limits.push("需求验证不完整");
    if (reqCoverage?.warnings.length) limits.push("需求归属待复核");
    if (review.evidencedCount < matrix.counts.pass + matrix.counts.fail + matrix.counts.partial) limits.push("实测证据不完整");
    if (matrix.rows.some(r => !["pass", "fail"].includes(r.normalizedStatus)) ||
        (assertionCoverage && assertionCoverage.completed < assertionCoverage.total)) limits.push("仍有未闭环场景或断言");
    if (decision?.recommendation === "pending" || decision?.recommendation === "review") limits.push("提测建议待复核");
    delivery = recordVerification(runDir, params.round, loaded.config, delivery.revision, { ok: report.ok, limits });
  }
  if (loaded.config.execution?.metrics?.detailed_timing && strict) {
    try {
      if (round?.status === "open" || (round?.status === "closed" && round.deliveryTiming)) {
        // A successful strict verification seals this segment. Only a new
        // start/resume permits another endpoint, even when later reviews fail.
        const last = readStepLog(runDir, params.round).reverse().find(e =>
          e.kind === "cmd" && (e.action === "start" || e.action === "resume" ||
            (e.action === "verify" && e.ok)));
        if (last?.action !== "verify") {
          const now = Date.now();
          appendStepLog(runDir, {
            ts: new Date(now).toISOString(), round: params.round, phase: "evidence", kind: "cmd",
            category: "report", action: "verify", ok: report.ok, durationMs: Math.max(0, now - started), retry: false,
          });
        }
      }
    } catch {
      report.warnings.push("未能记录本次核证耗时，请检查轮次与日志写入权限。");
    }
  }
  return { ...report, gates, decision, delivery, coreCoverage, reqCoverage, assertionCoverage, groupedActions: params.groupActions ? preview : undefined };
}
