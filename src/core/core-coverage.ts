import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { computeCoverageCounts, normalizeCaseStatus, type CoverageMatrixRow, resolveCoverageMatrix } from "../ui-server/report-parser.js";
import { resolveRoundDefects } from "./defect-store.js";
import { bindingWarnings, linkFailures } from "./failure-links.js";
import { type CharterLintResult, lintCharterMarkdown } from "./charter-linter.js";
import { checkEvidence, type EvidenceAction, type EvidenceObservation, evidenceSteps, invalidEvidenceReference, localEvidenceFile } from "./assertion-evidence.js";

export interface AssertionCoverageSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  blocked: number;
  completed: number;
  percent: number;
  missingEvidence: string[];
  supplements: EvidenceAction[];
  reviews: EvidenceAction[];
  observations: EvidenceObservation[];
}

// Apply evidence limits only to the freshly parsed matrix. Keep the ledger intact.
function auditAssertions(
  runDir: string,
  round: string,
  rows: CoverageMatrixRow[],
): AssertionCoverageSummary | undefined {
  let total = 0;
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let blocked = 0;
  const missingEvidence: string[] = [];
  const supplements: EvidenceAction[] = [];
  const reviews: EvidenceAction[] = [];
  const observations: EvidenceObservation[] = [];
  const root = existsSync(runDir) ? realpathSync(runDir) : runDir;
  const steps = evidenceSteps(root, round);

  for (const row of rows) {
    if (!row.checks || row.checks.length === 0) continue;
    const id = row.caseId.split(/\s+/)[0]!;
    for (const chk of row.checks) {
      const evidence = checkEvidence(root, round, row, chk, steps);
      observations.push(...evidence);
      const missing = evidence.filter(e => e.outcome === "missing");
      const review = evidence.filter(e => e.outcome === "review");
      const action = (items: EvidenceObservation[], next: string): EvidenceAction => ({
        caseId: id, assertionId: chk.id, text: chk.text, recordedStatus: chk.status, next,
        reason: items.map(item => item.requirement + " " + item.reason).join("，"),
      });
      if (missing.length) supplements.push(action(missing, "补采并绑定断言证据，写入操作不得自动重放"));
      if (review.length) reviews.push(action(review, review.some(e => /^(page|db)(:|$)/.test(e.requirement))
        ? "按角色和前后状态核对材料，用 page:标签 或 db:标签 精确绑定"
        : "核对接口契约、请求编号和提取路径"));
      if ((missing.length || review.length) && (chk.status === "pass" || chk.status === "fail")) {
        missingEvidence.push(`${id}:${chk.text}`);
        chk.recordedStatus = chk.status;
        chk.status = "pending";
      }
      total += 1;
      if (chk.status === "pass") passed += 1;
      else if (chk.status === "fail") failed += 1;
      else if (chk.status === "blocked") blocked += 1;
      else pending += 1;
    }
    const open = row.checks.filter(c => c.status === "pending" || c.status === "blocked");
    if (open.some(c => c.id || c.recordedStatus)) {
      const affected = new Set(open.flatMap(c => c.reqs ?? []));
      // A manually attributed pass cannot establish which REQ an unbound gap belongs to.
      if (open.some(c => !c.reqs?.length)) {
        for (const req of [...row.verifiedReqs ?? [], ...row.failedReqs ?? []]) affected.add(req);
      }
      const valid = row.checks.filter(c => c.status === "pass" || c.status === "fail");
      const stillFailed = (req: string) => valid.some(c => c.status === "fail" && c.reqs?.includes(req));
      const partial = new Set(row.partialReqs);
      for (const req of affected) {
        if (valid.some(c => c.reqs?.includes(req)) && !stillFailed(req)) partial.add(req);
        else partial.delete(req);
      }
      // Keep contradictory passes visible until the attribution check below can report them.
      row.verifiedReqs = (row.verifiedReqs ?? []).filter(req => !affected.has(req) || stillFailed(req));
      const recordedFailure = row.normalizedStatus === "fail" || !!row.failedReqs?.length ||
        row.checks.some(c => c.recordedStatus === "fail");
      row.failedReqs = (row.failedReqs ?? []).filter(req => !affected.has(req) || stillFailed(req));
      row.partialReqs = [...partial];
      const confirmedFailure = valid.some(c => c.status === "fail") || row.failedReqs.length > 0;
      if (recordedFailure && !confirmedFailure) row.unverifiedFailure = true;
      if (["pass", "fail", "partial"].includes(row.normalizedStatus)) {
        row.result = confirmedFailure ? "失败" : valid.length ? "部分覆盖" : "未执行";
        row.normalizedStatus = normalizeCaseStatus(row.result);
      }
    }
  }
  if (total === 0) return undefined;
  const completed = passed + failed;
  return {
    total,
    passed,
    failed,
    pending,
    blocked,
    completed,
    percent: Math.round((1000 * completed) / total) / 10,
    missingEvidence,
    supplements,
    reviews,
    observations,
  };
}

