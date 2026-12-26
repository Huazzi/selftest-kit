import { readCleanupScript } from "./cleanup.js";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parseStructuredReport } from "../ui-server/report-parser.js";
import { deliveryMarker } from "../core/round-revision.js";
import { reviewCore } from "../core/core-coverage.js";
import { describeEvidenceAction, invalidEvidenceReference } from "../core/assertion-evidence.js";
import { blockedRetestNote, coreRiskTable, decideRound } from "../core/round-decision.js";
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
  const reportText = review.reportMarkdown ?? "";

  const reportIssues: string[] = [];
  if (report.placeholders.length > 0) {
    reportIssues.push(
      `报告/明细仍含 ${report.placeholders.length} 处未填写模板占位符`,
    );
  }
  const run = loadRunFile(runDir);
  const round = run.rounds.find(r => r.round === params.round);
  const cleanupWarning = round && readCleanupScript(runDir, run, round, loaded.config.database.cleanup_table_order).warning;
  const decision = round && decideRound({ round, review });
  let missingDefectCards = false;
  if (params.requireActions && round && decision) {
    const issues = reportDecisionIssues(reportText, round, decision);
    if ((matrix.source === "case-results-json" || reportText.includes("<!-- selftest:delivery:")) &&
        !reportText.includes(deliveryMarker)) {
      issues.push("请用当前版本重新渲染主报告，再严格核证和审阅");
    }
    if (!review.testedCoreCount) {
      issues.push("尚无可核实的核心实测，当前仅能保留草稿");
    }
    if (review.defectConflict && !issues.includes(review.defectConflict)) issues.push(review.defectConflict);
    const parsed = parseStructuredReport({ reportMarkdown: reportText, detailsMarkdown: null, roundName: params.round });
    const cards = new Map(parsed.defects.filter(d => d.id !== "ISSUE").map(d => [d.id, d.rawMarkdown]));
    // A card can cover multiple failures. Never count an unrelated card or an environment heading.
    const documented = review.defects.filter(d => cards.has(d.id) && decision.activeDefects.some(a => a.id === d.id));
    const missing = decision.failedCaseIds.filter(id =>
      !documented.some(d => !d.cases.length || d.cases.includes(id)));
    if (missing.length) {
      missingDefectCards = true;
      issues.push(`主报告「## 2. 待处理问题」缺少对应失败场景的缺陷短卡片：${missing.join("、")}`);
    }
    if (review.defectSource === "defects-json") {
      for (const defect of decision.activeDefects) {
        const card = cards.get(defect.id);
        const note = blockedRetestNote(defect);
        if (!card) {
          missingDefectCards = true;
          issues.push(`主报告缺少活动缺陷 ${defect.id}`);
        } else if (note ? !card.includes(note) : card.includes("修复后复测受阻分支 ")) {
          issues.push(`请在 ${defect.id} 卡片更新受阻分支的复测条件`);
        }
      }
    }
    if (matrix.source === "case-results-json") {
      const recordedWarning = reportText.match(/^> \*\*清理提示\*\*\s*(.+)$/m)?.[1]?.trim();
      if (recordedWarning !== cleanupWarning) issues.push("主报告清理提示与当前账本或脚本不符，请刷新并核对");
      const expected = decision.coreRisks.length ? coreRiskTable(decision).table : null;
      if (!isDeepStrictEqual(parsed.pendingTable, expected)) {
        issues.push("主报告与当前核心风险或解除条件不一致，请刷新报告");
      }
    }
    if (delivery.charter.status === "stale" || delivery.invalidLog) issues.push(delivery.reason);
    reportIssues.push(...issues);
    report.warnings.push(...issues);
  }

  const assertionIssues: string[] = [];
  if (reqCoverage) report.warnings.push(...reqCoverage.warnings);
  if (reqCoverage?.issues.length) {
    assertionIssues.push(...reqCoverage.issues);
  }
  if (assertionCoverage) {
    for (const action of [...assertionCoverage.supplements, ...assertionCoverage.reviews]) {
      if (action.recordedStatus === "pass" || action.recordedStatus === "fail") {
        assertionIssues.push("已判定断言缺少有效本地证据 " + describeEvidenceAction(action));
      }
    }
  }
  if (coreCoverage?.warning) report.warnings.push(coreCoverage.warning);
  if (params.requireActions) {
    const root = realpathSync(runDir);
    assertionIssues.push(...review.invalidReferences);
    for (const obs of assertionCoverage?.observations ?? []) {
      if (obs.invalidReference && obs.recordedStatus !== "pass" && obs.recordedStatus !== "fail") {
        assertionIssues.push([obs.caseId, obs.assertionId, obs.reason].filter(Boolean).join(" · "));
      }
    }
    for (const row of matrix.rows) {
      if (!row.evidenceLinks.length && ["pass", "fail"].includes(row.normalizedStatus)) {
        assertionIssues.push(`${row.caseId} 已判定但未关联本轮证据`);
      }
    }
    for (const defect of review.defects) {
      for (const link of defect.evidence) {
        const error = invalidEvidenceReference(root, params.round, link.path);
        if (error) assertionIssues.push(`${defect.id} 证据引用无效：${error}`);
      }
    }
    if (coreCoverage) {
      for (const [reason, ids] of [
        ["矩阵缺少核心用例", coreCoverage.missing],
        ["核心结果重复或无法识别", coreCoverage.invalid],
        ["核心断言缺少有效的本地证据", coreCoverage.withoutEvidence],
      ] as const) {
        if (ids.length) {
          const msg = reason + "：" + ids.join("、");
          assertionIssues.push(msg);
        }
      }
    }
    if (!matrix.rows.length) assertionIssues.push("未找到覆盖矩阵");
    for (const risk of decision?.coreRisks ?? []) {
      if ([risk.reason, risk.next].every(text => text?.trim() && !/^[-—]+$/.test(text.trim()))) continue;
      const ids = risk.branches.map(b => [b.caseId, b.assertionId].filter(Boolean).join(" ")).join("、");
      const msg = `核心验证受阻，请说明原因和解除条件（--reason 与 --next） ${ids}`;
      assertionIssues.push(msg);
    }
  }

  for (const issue of assertionIssues) if (!report.warnings.includes(issue)) report.warnings.push(issue);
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

  const strict = params.requireActions && params.reportFile === undefined && !params.groupActions;
  if (strict && !delivery.invalidLog) {
    const limits: string[] = [];
    if (delivery.charter.status !== "current") limits.push("缺少有效的清单确认");
    if (!review.charterValid || !coreCoverage?.total || review.coreGaps.length) limits.push("核心验证不完整");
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
  return { ...report, gates, decision, delivery, cleanupWarning, coreCoverage, reqCoverage, assertionCoverage, groupedActions: params.groupActions && decision?.coreRisks.length ? coreRiskTable(decision) : undefined };
}
