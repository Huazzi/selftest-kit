import { reviewCore, type CoreGap } from "./core-coverage.js";
import { isActiveDefect, type StoredDefect } from "./defect-store.js";
import type { RoundVerdict, RunRound } from "./schemas.js";

export type Recommendation = RoundVerdict["recommendation"] | "pending" | "review";

interface CoreRisk {
  reason?: string;
  next?: string;
  branches: CoreGap[];
}

interface ActiveDefect extends Pick<StoredDefect, "id" | "title" | "severity"> {
  blockedBranches: CoreGap[];
}

export interface RoundDecision {
  recommendation: Recommendation;
  headline: string;
  businessReason: string;
  verifiedScope?: string;
  reason: string;
  failureCount: number;
  failedCaseIds: string[];
  uncardedFailures: { caseId: string; observation: string }[];
  reviewNote?: string;
  conflict?: string;
  coreRisks: CoreRisk[];
  activeDefects: ActiveDefect[];
}

export function blockedRetestNote(defect: ActiveDefect): string | undefined {
  if (!defect.blockedBranches.length) return;
  const behaviors = [...new Set(defect.blockedBranches.map(b => b.behavior))].join("、");
  return "修复后复测受阻分支 " + behaviors;
}

export function coreRiskTable(decision: RoundDecision) {
  const headers = ["关联用例", "未验证行为", "原因", "下一步"];
  const rows = decision.coreRisks.map(({ branches, reason, next }) => [
    [...new Set(branches.map(b => b.caseId))].join("、"),
    [...new Set(branches.map(b => b.behavior))].join("、"),
    reason || "—", next || "—",
  ].map(cell => cell.replace(/\r?\n/g, " ").trim()));
  const markdownTable = [headers, headers.map(() => "---"), ...rows].map(cells =>
    "| " + cells.map(s => s.replace(/\|/g, "\\|")).join(" | ") + " |").join("\n");
  return { before: decision.coreRisks.reduce((n, item) => n + item.branches.length, 0),
    after: rows.length, table: { headers, rows }, markdownTable };
}

export const DECISION_MARKER = "<!-- selftest:decision -->";

export function roundHeadline(decision: RoundDecision): string {
  const missing = decision.uncardedFailures.map(f => f.caseId);
  return [decision.headline, decision.businessReason, missing.join("、"), decision.conflict, decision.reviewNote].filter(Boolean).join(" · ");
}

