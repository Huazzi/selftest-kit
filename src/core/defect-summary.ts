import type { reviewCore } from "./core-coverage.js";
import { DEFECT_SEVERITIES, isActiveDefect, type StoredDefect } from "./defect-store.js";
import { missingFailureCards } from "./failure-links.js";

type Review = ReturnType<typeof reviewCore>;
const impactOrder = { outcome: 0, interaction: 1, presentation: 3, advice: 4 };
const rank = (d: StoredDefect) => d.impactKind ? impactOrder[d.impactKind] : 2;
const highPriority = (d: StoredDefect) => d.severity === "P0" || d.severity === "P1";

// Never infer successful retesting just from a card being closed.
function retested(review: Review, d: StoredDefect) {
  if (d.status !== "fixed" || !d.cases.length) return false;
  const passed = new Set<string>();
  for (const caseId of d.cases) {
    const row = review.evidencedRows.find(r => r.caseId.split(/\s+/)[0] === caseId);
    if (!row || row.unverifiedFailure || row.failedReqs?.length || review.reqCoverage?.conflictingCases.includes(caseId)) return false;
    if (!d.reqs.length) {
      if (row.normalizedStatus !== "pass" || row.checks?.some(c => c.status !== "pass")) return false;
      continue;
    }
    const related = d.reqs.filter(req => row.verifiedReqs?.includes(req));
    if (!related.length || row.checks?.some(c => c.status !== "pass" && c.reqs?.some(r => related.includes(r)))) return false;
    related.forEach(req => passed.add(req));
  }
  return d.reqs.every(req => passed.has(req));
}

export function summarizeDefects(review: Review) {
  const { failures, defects } = review;
  const uncardedFailures = missingFailureCards(failures);
  const failedCaseIds = [...new Set(failures.map(f => f.caseId))];
  const matched = new Set(failures.flatMap(f => f.cards));
  const active = defects.filter(isActiveDefect);
  const high = active.filter(highPriority);
  const products = active.filter(d => d.impactKind !== "advice" && (highPriority(d) || matched.has(d)));
  const confirmed = new Set(products);
  active.sort((a, b) => Number(confirmed.has(b)) - Number(confirmed.has(a)) ||
    a.severity.localeCompare(b.severity) || rank(a) - rank(b));
  const counts = DEFECT_SEVERITIES.map(level => ({
    level, count: products.filter(d => d.severity === level).length,
  })).filter(item => item.count);
  const known = defects.filter(d => d.impactKind !== "advice");
  const fixed = known.length > 0 && known.every(d => retested(review, d));
  const finding = !known.length ? "未发现产品缺陷" : fixed ? "已发现的缺陷均已修复并复测通过" : "";
  const classificationConflict = !!review.defectConflict || high.some(d => d.impactKind === "advice");
  const action = products.some(d => d.status === "not_retested") ? "待处理" : "待修复";
  const blockingReason = classificationConflict ? "本轮存在阻断提测的问题，待核对缺陷分类。"
    : uncardedFailures.length ? "本轮存在实测失败，待核对缺陷总数。"
    : products.length ? "本轮发现 " + products.length + " 个" + action + "缺陷，其中 " +
      counts.map(({ level, count }) => level + " " + count + " 个").join("、") + "。"
    : undefined;
  return { active, high, uncardedFailures, failedCaseIds, blockingReason, finding,
    defectSummary: { total: products.length, counts, complete: !uncardedFailures.length && !classificationConflict } };
}
