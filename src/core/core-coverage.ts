import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { resolveCoverageMatrix } from "../ui-server/report-parser.js";
import { lintCharterMarkdown } from "./charter-linter.js";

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

// Compare the plan against reported results, never against command exit codes.
export function reviewCore(runDir: string, round: string, reportPath = join(runDir, `report-${round}.md`)) {
  const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : null;
  const matrix = resolveCoverageMatrix({
    runDir, roundName: round, reportMarkdown: read(reportPath),
    detailsMarkdown: read(join(runDir, `details-${round}.md`)),
  });
  const charter = read(join(runDir, "charter.md"));
  const plan = charter ? lintCharterMarkdown(charter).plan : undefined;
  if (!plan?.coreCases.length) return { matrix };
  const root = realpathSync(runDir);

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
      if (!row.evidenceLinks.some(link => hasLocalEvidence(root, link.target))) withoutEvidence.push(id);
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
  return { matrix, coreCoverage: {
    total, passed, failed, partial, unfinished, missing, invalid, withoutEvidence, untouchedGroups,
    independentChecks, warning,
  } };
}