export function renderDecision(decision: RoundDecision): string {
  return [
    DECISION_MARKER,
    `- **提测建议**：**${decision.headline}**`,
    `- **判定依据**：${decision.businessReason}`,
    ...(decision.conflict ? [`- **需复核**　${decision.conflict}`] : []),
    ...(decision.reviewNote ? [`- **评审说明**　${decision.reviewNote}`] : []),
    ...(decision.verifiedScope ? [`- 已验证${decision.verifiedScope}，未发现异常。`] : []),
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
}

// Group only for presentation. Recommendation and resume always use the original gaps.
function summarizeRisks(gaps: CoreGap[], active: StoredDefect[]) {
  const cards = new Map<string, ActiveDefect>();
  for (const { id, title, severity } of active) {
    cards.set(id, { id, title, severity, blockedBranches: [] });
  }
  const coreRisks: CoreRisk[] = [];
  const shared = new Map<string, CoreRisk>();
  const normalize = (v?: string) => v?.trim().replace(/。+$/, "").trim();
  for (const gap of gaps) {
    const card = gap.blockedBy && cards.get(gap.blockedBy);
    if (card) {
      card.blockedBranches.push(gap);
      continue;
    }
    const reason = gap.blockedBy ? `原受 ${gap.blockedBy} 阻塞，尚未复测` : gap.reason;
    const next = gap.blockedBy ? `复测${gap.behavior}` : gap.next;
    const cause = normalize(reason), condition = normalize(next);
    const key = cause && condition ? JSON.stringify([cause, condition]) : undefined;
    const group = key && shared.get(key);
    if (group) group.branches.push(gap);
    else {
      const risk = { reason, next, branches: [gap] };
      coreRisks.push(risk);
      if (key) shared.set(key, risk);
    }
  }
  return { coreRisks, activeDefects: [...cards.values()] };
}

/** Pure projection. Only an amendment can supersede the original manual verdict. */
export function decideRound({ round, review }: DecisionInput): RoundDecision {
  const { matrix, coreCoverage: core, reqCoverage, evidencedCount, defects, reportMarkdown, defectConflict } = review;
  const failed = matrix.rows.filter(row => row.normalizedStatus === "fail" || row.unverifiedFailure ||
    row.failedReqs?.length || row.checks?.some(check => check.status === "fail"));
  const failedCaseIds = failed.map(row => row.caseId.split(/\s+/)[0]!);
  const active = defects.filter(isActiveDefect);
  const uncardedFailures = failed.flatMap((row, index) => {
    const caseId = failedCaseIds[index]!;
    if (active.some(d => d.id !== "ISSUE" && (!d.cases.length || d.cases.includes(caseId)))) return [];
    const check = row.checks?.find(c => c.status === "fail" || c.recordedStatus === "fail");
    const observation = (check?.text || row.summary || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return [{ caseId, observation }];
  });
  const summary = summarizeRisks(review.coreGaps, active);
  const high = active.filter(d => d.severity === "P0" || d.severity === "P1");
  const amendment = round.amendments.at(-1);
  const legacy = matrix.source !== "case-results-json" && !amendment && !round.verdict;
  const manual = amendment ? parseRecommendation(amendment.conclusion)
    : round.verdict?.recommendation ?? (legacy && reportMarkdown ? reportRecommendation(reportMarkdown) : undefined);
  const explanation = amendment ? [amendment.note, ...amendment.remainingRisks].join("。")
    : round.verdict ? [round.verdict.headline, ...round.verdict.reasons].join("。") : "";
  // Never derive the shareable explanation from verdict text, amendments or diagnostic output.
  function businessReason(recommendation: Recommendation) {
    if (recommendation === "pending") return "尚无足够的核心实测结果";
    if (recommendation === "review") return "测试结论需要复核";
    if (recommendation === "pass") return "本轮核心场景已验证，未发现阻断性问题";
    if (recommendation === "conditional") {
      const risks = summary.coreRisks.length;
      const folded = summary.activeDefects.filter(d => d.blockedBranches.length);
      return [
        risks && `${risks} 项核心验证受阻`,
        folded.length && `有必要分支需随 ${folded.map(d => d.id).join("、")} 复测`,
      ].filter(Boolean).join("，") || "提测前需确认本轮约定的附加条件";
    }
    const lead = high.find(d => d.severity === "P0") ?? high[0] ??
      active.find(d => failed.length && (!d.cases.length || d.cases.some(id => failedCaseIds.includes(id))));
    if (lead) {
      const impact = review.defectSource === "defects-json" ? (lead.impact || lead.title).trim() : "";
      const label = `${lead.severity} 缺陷${lead.id ? " " + lead.id : ""}`;
      return impact && impact.length <= 60 && !/[\r\n]/.test(impact)
        ? `${label}，${impact.replace(/。$/, "")}` : `${label} 影响本轮验收`;
    }
    return failed.length ? `${failed.length} 项场景实测失败，待归并为缺陷` : "本轮评审决定暂缓提测";
  }
  const result = (recommendation: Recommendation, reason: string, conflict?: string,
    headline = labels[recommendation]): RoundDecision => ({
    recommendation, headline, businessReason: businessReason(recommendation), verifiedScope: review.verifiedScope,
    // Only internal surfaces display the actual condition from a stricter manual decision.
    reviewNote: !conflict && recommendation === manual && (manual === "conditional" ||
      (manual === "block" && !failed.length && !high.length)) ? amendment?.note ?? round.verdict?.headline : undefined,
    failureCount: failed.length, failedCaseIds, uncardedFailures, ...summary, ...(conflict ? { conflict } : {}),
    reason: [conflict, reason, conflict ? amendment && `更正记录「${amendment.conclusion}」的理由为${explanation}` : explanation]
      .filter(Boolean).join("。"),
  });

  const unknown = amendment && !manual ? "更正结论无法识别，请人工复核" : undefined;
  if (failed.length || high.length) {
    const reqs = reqCoverage?.validVerified?.failedIds ?? [];
    const reason = [
      failed.length && `失败场景 ${failedCaseIds.join("、")}`,
      reqs.length && `失败需求 ${reqs.join("、")}`,
      high.length && `活动缺陷 ${high.map(d => d.id + " (" + d.severity + ")").join("、")}`,
      failed.length && !defects.length && "失败场景待归并为缺陷",
    ].filter(Boolean).join("，");
    const inconsistent = failed.filter(row => row.normalizedStatus === "pass" || row.unverifiedFailure);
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
      (reportMarkdown?.includes(DECISION_MARKER) || reportMarkdown?.includes(`](case-results-${round.round}.json)`))) {
    return result("review", "", "报告引用的结构化结果缺失，请复核");
  }
  if (!matrix.rows.length && !defectConflict) {
    return result("pending", "尚无可核实的核心实测", manual ? "人工建议缺少实测依据，请复核" : undefined);
  }
  if (defectConflict) return result("review", "", defectConflict);
  const conflicts = core ? [...core.invalid, ...core.conflicts] : [];
  if ((review.charterPresent && !review.charterValid) || conflicts.length) {
    return result("review", conflicts.join("、"), "核心清单或实测记录存在冲突，请复核");
  }
  if (!core || !review.testedCoreCount) {
    return result("pending", core ? "尚无可核实的核心实测" : "尚无有效核心清单",
      manual === "pass" || manual === "conditional" ? "人工建议缺少核心实测依据，请复核" : undefined);
  }

  const legacyPass = legacy && manual === "pass" && matrix.counts.pass === matrix.counts.total &&
    evidencedCount === matrix.counts.total;
  const gaps = [
    ...summary.coreRisks.map(({ branches, reason, next }) => {
      const behavior = [...new Set(branches.map(b => b.behavior))].join("、");
      return [`${behavior} 尚未验证`, reason, next].filter(Boolean).join("，");
    }),
    ...summary.activeDefects.filter(d => d.blockedBranches.length)
      .map(d => `${d.blockedBranches.map(b => b.behavior).join("、")} 受 ${d.id} 影响，需复测`),
  ];
  if (review.coreGaps.length) {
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
  return decideRound({ round, review: { ...review, reportMarkdown } });
}