// A case may cover just one assertion of a mapped requirement, even on pass.
export function requirementCoverage(runDir: string, charter: CharterLintResult, rows: CoverageMatrixRow[] = [],
  evidenced?: Set<CoverageMatrixRow>) {
  const total = charter.totalReqs;
  if (!total) return;
  const rate = (count: number) => ({ count, percent: Math.round(1000 * count / total) / 10 });
  const passed = new Set<string>(), failed = new Set<string>(), partial = new Set<string>(), seen = new Set<string>();
  // Track cross-scenario pending/blocked assertions bound to a REQ so partial cross-case REQs aren't falsely marked full
  const sources = new Map<string, { complete: string[]; partial: string[] }>();
  const reqHasOpenChecks = new Set<string>();
  const issues: string[] = [];
  const conflictingCases: string[] = [];
  const annotated = rows.some(
    r =>
      r.verifiedReqs ||
      r.failedReqs ||
      r.partialReqs ||
      (r.checks && r.checks.some(c => c.reqs && c.reqs.length > 0)),
  );
  if (annotated) for (const row of rows) {
    const id = row.caseId.split(/\s+/)[0]!;
    const mapped = charter.caseReqs?.[id] ?? [];
    const failures = new Set<string>(), outside = new Set<string>();
    for (const check of row.checks ?? []) {
      for (const req of check.reqs ?? []) {
        const norm = req.trim().toUpperCase();
        if (!mapped.includes(norm)) outside.add(norm);
        else if (check.status === "fail") failures.add(norm);
        else if (check.status === "pending" || check.status === "blocked") reqHasOpenChecks.add(norm);
      }
    }
    // Correct only the effective matrix. Keep the operator's original annotations for review.
    const contradicted = row.verifiedReqs?.filter(req => failures.has(req)) ?? [];
    if (contradicted.length) {
      issues.push(id + " 的 " + contradicted.join("、") + " 标为通过但有效断言失败，请核对标注");
      row.verifiedReqs = row.verifiedReqs!.filter(req => !failures.has(req));
      row.failedReqs = [...new Set([...row.failedReqs ?? [], ...contradicted])];
    }
    if (outside.size) issues.push(id + " 的断言绑定与清单不符：" + [...outside].join("、"));
    if (contradicted.length || outside.size) conflictingCases.push(id);
    const complete = row.verifiedReqs ?? [], bad = row.failedReqs ?? [], some = row.partialReqs ?? [];
    const claims = [...complete, ...bad, ...some];
    const tested = ["pass", "fail", "partial"].includes(row.normalizedStatus);
    const backed = evidenced?.has(row) ?? row.evidenceLinks.some(link => localEvidenceFile(realpathSync(runDir), link.target));
    if (tested && backed) failures.forEach(req => failed.add(req));
    if (seen.has(id)) issues.push(id + " 用例重复");
    seen.add(id);
    if (!claims.length) {
      if (tested && mapped.length) issues.push(id + " 缺少已验证 REQ 标注");
      continue;
    }
    const overlap =
      some.some(req => complete.includes(req) || bad.includes(req)) ||
      bad.some(req => complete.includes(req));
    const conflicting = claims.some(req => !mapped.includes(req)) || overlap;
    if (conflicting && !conflictingCases.includes(id)) conflictingCases.push(id);
    if (!tested || !backed) {
      issues.push(id + " 的 REQ 标注缺少有效结果或本地证据");
    } else if (row.normalizedStatus === "pass" && bad.length > 0) {
      issues.push(id + " 标为通过但存在失败 REQ 标注");
    } else if (conflicting) {
      issues.push(id + " 的 REQ 标注与清单不符或完整/失败/部分重复");
    } else {
      for (const req of [...complete, ...some]) {
        const source = sources.get(req) ?? { complete: [], partial: [] };
        (complete.includes(req) ? source.complete : source.partial).push(id);
        sources.set(req, source);
      }
      complete.forEach(req => passed.add(req));
      bad.forEach(req => failed.add(req));
      some.forEach(req => partial.add(req));
    }
  }
  // Cross-scenario assertion consistency: if another scenario still has pending/blocked checks on a REQ,
  // demote that REQ from passed -> partial (failures stay failed).
  for (const openReq of reqHasOpenChecks) {
    if (passed.has(openReq) && !failed.has(openReq)) {
      passed.delete(openReq);
      partial.add(openReq);
    }
  }
  // Priority across scenarios: failed > passed > partial (a confirmed failure cannot be washed away by another scenario passing)
  failed.forEach(req => {
    passed.delete(req);
    partial.delete(req);
  });
  // A second case may have completed the same assertion. Flag ambiguity without
  // changing the verdict unless a bound open check or a failure proves otherwise.
  const warnings = [...passed].filter(req => partial.has(req)).map(req => {
    const source = sources.get(req)!;
    return req + " 跨场景标注冲突（完整 " + source.complete.join("、") +
      "，部分 " + source.partial.join("、") + "），当前按完整统计，请核对是否已补齐并绑定未决断言。";
  });
  passed.forEach(req => partial.delete(req));
  const full = [...passed, ...failed];
  const validVerified = annotated
    ? {
        ...rate(full.length),
        ids: full,
        passedIds: [...passed],
        failedIds: [...failed],
        partialIds: [...partial],
      }
    : null;
  return {
    total, planned: rate(charter.coveredReqs.length),
    corePlanned: charter.plan ? rate(charter.plan.coreReqs.length) : null,
    verified: annotated && !issues.length ? validVerified : null,
    validVerified,
    warnings, issues, conflictingCases,
  };
}

