import type { CoverageMatrixRow } from "../ui-server/report-parser.js";
import { isActiveDefect, type StoredDefect } from "./defect-store.js";

// Match observed failures only. A scenario's planned scope says nothing about which assertion failed.
export function linkFailures(rows: CoverageMatrixRow[], defects: StoredDefect[]) {
  const active = defects.filter(d => isActiveDefect(d) && d.id !== "ISSUE");
  return rows.flatMap(row => {
    const caseId = row.caseId.split(/\s+/)[0]!;
    const checks = row.checks?.filter(c => c.status === "fail" || c.recordedStatus === "fail") ?? [];
    if (!checks.length && row.normalizedStatus !== "fail" && !row.unverifiedFailure && !row.failedReqs?.length) return [];
    const candidates = active.filter(d => d.cases.includes(caseId));
    return (checks.length ? checks : [undefined]).map(check => {
      const reqs = [...new Set((check ? check.reqs : row.failedReqs) ?? [])];
      const cards = candidates.filter(d => !reqs.length || !d.reqs.length || d.reqs.some(r => reqs.includes(r)));
      return { caseId, row, check, reqs, cards };
    });
  });
}

export function bindingWarnings(links: ReturnType<typeof linkFailures>) {
  const warnings = new Map<string, string>();
  for (const { caseId, check, reqs, cards } of links) {
    if (check?.status !== "fail" || reqs.length < 2 || !cards.length || cards.some(d => !d.reqs.length)) continue;
    const covered = new Set(cards.flatMap(d => d.reqs));
    const extra = reqs.filter(r => !covered.has(r));
    if (!extra.length) continue;
    const location = caseId + "/" + (check.id || check.text);
    warnings.set(location, location + " 另关联 " + extra.join("、") + "，请核对「" + check.text + "」是否影响这些需求。");
  }
  return [...warnings.values()];
}
