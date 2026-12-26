import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type CoverageMatrixRow, resolveCoverageMatrix } from "../ui-server/report-parser.js";
import { type CharterLintResult, lintCharterMarkdown } from "./charter-linter.js";

// The matrix may come from JSON even before the report exists.
function hasLocalEvidence(root: string, target: string): boolean {
  try {
    const path = decodeURIComponent(target.split(/[?#]/)[0]!);
    if (isAbsolute(path)) return false;
    const file = realpathSync(join(root, path));
    const rel = relative(root, file);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return false;
    const info = statSync(file);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

export interface AssertionCoverageSummary {
  total: number;
  passed: number;
  failed: number;
  pending: number;
  blocked: number;
  completed: number;
  percent: number;
  missingEvidence: string[];
}

export function summarizeAssertions(
  runDir: string,
  rows: CoverageMatrixRow[],
): AssertionCoverageSummary | undefined {
  let total = 0;
  let passed = 0;
  let failed = 0;
  let pending = 0;
  let blocked = 0;
  const missingEvidence: string[] = [];
  const root = existsSync(runDir) ? realpathSync(runDir) : runDir;

  for (const row of rows) {
    if (!row.checks || row.checks.length === 0) continue;
    const id = row.caseId.split(/\s+/)[0]!;
    const rowHasEvidence = row.evidenceLinks.some((link) =>
      hasLocalEvidence(root, link.target),
    );
    for (const chk of row.checks) {
      total += 1;
      if (chk.status === "pass") passed += 1;
      else if (chk.status === "fail") failed += 1;
      else if (chk.status === "blocked") blocked += 1;
      else pending += 1;

      if (chk.status === "pass" || chk.status === "fail") {
        const chkHasEvidence =
          (chk.evidence?.some((link) => hasLocalEvidence(root, link.target)) ?? false) ||
          rowHasEvidence;
        if (!chkHasEvidence) {
          missingEvidence.push(`${id}:${chk.text}`);
        }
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
  };
}

// A case may cover just one assertion of a mapped requirement, even on pass.
export function requirementCoverage(runDir: string, charter: CharterLintResult, rows: CoverageMatrixRow[] = []) {
  const total = charter.totalReqs;
  if (!total) return;
  const rate = (count: number) => ({ count, percent: Math.round(1000 * count / total) / 10 });
  const passed = new Set<string>(), failed = new Set<string>(), partial = new Set<string>(), seen = new Set<string>();
  // Track cross-scenario pending/blocked assertions bound to a REQ so partial cross-case REQs aren't falsely marked full
  const sources = new Map<string, { complete: string[]; partial: string[] }>();
  const reqHasOpenChecks = new Set<string>();
  const issues: string[] = [];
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
    const complete = row.verifiedReqs ?? [], bad = row.failedReqs ?? [], some = row.partialReqs ?? [];
    // Record any open (pending/blocked) assertion bindings for this row
    if (row.checks) {
      for (const chk of row.checks) {
        if (chk.status === "pending" || chk.status === "blocked") {
          for (const r of chk.reqs ?? []) {
            const norm = r.trim().toUpperCase();
            if (norm) reqHasOpenChecks.add(norm);
          }
        }
      }
    }
    const claims = [...complete, ...bad, ...some];
    const tested = ["pass", "fail", "partial"].includes(row.normalizedStatus);
    if (seen.has(id)) issues.push(id + " 用例重复");
    seen.add(id);
    if (!claims.length) {
      if (tested && mapped.length) issues.push(id + " 缺少已验证 REQ 标注");
      continue;
    }
    const overlap =
      some.some(req => complete.includes(req) || bad.includes(req)) ||
      bad.some(req => complete.includes(req));
    if (!tested || !row.evidenceLinks.some(link => hasLocalEvidence(realpathSync(runDir), link.target))) {
      issues.push(id + " 的 REQ 标注缺少有效结果或本地证据");
    } else if (row.normalizedStatus === "pass" && bad.length > 0) {
      issues.push(id + " 标为通过但存在失败 REQ 标注");
    } else if (claims.some(req => !mapped.includes(req)) || overlap) {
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
    warnings,
    issues,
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
    " · 实际完整验证 " + actual +
    (summary ? " · 部分验证 " + summary.partialIds.length : "");
}

// Compare the plan against reported results, never against command exit codes.
export function reviewCore(runDir: string, round: string, reportPath = join(runDir, `report-${round}.md`)) {
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;
  const matrix = resolveCoverageMatrix({
    runDir, roundName: round, reportMarkdown: read(reportPath),
    detailsMarkdown: read(join(runDir, `details-${round}.md`)),
  });
  const charter = read(join(runDir, "charter.md"));
  const lint = charter ? lintCharterMarkdown(charter) : undefined;
  const plan = lint?.plan;
  const reqCoverage = lint && requirementCoverage(runDir, lint, matrix.rows);
  const assertionCoverage = summarizeAssertions(runDir, matrix.rows);
  const root = realpathSync(runDir);
  const evidenced = new Set(matrix.rows.filter(row =>
    ["pass", "fail", "partial"].includes(row.normalizedStatus) &&
    row.evidenceLinks.some(link => hasLocalEvidence(root, link.target))));
  const summary = { matrix, reqCoverage, assertionCoverage, evidencedCount: evidenced.size,
    charterValid: lint?.ok ?? false };
  if (!plan?.coreCases.length) return { ...summary, coreCoverage: undefined };

  const missing: string[] = [];
  const invalid: string[] = [];
  const unfinished: string[] = [];
  const withoutEvidence: string[] = [];
  const groupsWithResults = new Set<string>();
  let passed = 0, failed = 0, partial = 0;
  for (const { id, group } of plan.coreCases) {
    const rows = matrix.rows.filter(r => r.caseId.split(/\s+/)[0] === id);
    const row = rows[0];
    if (!row) missing.push(id);
    else if (rows.length !== 1 || row.normalizedStatus === "other") invalid.push(id);
    else if (["pass", "fail", "partial"].includes(row.normalizedStatus)) {
      if (!evidenced.has(row)) withoutEvidence.push(id);
      else {
        groupsWithResults.add(group);
        if (row.normalizedStatus === "pass") passed++;
        else if (row.normalizedStatus === "fail") failed++;
        else partial++;
        if (row.normalizedStatus !== "partial") continue;
      }
    }
    unfinished.push(id);
  }
  const total = plan.coreCases.length;
  const untouchedGroups = plan.coreGroups.filter(g => !groupsWithResults.has(g));
  const independentChecks = plan.coreCases
    .filter(c => unfinished.includes(c.id) && c.independentCheck && !/^无($|[，,。 ])/.test(c.independentCheck))
    .map(({ id, independentCheck }) => ({ id, independentCheck }));
  const warning = unfinished.length
    ? `核心验证不足，${total} 项中通过 ${passed}、失败 ${failed}、部分覆盖 ${partial}。请核对 ${unfinished.join("、")}，优先补测可执行断言，仍有缺口时报告受限结论。`
    : undefined;
  return { ...summary, coreCoverage: {
    total, passed, failed, partial, unfinished, missing, invalid, withoutEvidence, untouchedGroups,
    independentChecks, warning,
  } };
}