export function coverageText(c: ReturnType<typeof requirementCoverage>) {
  if (!c) return "";
  const show = (v: typeof c.planned | null) => v ? v.count + "/" + c.total + " (" + v.percent + "%)" : "未标注";
  const summary = c.verified ?? c.validVerified;
  const passFailSuffix =
    summary && summary.failedIds.length > 0
      ? `（通过 ${summary.passedIds.length} / 失败 ${summary.failedIds.length}）`
      : "";
  const actual = c.issues.length
    ? (c.validVerified ? show(c.validVerified) + passFailSuffix + "（含 " + c.issues.length + " 项标注异常）" : "标注无效")
    : show(c.verified) + passFailSuffix;
  return "REQ 计划 " + show(c.planned) + " · 核心计划 " + show(c.corePlanned) +
    " · 有明确结论的需求点 " + actual +
    (summary ? " · 部分验证 " + summary.partialIds.length : "");
}

export interface CoreGap {
  caseId: string;
  status: "blocked" | "pending";
  assertionId?: string;
  legacyIndex?: number;
  behavior: string;
  reason?: string;
  next?: string;
  blockedBy?: string;
}

export function branchLabel(g: CoreGap) {
  if (g.assertionId) return g.caseId + "/" + g.assertionId;
  return g.legacyIndex ? g.caseId + "/第 " + g.legacyIndex + " 条" : g.caseId;
}

