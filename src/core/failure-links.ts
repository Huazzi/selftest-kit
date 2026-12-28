import type { CoverageMatrixRow } from "../ui-server/report-parser.js";
import { isActiveDefect, type StoredDefect } from "./defect-store.js";

// Match observed failures only. A scenario's planned scope says nothing about which assertion failed.
export function linkFailures(rows: CoverageMatrixRow[], defects: StoredDefect[]) {
  const active = defects.filter(d => isActiveDefect(d) && d.id !== "ISSUE");
  return rows.flatMap(row => {
    const caseId = row.caseId.split(/\s+/)[0]!;
    const checks = row.checks?.filter(c => c.status === "fail" || c.recordedStatus === "fail") ?? [];
    if (!checks.length && row.normalizedStatus !== "fail" && !row.unverifiedFailure && !row.failedReqs?.length) return [];
    const candidates = active.filter(d => d.impactKind !== "advice" &&
      d.cases.some(id => id.trim().toUpperCase() === caseId.toUpperCase()));
    return (checks.length ? checks : [undefined]).map(check => {
      const reqs = [...new Set((check ? check.reqs : row.failedReqs)?.map(r => r.trim().toUpperCase()))];
      const cards = candidates.filter(d => !reqs.length || !d.reqs.length || d.reqs.some(r => reqs.includes(r.trim().toUpperCase())));
      return { caseId, row, check, reqs, cards };
    });
  });
}

export function bindingWarnings(links: ReturnType<typeof linkFailures>) {
  const warnings = new Map<string, string>();
  for (const { caseId, check, reqs, cards } of links) {
    if (check?.status !== "fail" || reqs.length < 2 || !cards.length || cards.some(d => !d.reqs.length)) continue;
    const covered = new Set(cards.flatMap(d => d.reqs.map(r => r.trim().toUpperCase())));
    const extra = reqs.filter(r => !covered.has(r));
    if (!extra.length) continue;
    const location = caseId + "/" + (check.id || check.text);
    warnings.set(location, location + " 另关联 " + extra.join("、") + "，请核对「" + check.text + "」是否影响这些需求。");
  }
  return [...warnings.values()];
}

export function missingFailureCards(links: ReturnType<typeof linkFailures>, documented?: Set<string>) {
  const missing = new Map<string, { assertionIds: Set<string>; observations: Set<string> }>();
  for (const { caseId, check, row, cards } of links) {
    if (cards.some(d => !documented || documented.has(d.id))) continue;
    const item = missing.get(caseId) ?? { assertionIds: new Set<string>(), observations: new Set<string>() };
    if (check?.id) item.assertionIds.add(check.id);
    const observation = (check?.text || row.summary || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (observation) item.observations.add(observation);
    missing.set(caseId, item);
  }
  return [...missing].map(([caseId, item]) => ({
    caseId, assertionIds: [...item.assertionIds], observation: [...item.observations].join("、"),
  }));
}
