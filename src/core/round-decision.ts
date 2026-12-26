import { reviewCore } from "./core-coverage.js";
import { resolveRoundDefects, type StoredDefect } from "./defect-store.js";
import type { RoundVerdict, RunRound } from "./schemas.js";

export type Recommendation = RoundVerdict["recommendation"] | "pending" | "review";

export interface RoundDecision {
  recommendation: Recommendation;
  headline: string;
  reason: string;
  failureCount: number;
  conflict?: string;
}

export const DECISION_MARKER = "<!-- selftest:decision -->";

export function renderDecision(decision: RoundDecision): string {
  return [
    DECISION_MARKER,
    `- **提测建议**：**${decision.headline}**`,
    `- **判定依据**：${decision.reason}`,
  ].join("\n");
}

const labels: Record<Recommendation, string> = {
  pass: "建议提测", conditional: "有条件提测", block: "不建议提测",
  pending: "待判定", review: "待人工复核",
};

// Accept a positive decision only as an explicit label, never as a substring of prose.
export function parseRecommendation(raw: string): Recommendation | undefined {
  const text = raw.replace(/\*\*/g, "").trim();
  if (/暂不建议|不建议|不具备放行|不能放行|不可提测|不予提测|暂缓提测|^block$/i.test(text)) return "block";
  if (/^(有风险|带风险|风险提测|谨慎放行|有条件放行|有条件提测|conditional$)/i.test(text)) return "conditional";
  if (/^(可提测|建议提测|可以放行|可放行|pass)(?:[。.!！]|[（(][^()（）]*[）)])?$/i.test(text)) return "pass";
  if (text === labels.pending) return "pending";
  if (text === labels.review || text === "存在缺陷") return "review";
  return undefined;
}