// A failed case is closed in the coverage statistics but may still have other open branches.
function unresolvedBranches(id: string, title: string, row: CoverageMatrixRow | undefined,
  evidenced: boolean, structured: boolean): CoreGap[] {
  const common = row?.followUp ?? (!structured ? row?.followUps?.[0] : undefined);
  const open = row?.checks?.flatMap((check, index): CoreGap[] => {
    if (check.recordedStatus === "fail" || (check.status !== "blocked" && check.status !== "pending")) return [];
    const blockedBy = check.status === "blocked" ? check.blockedBy : undefined;
    const followUp = blockedBy ? undefined : check.followUp ?? common;
    return [{ caseId: id, assertionId: check.id, behavior: check.text, blockedBy,
      ...(!check.id ? { legacyIndex: index + 1 } : {}), status: check.status,
      reason: followUp?.reason, next: followUp?.next }];
  });
  if (open?.length) return open;
  if (row?.normalizedStatus === "fail" || row?.unverifiedFailure || row?.failedReqs?.length ||
      (row?.normalizedStatus === "pass" && evidenced)) return [];
  return [{ caseId: id, behavior: title, status: row?.normalizedStatus === "blocked" ? "blocked" : "pending",
    reason: common?.reason, next: common?.next }];
}

// Only count short, named observations. A heading for a partially tested scenario
// would claim more than was actually verified.
function shortBehavior(value?: string) {
  const name = value?.trim().replace(/[。！]+$/, "");
  return name && name.length <= 24 && !/[\r\n，,、；;<>|]/.test(name) &&
    !/^(?:[A-Z]+-\d+|[-—]+|通过|正常|成功|无异常|OK)$/i.test(name) ? name : undefined;
}