export function reportRecommendation(markdown: string): Recommendation | undefined {
  const body = markdown.replace(/<!-- selftest:status:start -->[\s\S]*?<!-- selftest:status:end -->/g, "")
    .replace(/<!--[\s\S]*?-->/g, "").replace(/\*\*/g, "")
    .split(/^##\s+2\./m)[0]!;
  const field = body.match(/^\s*(?:>\s*)?(?:[-•]\s*)?(?:提测建议|结论)[：:]\s*(.+)$/m);
  if (field) return parseRecommendation(field[1]!) ?? "review";
  return body.split(/\r?\n/).slice(0, 40)
    .filter(line => !/^\s*[#|]/.test(line))
    .map(line => parseRecommendation(line.replace(/^\s*>\s*/, "")))
    .find(value => value === "block" || value === "conditional");
}

interface DecisionInput {
  round: RunRound;
  review: ReturnType<typeof reviewCore>;
  defects: StoredDefect[];
  reportMarkdown: string | null;
}

/** Pure projection. Only an amendment can supersede the original manual verdict. */
export function decideRound({ round, review, defects, reportMarkdown }: DecisionInput): RoundDecision {
  const { matrix, coreCoverage: core, reqCoverage, assertionCoverage, evidencedCount } = review;
  const failed = matrix.rows.filter(row => row.normalizedStatus === "fail" ||
    row.failedReqs?.length || row.checks?.some(check => check.status === "fail" || check.recordedStatus === "fail"));
  const active = defects.filter(d => d.status !== "fixed" && d.status !== "wontfix");
  const high = active.filter(d => d.severity === "P0" || d.severity === "P1");
  const amendment = round.amendments.at(-1);
  const legacy = matrix.source !== "case-results-json" && !amendment && !round.verdict;
  const manual = amendment ? parseRecommendation(amendment.conclusion)
    : round.verdict?.recommendation ?? (legacy && reportMarkdown ? reportRecommendation(reportMarkdown) : undefined);
  const explanation = amendment ? [amendment.note, ...amendment.remainingRisks].join("。")
    : round.verdict ? [round.verdict.headline, ...round.verdict.reasons].join("。") : "";
  const result = (recommendation: Recommendation, reason: string, conflict?: string,
    headline = labels[recommendation]): RoundDecision => ({
    recommendation, headline, failureCount: failed.length, ...(conflict ? { conflict } : {}),
    reason: [conflict, reason, conflict ? amendment && `更正记录「${amendment.conclusion}」的理由为${explanation}` : explanation]
      .filter(Boolean).join("。"),
  });

  const unknown = amendment && !manual ? "更正结论无法识别，请人工复核" : undefined;
  if (failed.length || high.length) {
    const ids = failed.map(row => row.caseId.split(/\s+/)[0]);
    const reqs = reqCoverage?.validVerified?.failedIds ?? [];
    const reason = [
      failed.length && `失败场景 ${ids.join("、")}`,
      reqs.length && `失败需求 ${reqs.join("、")}`,
      high.length && `活动缺陷 ${high.map(d => d.id + " (" + d.severity + ")").join("、")}`,
      failed.length && !defects.length && "失败场景待归并为缺陷",
    ].filter(Boolean).join("，");
    const inconsistent = failed.filter(row => row.normalizedStatus === "pass" ||
      row.checks?.some(check => check.recordedStatus === "fail"));
    const conflicts = [
      unknown,
      inconsistent.length && `${inconsistent.map(r => r.caseId).join("、")} 的失败记录与场景结论或证据冲突，请复核`,
      (manual === "pass" || manual === "conditional") && "人工建议与失败或高优先级缺陷冲突，请复核",
    ].filter(Boolean);
    return result("block", reason, conflicts.join("。") || undefined);
  }
  if (unknown) return result("review", "", unknown);
  if (manual === "block") return result("block", explanation ? "" : "历史报告明确不建议提测");
  if (manual === "pending" || manual === "review") {
    return result(manual, explanation ? "" : "历史报告尚未给出明确建议");
  }
  if (matrix.source !== "case-results-json" &&
      reportMarkdown?.includes(`](case-results-${round.round}.json)`)) {
    return result("review", "", "报告引用的结构化结果缺失，请复核");
  }
  if (!evidencedCount) {
    if (legacy && active.length && !manual) return result("review", "历史报告有缺陷记录，缺少实测矩阵", undefined, "存在缺陷");
    return result("pending", "尚无可核实的实测结果", manual === "pass" || manual === "conditional"
      ? "人工建议缺少实测依据，请复核" : undefined);
  }

  const legacyPass = legacy && manual === "pass" && matrix.counts.pass === matrix.counts.total &&
    evidencedCount === matrix.counts.total;
  const gaps = [
    core?.unfinished.length && `核心场景待补 ${core.unfinished.join("、")}`,
    !legacyPass && (!core || !review.charterValid) && "请核对核心清单",
    active.length && `活动缺陷 ${active.map(d => d.id).join("、")}`,
    (assertionCoverage?.pending || assertionCoverage?.blocked) && "仍有未决断言",
    (assertionCoverage?.missingEvidence.length || evidencedCount < matrix.counts.pass + matrix.counts.partial) && "实测证据不足",
    (reqCoverage?.issues.length || reqCoverage?.warnings.length || reqCoverage?.validVerified?.partialIds.length) && "需求覆盖待复核",
  ].filter(Boolean);
  if (gaps.length) {
    return manual === "pass"
      ? result("review", gaps.join("，"), "人工建议与验证缺口冲突，请复核")
      : result("conditional", gaps.join("，"));
  }
  if (manual === "conditional") return result("conditional", explanation ? "" : "历史报告保留提测条件");
  if (legacyPass) return result("pass", "历史报告明确可提测，矩阵均有通过证据", undefined, "可提测");
  if (legacy) return result("review", "历史报告缺少明确建议或完整通过证据");
  return result("pass", "本轮核心场景均有证据通过");
}

export function readRoundDecision(params: {
  runDir: string;
  round: RunRound;
  reportMarkdown: string | null;
}): RoundDecision {
  const { runDir, round, reportMarkdown } = params;
  const review = reviewCore(runDir, round.round);
  const { defects } = resolveRoundDefects({ runDir, round: round.round, reportMarkdown });
  return decideRound({ round, review, defects, reportMarkdown });
}