// Compare the plan against reported results, never against command exit codes.
export function reviewCore(runDir: string, round: string, reportPath = join(runDir, `report-${round}.md`)) {
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;
  const reportMarkdown = read(reportPath);
  const { defects, source: defectSource, conflict: defectConflict } = resolveRoundDefects({ runDir, round, reportMarkdown });
  const matrix = resolveCoverageMatrix({
    runDir, roundName: round, reportMarkdown,
    detailsMarkdown: read(join(runDir, `details-${round}.md`)),
  });
  const charter = read(join(runDir, "charter.md"));
  const lint = charter ? lintCharterMarkdown(charter) : undefined;
  const plan = lint?.plan;
  const assertionCoverage = auditAssertions(runDir, round, matrix.rows);
  matrix.counts = computeCoverageCounts(matrix.rows);
  const root = realpathSync(runDir);
  // Reuse the same validated scenario references for coverage, readiness and strict verification.
  const references = new Map<string, string | undefined>();
  const invalidReferences: string[] = [];
  const evidenced = new Set<CoverageMatrixRow>();
  for (const row of matrix.rows) {
    for (const { target } of row.evidenceLinks) {
      if (!references.has(target)) references.set(target, invalidEvidenceReference(root, round, target));
      const error = references.get(target);
      if (error) invalidReferences.push(`${row.caseId} 证据引用无效：${error}`);
      else if (["pass", "fail", "partial"].includes(row.normalizedStatus)) evidenced.add(row);
    }
  }
  const reqCoverage = lint && requirementCoverage(runDir, lint, matrix.rows, evidenced);
  const failures = linkFailures(matrix.rows, defects);
  if (reqCoverage && defectSource === "defects-json") reqCoverage.warnings.push(...bindingWarnings(failures));
  const coreGaps: CoreGap[] = [];
  const namedCases: string[] = [], namedChecks: string[] = [], partialChecks: string[] = [];
  const summary = { matrix, reqCoverage, assertionCoverage, coreGaps, evidencedCount: evidenced.size,
    evidencedRows: [...evidenced],
    verifiedScope: undefined as string | undefined,
    plan, reportMarkdown, defects, defectSource, defectConflict, failures, invalidReferences,
    charterPresent: charter !== null, charterValid: lint?.ok ?? false, testedCoreCount: 0 };
  if (!plan?.coreCases.length) return { ...summary, coreCoverage: undefined };

  const missing: string[] = [];
  const invalid: string[] = [];
  const conflicts: string[] = [];
  const unfinished: string[] = [];
  const withoutEvidence: string[] = [];
  const groupsWithResults = new Set<string>();
  let passed = 0, failed = 0, partial = 0;
  for (const { id, group } of plan.coreCases) {
    const rows = matrix.rows.filter(r => r.caseId.split(/\s+/)[0] === id);
    const row = rows[0];
    if (reqCoverage?.conflictingCases.includes(id)) conflicts.push(id);
    const tested = !!row && evidenced.has(row) &&
      (!row.checks?.length || row.checks.some(c => c.status === "pass" || c.status === "fail"));
    coreGaps.push(...unresolvedBranches(id, lint?.caseMeta?.[id]?.title || id, row, tested, matrix.source === "case-results-json"));
    if (!row) missing.push(id);
    else if (rows.length !== 1 || row.normalizedStatus === "other") invalid.push(id);
    else if (["pass", "fail", "partial"].includes(row.normalizedStatus)) {
      if (!evidenced.has(row)) withoutEvidence.push(id);
      else {
        if (tested) {
          summary.testedCoreCount++;
          if (summary.charterValid && !conflicts.includes(id) && !row.unverifiedFailure &&
              !row.failedReqs?.length && !row.checks?.some(c => c.status === "fail") &&
              (row.normalizedStatus === "pass" || row.normalizedStatus === "partial")) {
            const title = shortBehavior(lint?.caseMeta?.[id]?.title) ?? shortBehavior(row.title);
            if (title && title !== id && row.normalizedStatus === "pass" &&
                !row.checks?.some(c => c.status !== "pass")) namedCases.push(title);
            else {
              const observed = row.checks?.find(c => c.id && c.status === "pass" && shortBehavior(c.text));
              if (observed) (row.normalizedStatus === "pass" ? namedChecks : partialChecks).push(shortBehavior(observed.text)!);
            }
          }
        }
        groupsWithResults.add(group);
        if (row.normalizedStatus === "pass") passed++;
        else if (row.normalizedStatus === "fail") failed++;
        else partial++;
        if (row.normalizedStatus !== "partial") continue;
      }
    }
    unfinished.push(id);
  }
  summary.verifiedScope = [...new Set([...namedCases, ...namedChecks, ...partialChecks])].slice(0, 3).join("、") || undefined;
  const total = plan.coreCases.length;
  const untouchedGroups = plan.coreGroups.filter(g => !groupsWithResults.has(g));
  const independentChecks = plan.coreCases
    .filter(c => unfinished.includes(c.id) && c.independentCheck && !/^无($|[，,。 ])/.test(c.independentCheck))
    .map(({ id, independentCheck }) => ({ id, independentCheck }));
  const warning = unfinished.length
    ? `核心验证不足，${total} 项中通过 ${passed}、失败 ${failed}、部分覆盖 ${partial}。请核对 ${unfinished.join("、")}，优先补测可执行断言，仍有缺口时报告受限结论。`
    : undefined;
  return { ...summary, coreCoverage: {
    total, passed, failed, partial, unfinished, missing, invalid, conflicts, withoutEvidence, untouchedGroups,
    independentChecks, warning,
  } };
}
