import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import { lintCharterMarkdown } from "./charter-linter.js";
import { reviewCore } from "./core-coverage.js";
import {
  resolveRoundDefects,
  type DefectSeverity,
  type StoredDefect,
} from "./defect-store.js";
import { loadRunFile } from "./run-store.js";
import {
  cleanLocalAbsolutePaths,
  isForbiddenExportRelPath,
  scanTextForSecrets,
  type SanitizeFinding,
} from "./sanitizer.js";
import type { RoundVerdict, SelftestConfig } from "./schemas.js";
import {
  parseStructuredReport,
  resolveCoverageMatrix,
  type CoverageMatrixRow,
  type ParsedTable,
} from "../ui-server/report-parser.js";
import { CliError } from "../utils/output.js";

export type OverviewImageMode = "defects" | "none";

export interface OverviewExportSafety {
  ok: boolean;
  imageFiles: string[];
  cleanedLocalPaths: number;
  findings: SanitizeFinding[];
  blockedReasons: string[];
}

export interface OverviewExportResult {
  fileName: string;
  title: string;
  recommendation: "pass" | "conditional" | "block";
  verdictHeadline: string;
  verdictReason: string;
  html: string;
  textSummary: string;
  estimatedHtmlBytes: number;
  defectCount: number;
  pendingCount: number;
  imageCount: number;
  safety: OverviewExportSafety;
}

const IMAGE_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeFileSlug(raw: string): string {
  return (
    raw
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "report"
  );
}

function isInsideRealDir(baseDir: string, targetPath: string): boolean {
  try {
    const baseReal = realpathSync(baseDir);
    const targetReal = realpathSync(targetPath);
    const rel = relative(baseReal, targetReal);
    return rel !== "" && !rel.startsWith("..") && !rel.includes("..\\");
  } catch {
    return false;
  }
}

function stripDeadLinksAndToolNoise(raw: string): string {
  // Strip HTML comments (e.g. <!-- selftest:narrative:verdict:start -->) first
  const withoutComments = raw.replace(/<!--[\s\S]*?-->/g, "");
  // Remove markdown links pointing to local docs, headings, and internal tool lines
  const lines = withoutComments.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    // Skip standalone Markdown headings (e.g. "### 环境与执行可信度")
    if (/^#{1,6}\s+/.test(trimmed)) return false;
    // Skip internal tool housekeeping lines (cleanup SQL, detailed timing, token, tool observations)
    if (
      /度量与清理|详细计时已开启|Token\s*未知|optimization-observations|cleanup-review|CLI生成SQL|已有单测（可选）|执行时间与步数|需求点覆盖|独立断言进度|场景统计（六态）|覆盖复核/.test(
        trimmed,
      )
    ) {
      return false;
    }
    return true;
  });

  const cleaned = lines
    .map((line) =>
      line
        .replace(/^\s*[-*]\s*/, "")
        .replace(/^#{1,6}\s+/, "")
        .replace(/\*\*([^**]+)\*\*/g, "$1")
        .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
        .replace(/^提测建议[：:]\s*/, "")
        .replace(/^直接理由[：:]\s*/, "")
        .replace(/^口径[：:]\s*/, "")
        .replace(/—/g, "：")
        .replace(/\s+–\s+/g, "，")
        .trim(),
    )
    .filter(Boolean);

  return cleaned.slice(0, 3).join(" ");
}

function extractTitle(runDir: string, fallback: string): string {
  const charterPath = join(runDir, "charter.md");
  if (!existsSync(charterPath)) return fallback;
  const md = readFileSync(charterPath, "utf8");
  const m = md.match(/^#\s+(.+)$/m);
  if (!m) return fallback;
  return (
    m[1]!
      .replace(/^(?:自测清单|产品验收自测清单)[：:]\s*/, "")
      .replace(/\s*[·・]\s*产品验收自测清单\s*$/, "")
      .trim() || fallback
  );
}

function resolveVerdict(params: {
  explicit?: RoundVerdict;
  summaryProse: string | null;
  defects: StoredDefect[];
  unfinishedCoreCount: number;
}): { recommendation: "pass" | "conditional" | "block"; headline: string; reason: string } {
  if (params.explicit) {
    const rec = params.explicit.recommendation;
    const label =
      rec === "pass" ? "建议提测" : rec === "conditional" ? "有条件提测" : "不建议提测";
    return {
      recommendation: rec,
      headline: label,
      reason: [params.explicit.headline, ...params.explicit.reasons]
        .filter(Boolean)
        .join("。"),
    };
  }

  const prose = stripDeadLinksAndToolNoise(params.summaryProse ?? "");
  const activeDefects = params.defects.filter(
    (d) => d.status !== "fixed" && d.status !== "wontfix",
  );
  const hasHigh = activeDefects.some((d) => d.severity === "P0" || d.severity === "P1");

  let recommendation: "pass" | "conditional" | "block";
  if (/不建议(?:直接)?提测|禁止提测|阻断/.test(prose) || hasHigh) {
    recommendation = "block";
  } else if (
    /有风险|有条件|受限/.test(prose) ||
    activeDefects.length > 0 ||
    params.unfinishedCoreCount > 0
  ) {
    recommendation = "conditional";
  } else {
    recommendation = "pass";
  }

  const headline =
    recommendation === "pass"
      ? "建议提测"
      : recommendation === "conditional"
        ? "有条件提测"
        : "不建议提测";

  let reason = prose
    .replace(/^(?:不建议(?:直接)?提测|建议提测|可提测|有条件提测|有风险提测)[。.\s]*/, "")
    .trim();
  if (!reason) {
    if (activeDefects.length > 0) {
      const p1Count = activeDefects.filter(
        (d) => d.severity === "P0" || d.severity === "P1",
      ).length;
      reason = `本轮确认 ${activeDefects.length} 个独立产品缺陷${p1Count > 0 ? `，其中 ${p1Count} 个为高优先级问题` : ""}，建议优先修复并复测。`;
    } else if (params.unfinishedCoreCount > 0) {
      reason = `本轮未发现产品缺陷，但仍有 ${params.unfinishedCoreCount} 项核心场景未完全闭环，建议结合下方待补说明评估放行。`;
    } else {
      reason = "本轮核心业务场景均已验证通过，未发现产品缺陷，具备提测条件。";
    }
  }

  return { recommendation, headline, reason };
}

function severityOrder(sev: DefectSeverity): number {
  return sev === "P0" ? 0 : sev === "P1" ? 1 : sev === "P2" ? 2 : 3;
}

function severityBadgeText(sev: DefectSeverity): string {
  switch (sev) {
    case "P0":
      return "P0 阻断";
    case "P1":
      return "P1 高";
    case "P2":
      return "P2 中";
    case "P3":
      return "P3 低";
  }
}

function sevCssClass(sev: DefectSeverity): string {
  return sev === "P0" || sev === "P1" ? "p1" : sev === "P2" ? "p2" : "p3";
}

function statusClass(norm: CoverageMatrixRow["normalizedStatus"]): string {
  if (norm === "pass") return "pass";
  if (norm === "fail") return "fail";
  if (norm === "partial") return "partial";
  return "untested";
}

export function buildOverviewExport(params: {
  runDir: string;
  round: string;
  config: SelftestConfig;
  images?: OverviewImageMode;
  failOnSafetyError?: boolean;
}): OverviewExportResult {
  const runFile = loadRunFile(params.runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${runFile.runId}.`, 2);
  }

  const imageMode: OverviewImageMode = params.images ?? "defects";
  const reportPath = join(params.runDir, `report-${params.round}.md`);
  const detailsPath = join(params.runDir, `details-${params.round}.md`);
  const charterPath = join(params.runDir, "charter.md");

  const reportMd = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null;
  const detailsMd = existsSync(detailsPath) ? readFileSync(detailsPath, "utf8") : null;
  const charterMd = existsSync(charterPath) ? readFileSync(charterPath, "utf8") : null;

  const title = extractTitle(params.runDir, runFile.slug || runFile.runId);
  const structured = reportMd
    ? parseStructuredReport({
        reportMarkdown: reportMd,
        detailsMarkdown: detailsMd,
        roundName: params.round,
      })
    : null;
  const resolvedMatrix = resolveCoverageMatrix({
    runDir: params.runDir,
    roundName: params.round,
    detailsMarkdown: detailsMd,
    reportMarkdown: reportMd,
  });
  const counts = resolvedMatrix.counts;
  const review = reviewCore(params.runDir, params.round, reportPath);
  const charterLint = charterMd ? lintCharterMarkdown(charterMd) : null;

  const resolvedDefects = resolveRoundDefects({
    runDir: params.runDir,
    round: params.round,
    reportMarkdown: reportMd,
  });
  const defects = [...resolvedDefects.defects].sort(
    (a, b) => severityOrder(a.severity) - severityOrder(b.severity),
  );

  const unfinishedCoreCount = review.coreCoverage?.unfinished.length ?? 0;
  const verdict = resolveVerdict({
    explicit: roundObj.verdict,
    summaryProse: structured?.summaryProseMarkdown ?? null,
    defects,
    unfinishedCoreCount,
  });

  // Compute key metrics
  const reqActive = review.reqCoverage?.verified ?? review.reqCoverage?.validVerified;
  const reqTotal = review.reqCoverage?.total ?? 0;
  const reqPassed = reqActive?.passedIds?.length ?? reqActive?.ids?.length ?? 0;
  const reqFailed = reqActive?.failedIds?.length ?? 0;
  const reqCompleted = reqPassed + reqFailed;
  const reqPartial = reqActive?.partialIds?.length ?? 0;

  const coreTotal = review.coreCoverage?.total ?? counts.total;
  const corePassed = review.coreCoverage?.passed ?? counts.pass;
  const coreFailed = review.coreCoverage?.failed ?? counts.fail;
  const coreClosed = corePassed + coreFailed;

  const p01Count = defects.filter((d) => d.severity === "P0" || d.severity === "P1").length;
  const p2Count = defects.filter((d) => d.severity === "P2").length;
  const p3Count = defects.filter((d) => d.severity === "P3").length;
  const defectSubParts = [
    p01Count > 0 ? `P1:${p01Count}` : "",
    p2Count > 0 ? `P2:${p2Count}` : "",
    p3Count > 0 ? `P3:${p3Count}` : "",
  ].filter(Boolean);

  // Pending count & table
  const pendingCount =
    counts.partial + counts.blocked + counts.untested + counts.pending + counts.mixed;
  const pendingBreakdown = [
    counts.partial > 0 ? `部分覆盖 ${counts.partial}` : "",
    counts.blocked > 0 ? `阻塞 ${counts.blocked}` : "",
    counts.untested > 0 ? `未执行 ${counts.untested}` : "",
    counts.pending > 0 ? `待确认 ${counts.pending}` : "",
    counts.mixed > 0 ? `阻塞或未覆盖 ${counts.mixed}` : "",
  ].filter(Boolean);
  const pendingTable: ParsedTable | null = structured?.pendingTable ?? null;

  // Prepare inline screenshots (defects only)
  const embeddedShots: Array<{
    id: string;
    caption: string;
    dataUri: string;
    sourceRelPath: string;
  }> = [];
  const shotIndexByKey = new Map<string, string>();
  const blockedReasons: string[] = [];
  const imageFiles: string[] = [];

  if (imageMode === "defects") {
    let seq = 0;
    for (const d of defects) {
      for (const ev of d.evidence) {
        if (ev.kind !== "screenshot") continue;
        const cleanRel = ev.path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
        if (isForbiddenExportRelPath(cleanRel)) {
          blockedReasons.push(`禁止外发的受限路径引用：${cleanRel}`);
          continue;
        }
        const abs = resolve(params.runDir, cleanRel);
        if (!existsSync(abs) || !statSync(abs).isFile()) continue;
        if (!isInsideRealDir(params.runDir, abs)) {
          blockedReasons.push(`证据路径越界：${cleanRel}`);
          continue;
        }
        const ext = extname(abs).toLowerCase();
        const mime = IMAGE_MIME[ext];
        if (!mime) continue;
        const key = `${d.id}::${cleanRel}`;
        if (shotIndexByKey.has(key)) continue;
        seq += 1;
        const shotId = `shot-${seq}`;
        const b64 = readFileSync(abs).toString("base64");
        embeddedShots.push({
          id: shotId,
          caption: `${d.id} ${ev.label}`,
          dataUri: `data:${mime};base64,${b64}`,
          sourceRelPath: cleanRel,
        });
        shotIndexByKey.set(key, shotId);
        if (!imageFiles.includes(cleanRel)) imageFiles.push(cleanRel);
      }
    }
  }

  // Metadata (strictly NO 汇报人, NO runId, NO round, NO unrelated local workspace branch)
  const testDate = (roundObj.startedAt || new Date().toISOString()).slice(0, 10);
  const envDisplay = (() => {
    const rawUrl = params.config.env.frontend_base_url || runFile.env || "";
    try {
      return rawUrl.startsWith("http") ? new URL(rawUrl).host : rawUrl;
    } catch {
      return rawUrl;
    }
  })();
  const targetVersionDisplay =
    roundObj.targetRef ||
    (roundObj.deployedVersion && roundObj.deployedVersion !== "未知"
      ? roundObj.deployedVersion
      : "");

  const verdictTone =
    verdict.recommendation === "pass"
      ? "pass"
      : verdict.recommendation === "conditional"
        ? "warn"
        : "fail";

  // Build defect entries HTML
  const defectEntriesHtml =
    defects.length === 0
      ? `<div class="zero-defects">本轮未发现已证实违反 PRD 或已确认预期的产品缺陷。</div>`
      : defects
          .map((d) => {
            const sevGroup = d.severity === "P0" ? "P1" : d.severity;
            const metaItems = [
              d.reqs.length > 0 ? `涉及需求：${d.reqs.join("、")}` : "",
              d.impact ? `影响范围：${d.impact}` : "",
              d.prdBasis.ref ? `预期依据：${d.prdBasis.ref}` : "",
            ].filter(Boolean);

            const shotButtons =
              imageMode === "defects"
                ? d.evidence
                    .filter((ev) => ev.kind === "screenshot")
                    .map((ev) => {
                      const cleanRel = ev.path
                        .replace(/\\/g, "/")
                        .replace(/^\.\//, "")
                        .trim();
                      const shotId = shotIndexByKey.get(`${d.id}::${cleanRel}`);
                      if (!shotId) return "";
                      const shotObj = embeddedShots.find((s) => s.id === shotId)!;
                      return `<button type="button" class="shot-thumb" data-shot="${escapeHtml(shotId)}">
                        <span class="shot-thumb-media"><img src="${shotObj.dataUri}" alt="${escapeHtml(ev.label)}" loading="lazy"></span>
                        <span class="shot-thumb-caption"><span>${escapeHtml(ev.label)}</span><span class="shot-thumb-zoom">放大</span></span>
                      </button>`;
                    })
                    .filter(Boolean)
                    .join("")
                : "";

            const codeHintHtml =
              d.codeHints.inspected &&
              (d.codeHints.summary || d.codeHints.files.length > 0)
                ? `<details class="inline-disclosure">
                    <summary>查看源码排查线索（仅供参考）</summary>
                    <div class="inline-disclosure-body">${escapeHtml(d.codeHints.summary ?? "")}${
                      d.codeHints.files.length > 0
                        ? ` 参考文件：${d.codeHints.files.map((f) => `<code class="mono">${escapeHtml(f)}</code>`).join("、")}`
                        : ""
                    }</div>
                  </details>`
                : "";

            return `<div class="defect-entry" data-severity="${escapeHtml(sevGroup)}">
              <div class="defect-header">
                <span class="defect-sev ${sevCssClass(d.severity)}">${escapeHtml(severityBadgeText(d.severity))}</span>
                <span class="defect-id">${escapeHtml(d.id)}</span>
                <h3 class="defect-title">${escapeHtml(d.title)}</h3>
              </div>
              ${metaItems.length > 0 ? `<p class="defect-meta">${escapeHtml(metaItems.join(" · "))}</p>` : ""}
              ${
                d.expected || d.actual
                  ? `<div class="compare-grid">
                      <div class="compare-col">
                        <div class="compare-col-label">PRD 预期</div>
                        <p>${escapeHtml(d.expected || "见预期依据")}</p>
                      </div>
                      <div class="compare-col">
                        <div class="compare-col-label actual">实际表现</div>
                        <p>${escapeHtml(d.actual || "详见证据")}</p>
                      </div>
                    </div>`
                  : ""
              }
              ${shotButtons ? `<div class="shot-strip">${shotButtons}</div>` : ""}
              ${
                d.acceptance.length > 0
                  ? `<p class="defect-acceptance"><strong>修复验收：</strong>${escapeHtml(d.acceptance.join("；"))}</p>`
                  : ""
              }
              ${codeHintHtml}
            </div>`;
          })
          .join("\n");

  const severityFilterHtml =
    defects.length > 1
      ? `<div class="segmented" role="group" aria-label="按严重度筛选缺陷">
          <button type="button" class="segmented-item" data-filter="all" aria-pressed="true">全部 ${defects.length}</button>
          ${p01Count > 0 ? `<button type="button" class="segmented-item" data-filter="P1" aria-pressed="false">P1 · ${p01Count}</button>` : ""}
          ${p2Count > 0 ? `<button type="button" class="segmented-item" data-filter="P2" aria-pressed="false">P2 · ${p2Count}</button>` : ""}
          ${p3Count > 0 ? `<button type="button" class="segmented-item" data-filter="P3" aria-pressed="false">P3 · ${p3Count}</button>` : ""}
        </div>`
      : "";

  const envCleanText = structured?.envIssuesMarkdown
    ? stripDeadLinksAndToolNoise(structured.envIssuesMarkdown)
    : "";
  const envNoticeHtml =
    envCleanText && !/^无[。.]?$/.test(envCleanText)
      ? `<div class="env-notice"><strong>环境与执行说明：</strong>${escapeHtml(envCleanText)}</div>`
      : "";

  // Pending table HTML inside default-collapsed disclosure
  const pendingSectionHtml =
    pendingCount > 0 || (pendingTable && pendingTable.rows.length > 0)
      ? `<details class="disclosure-bar" id="pendingDisclosure">
          <summary>
            <span class="disclosure-summary-main">
              <span class="disclosure-title">另有 ${pendingCount} 项待补验证与未覆盖</span>
              ${pendingBreakdown.length > 0 ? `<span class="disclosure-sub">${escapeHtml(pendingBreakdown.join(" · "))}</span>` : ""}
            </span>
            <span class="disclosure-cue">
              <span class="disclosure-cue-closed">点击展开</span>
              <span class="disclosure-cue-open">收起</span>
            </span>
          </summary>
          <div class="disclosure-content">
            ${
              pendingTable && pendingTable.rows.length > 0
                ? `<div class="table-wrap"><table class="data-table">
                    <thead><tr>${pendingTable.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join("")}</tr></thead>
                    <tbody>${pendingTable.rows
                      .map(
                        (r) =>
                          `<tr>${r
                            .map((cell, idx) =>
                              `<td${idx === 0 ? ' class="mono"' : ""}>${escapeHtml(stripDeadLinksAndToolNoise(cell))}</td>`,
                            )
                            .join("")}</tr>`,
                      )
                      .join("")}</tbody>
                  </table></div>`
                : `<p class="empty-note">共 ${pendingCount} 项尚未完全闭环，详细处理建议见本轮归档清单。</p>`
            }
          </div>
        </details>`
      : "";

  // Coverage Matrix HTML inside default-collapsed disclosure
  const matrixRowsHtml = resolvedMatrix.rows
    .map((r) => {
      const reqs = [
        ...(r.verifiedReqs ?? []),
        ...(r.failedReqs ?? []),
        ...(r.partialReqs ?? []),
      ];
      const uniqueReqs = Array.from(new Set(reqs));
      return `<tr data-status="${escapeHtml(r.normalizedStatus)}">
        <td class="mono">${escapeHtml(r.caseId)}</td>
        <td class="mono">${escapeHtml(uniqueReqs.join(", ") || "-")}</td>
        <td><span class="status-cell ${statusClass(r.normalizedStatus)}">${escapeHtml(r.result)}</span></td>
        <td>${escapeHtml(stripDeadLinksAndToolNoise(r.summary) || "-")}</td>
      </tr>`;
    })
    .join("");

  const dimStripHtml = charterLint
    ? `<p class="dim-summary">清单五维分布：FUNC ${charterLint.dimensionCounts.FUNC} · RULE ${charterLint.dimensionCounts.RULE} · ERR ${charterLint.dimensionCounts.ERR} · VIEW ${charterLint.dimensionCounts.VIEW} · CONS ${charterLint.dimensionCounts.CONS}</p>`
    : "";

  const matrixSectionHtml =
    resolvedMatrix.rows.length > 0
      ? `<details class="disclosure-bar" id="matrixDisclosure">
          <summary>
            <span class="disclosure-summary-main">
              <span class="disclosure-title">详细覆盖与业务场景明细</span>
              <span class="disclosure-sub">共 ${counts.total} 个场景 · 通过 ${counts.pass} · 失败 ${counts.fail}${counts.partial > 0 ? ` · 部分覆盖 ${counts.partial}` : ""}${counts.untested > 0 ? ` · 未执行 ${counts.untested}` : ""}</span>
            </span>
            <span class="disclosure-cue">
              <span class="disclosure-cue-closed">点击展开</span>
              <span class="disclosure-cue-open">收起</span>
            </span>
          </summary>
          <div class="disclosure-content">
            ${dimStripHtml}
            <div class="matrix-toolbar">
              <h3 class="sub-heading">业务场景列表</h3>
              <div class="segmented" role="group" aria-label="按场景状态筛选">
                <button type="button" class="segmented-item" data-case-filter="all" aria-pressed="true">全部</button>
                <button type="button" class="segmented-item" data-case-filter="fail" aria-pressed="false">失败</button>
                <button type="button" class="segmented-item" data-case-filter="pass" aria-pressed="false">通过</button>
                <button type="button" class="segmented-item" data-case-filter="partial" aria-pressed="false">部分覆盖</button>
              </div>
            </div>
            <div class="table-wrap">
              <table class="data-table" id="caseTable">
                <thead><tr><th>场景</th><th>涉及需求</th><th>状态</th><th>结果摘要</th></tr></thead>
                <tbody>${matrixRowsHtml}</tbody>
              </table>
            </div>
          </div>
        </details>`
      : "";

  const crossRoundHtml =
    structured?.crossRoundTable && structured.crossRoundTable.rows.length > 0
      ? `<div class="cross-round-bar"><strong>跨轮变化：</strong>${escapeHtml(
          structured.crossRoundTable.rows
            .map((r) => `${r[0] ?? ""}（${r[1] ?? ""}）`)
            .join(" · "),
        )}</div>`
      : "";

  const shotManifestJson = JSON.stringify(
    embeddedShots.map((s) => ({ id: s.id, caption: s.caption, src: s.dataUri })),
  ).replace(/</g, "\\u003c");

  // Assemble clean HTML without embedded images first to run text sanitizer safely
  const rawTextForSafety = [
    title,
    verdict.headline,
    verdict.reason,
    envDisplay,
    targetVersionDisplay,
    JSON.stringify(defects),
    pendingTable ? JSON.stringify(pendingTable) : "",
    resolvedMatrix.rows.map((r) => `${r.caseId} ${r.summary}`).join("\n"),
  ].join("\n");

  const localPathCleanup = cleanLocalAbsolutePaths(rawTextForSafety);
  const findings = scanTextForSecrets(localPathCleanup.cleaned, "overview.html");

  const buildCleanedHtml = (): string => {
    const htmlRaw = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(title)} · 测试总览</title>
  <style>
    :root {
      --bg: #F4F6F7;
      --surface: #FFFFFF;
      --surface-subtle: #EBEEF0;
      --line: #D8DFE4;
      --line-strong: #B8C4CC;
      --ink: #11181C;
      --ink-2: #46545E;
      --ink-3: #5B6B76;
      --accent: #0B5D63;
      --accent-hover: #08474C;
      --accent-soft: #E6F2F2;
      --pass: #11693B;
      --pass-bg: #EAF6EF;
      --fail: #B42318;
      --fail-bg: #FDF0EE;
      --warn: #9A5B00;
      --warn-bg: #FEF7E6;
      --info: #3A546D;
      --info-bg: #EDF2F7;
      --font-sans: "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", system-ui, -apple-system, sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --text-h: 18px;
      --text-body: 14.5px;
      --text-sm: 13px;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
    }
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0; background: var(--bg); color: var(--ink);
      font-family: var(--font-sans); font-size: var(--text-body); line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    button { font-family: inherit; cursor: pointer; }
    .mono { font-family: var(--font-mono); }
    .page-wrap { max-width: 960px; margin: 0 auto; padding: 32px 24px 64px; }
    .sheet {
      background: var(--surface); border: 1px solid var(--line);
      border-top: 4px solid var(--${verdictTone}); border-radius: 4px; overflow: hidden;
    }
    .masthead { padding: 28px 40px 24px; border-bottom: 1px solid var(--line); }
    .masthead-top { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 16px; }
    .brand { display: inline-flex; align-items: center; gap: 10px; }
    .brand-mark {
      display: inline-flex; align-items: center; justify-content: center;
      width: 26px; height: 26px; border-radius: 3px; background: var(--ink);
      color: #FFFFFF; font-family: var(--font-mono); font-size: 13px; font-weight: 700;
    }
    .brand-wordmark { font-size: 19px; font-weight: 700; letter-spacing: -0.03em; color: var(--ink); }
    .brand-sep { color: var(--line-strong); }
    .brand-doc { font-size: var(--text-body); color: var(--ink-2); }
    .text-action {
      border: none; background: transparent; color: var(--accent);
      font-size: var(--text-sm); font-weight: 600; padding: 6px 10px; border-radius: 4px;
      transition: background-color 180ms var(--ease), color 180ms var(--ease);
    }
    .text-action:hover { background: var(--accent-soft); color: var(--accent-hover); }
    .doc-title { margin: 0 0 10px; font-size: 26px; font-weight: 700; line-height: 1.22; letter-spacing: -0.025em; }
    .doc-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 18px; margin: 0; font-size: var(--text-sm); color: var(--ink-3); }
    .doc-meta code { font-family: var(--font-mono); font-size: var(--text-sm); color: var(--ink-2); overflow-wrap: anywhere; }
    .verdict-band {
      display: grid; grid-template-columns: minmax(0, 1.05fr) minmax(380px, 1fr);
      gap: 28px; padding: 24px 40px; align-items: center;
      background: var(--${verdictTone}-bg); border-bottom: 1px solid var(--line);
    }
    .verdict-copy { padding-left: 16px; border-left: 3px solid var(--${verdictTone}); max-width: 60ch; }
    .verdict-label { margin: 0 0 6px; font-size: var(--text-h); font-weight: 700; color: var(--${verdictTone}); }
    .verdict-reason { margin: 0; font-size: var(--text-body); color: var(--ink); }
    .verdict-metrics {
      display: grid; grid-template-columns: repeat(3, minmax(0, 1fr));
      background: var(--surface); border: 1px solid var(--line); border-radius: 4px;
    }
    .metric-cell { padding: 14px 12px; }
    .metric-cell + .metric-cell { border-left: 1px solid var(--line); }
    .metric-value { font-size: var(--text-h); font-weight: 700; line-height: 1.15; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .metric-value.is-fail { color: var(--fail); }
    .metric-value.is-pass { color: var(--pass); }
    .metric-label { margin-top: 4px; font-size: var(--text-sm); color: var(--ink-3); white-space: nowrap; }
    .metric-sub { margin-top: 2px; font-size: var(--text-sm); color: var(--ink-2); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .cross-round-bar { padding: 12px 40px; background: var(--bg); border-bottom: 1px solid var(--line); font-size: var(--text-sm); color: var(--ink-2); }
    .section { padding: 32px 40px; }
    .section + .section { border-top: 1px solid var(--line); }
    .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
    .section-title { margin: 0; font-size: var(--text-h); font-weight: 600; letter-spacing: -0.015em; }
    .segmented { display: inline-flex; align-items: center; background: var(--surface-subtle); padding: 3px; border-radius: 4px; border: 1px solid var(--line); }
    .segmented-item {
      border: none; background: transparent; color: var(--ink-2); font-size: var(--text-sm);
      font-weight: 500; padding: 5px 12px; border-radius: 3px; font-variant-numeric: tabular-nums;
      transition: background-color 160ms var(--ease), color 160ms var(--ease);
    }
    .segmented-item:hover { color: var(--ink); }
    .segmented-item[aria-pressed="true"] { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(17,24,28,0.08); }
    .zero-defects { padding: 18px 20px; background: var(--pass-bg); border-left: 3px solid var(--pass); color: var(--pass); font-weight: 600; }
    .defect-list { display: flex; flex-direction: column; }
    .defect-entry { padding: 24px 0 24px 18px; border-top: 1px solid var(--line); border-left: 3px solid var(--info); }
    .defect-entry:first-child { padding-top: 4px; border-top: none; }
    .defect-entry[data-severity="P1"] { border-left-color: var(--fail); }
    .defect-entry[data-severity="P2"] { border-left-color: var(--warn); }
    .defect-entry[data-severity="P3"] { border-left-color: var(--info); }
    .defect-entry.hidden { display: none; }
    .defect-header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px 12px; margin-bottom: 6px; }
    .defect-sev { font-size: var(--text-sm); font-weight: 700; }
    .defect-sev.p1 { color: var(--fail); }
    .defect-sev.p2 { color: var(--warn); }
    .defect-sev.p3 { color: var(--info); }
    .defect-id { font-family: var(--font-mono); font-size: var(--text-sm); font-weight: 600; color: var(--ink-2); }
    .defect-title { margin: 0; font-size: var(--text-body); font-weight: 600; color: var(--ink); }
    .defect-meta { margin: 0 0 14px; font-size: var(--text-sm); color: var(--ink-3); }
    .compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 20px; padding: 14px 18px; margin-bottom: 16px; background: var(--bg); border-radius: 4px; }
    .compare-col-label { font-size: var(--text-sm); font-weight: 600; color: var(--ink-2); margin-bottom: 4px; }
    .compare-col-label.actual { color: var(--fail); }
    .compare-col p { margin: 0; font-size: var(--text-body); max-width: 60ch; }
    .shot-strip { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .shot-thumb {
      display: block; width: 100%; padding: 0; border: 1px solid var(--line); border-radius: 4px;
      background: var(--surface); text-align: left; overflow: hidden;
      transition: border-color 180ms var(--ease), transform 180ms var(--ease);
    }
    .shot-thumb:hover { border-color: var(--accent); transform: translateY(-1px); }
    .shot-thumb-media { display: block; width: 100%; aspect-ratio: 16 / 10; background: var(--surface-subtle); overflow: hidden; }
    .shot-thumb-media img { display: block; width: 100%; height: 100%; object-fit: cover; }
    .shot-thumb-caption { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; font-size: var(--text-sm); color: var(--ink-2); border-top: 1px solid var(--line); }
    .shot-thumb-zoom { color: var(--accent); font-weight: 600; flex-shrink: 0; }
    .defect-acceptance { margin: 0; font-size: var(--text-body); color: var(--ink-2); max-width: 65ch; }
    .defect-acceptance strong { color: var(--ink); font-weight: 600; }
    .inline-disclosure { margin-top: 12px; }
    .inline-disclosure summary { font-size: var(--text-sm); font-weight: 600; color: var(--accent); cursor: pointer; list-style: none; display: inline-flex; align-items: center; gap: 6px; }
    .inline-disclosure summary::-webkit-details-marker { display: none; }
    .inline-disclosure summary::before { content: "▸"; display: inline-block; transition: transform 180ms var(--ease); }
    .inline-disclosure[open] summary::before { transform: rotate(90deg); }
    .inline-disclosure-body { margin-top: 8px; padding: 12px 14px; background: var(--bg); border-radius: 4px; font-size: var(--text-sm); color: var(--ink-2); }
    .env-notice { margin-top: 20px; padding: 12px 14px; background: var(--warn-bg); border-left: 3px solid var(--warn); font-size: var(--text-sm); color: var(--ink); }
    .disclosure-bar { border-top: 1px solid var(--line); }
    .disclosure-bar summary {
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      padding: 20px 40px; background: var(--surface); cursor: pointer; list-style: none;
      transition: background-color 180ms var(--ease);
    }
    .disclosure-bar summary::-webkit-details-marker { display: none; }
    .disclosure-bar summary:hover { background: var(--bg); }
    .disclosure-summary-main { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 14px; }
    .disclosure-title { font-size: var(--text-body); font-weight: 600; color: var(--ink); }
    .disclosure-sub { font-size: var(--text-sm); color: var(--ink-3); font-variant-numeric: tabular-nums; }
    .disclosure-cue { font-size: var(--text-sm); font-weight: 600; color: var(--accent); flex-shrink: 0; }
    .disclosure-bar[open] .disclosure-cue-closed { display: none; }
    .disclosure-bar:not([open]) .disclosure-cue-open { display: none; }
    .disclosure-content { padding: 0 40px 32px; background: var(--surface); }
    .dim-summary { margin: 0 0 16px; font-size: var(--text-sm); color: var(--ink-3); font-variant-numeric: tabular-nums; }
    .table-wrap { width: 100%; overflow-x: auto; }
    table.data-table { width: 100%; border-collapse: collapse; font-size: var(--text-body); }
    table.data-table th { text-align: left; padding: 10px 12px; font-size: var(--text-sm); font-weight: 600; color: var(--ink-2); background: var(--surface-subtle); border-bottom: 1px solid var(--line-strong); white-space: nowrap; }
    table.data-table td { padding: 12px; border-bottom: 1px solid var(--line); vertical-align: top; color: var(--ink); }
    .status-cell { font-size: var(--text-sm); font-weight: 600; white-space: nowrap; }
    .status-cell.pass { color: var(--pass); }
    .status-cell.fail { color: var(--fail); }
    .status-cell.partial { color: var(--warn); }
    .status-cell.untested { color: var(--info); }
    .matrix-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin: 16px 0 12px; }
    .sub-heading { margin: 0; font-size: var(--text-body); font-weight: 600; }
    .empty-note { margin: 0; font-size: var(--text-sm); color: var(--ink-3); }
    .doc-footer { padding: 18px 40px; border-top: 1px solid var(--line); background: var(--bg); font-size: var(--text-sm); color: var(--ink-3); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 20px; }
    .lightbox { position: fixed; inset: 0; z-index: 1000; background: rgba(17,24,28,0.82); display: none; align-items: center; justify-content: center; padding: 24px; }
    .lightbox.open { display: flex; }
    .lightbox-panel { width: min(960px, 100%); background: var(--surface); border-radius: 6px; overflow: hidden; border: 1px solid var(--line-strong); }
    .lightbox-bar { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--line); }
    .lightbox-caption { font-size: var(--text-body); font-weight: 600; }
    .lightbox-controls { display: inline-flex; align-items: center; gap: 8px; }
    .lightbox-stage { padding: 20px; background: var(--bg); display: flex; justify-content: center; }
    .lightbox-stage img { max-width: 100%; max-height: 74vh; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
    @media (max-width: 768px) {
      .page-wrap { padding: 0; }
      .sheet { border-left: none; border-right: none; border-radius: 0; }
      .masthead, .verdict-band, .section, .doc-footer, .cross-round-bar { padding-left: 18px; padding-right: 18px; }
      .disclosure-bar summary { padding: 18px; }
      .disclosure-content { padding: 0 18px 24px; }
      .doc-title { font-size: 22px; }
      .verdict-band { grid-template-columns: 1fr; gap: 20px; }
      .verdict-metrics { grid-template-columns: 1fr; }
      .metric-cell + .metric-cell { border-left: none; border-top: 1px solid var(--line); }
      .compare-grid, .shot-strip { grid-template-columns: 1fr; }
    }
    @media print {
      body { background: #FFFFFF; }
      .page-wrap { max-width: none; padding: 0; }
      .sheet { border: none; border-top: 3px solid var(--${verdictTone}); }
      .text-action, .segmented, .shot-thumb-zoom, .lightbox { display: none !important; }
      .defect-entry { break-inside: avoid; }
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition-duration: 0.01ms !important; animation-duration: 0.01ms !important; }
    }
  </style>
</head>
<body>
  <div class="page-wrap">
    <article class="sheet">
      <header class="masthead">
        <div class="masthead-top">
          <div class="brand">
            <span class="brand-mark">ST</span>
            <span class="brand-wordmark">selftest</span>
            <span class="brand-sep">/</span>
            <span class="brand-doc">测试总览</span>
          </div>
          <button type="button" class="text-action" onclick="window.print()">打印 / 存 PDF</button>
        </div>
        <h1 class="doc-title">${escapeHtml(title)}</h1>
        <p class="doc-meta">
          <span>测试日期：${escapeHtml(testDate)}</span>
          ${envDisplay ? `<span>测试环境：<code>${escapeHtml(envDisplay)}</code></span>` : ""}
          ${targetVersionDisplay ? `<span>被测版本：<code>${escapeHtml(targetVersionDisplay)}</code></span>` : ""}
        </p>
      </header>

      <section class="verdict-band" aria-label="测试结论">
        <div class="verdict-copy">
          <h2 class="verdict-label">${escapeHtml(verdict.headline)}</h2>
          <p class="verdict-reason">${escapeHtml(verdict.reason)}</p>
        </div>
        <div class="verdict-metrics">
          <div class="metric-cell">
            <div class="metric-value">${reqTotal > 0 ? `${reqCompleted} / ${reqTotal}` : `${counts.pass + counts.fail} / ${counts.total}`}</div>
            <div class="metric-label">${reqTotal > 0 ? "需求完整验证" : "场景已验证"}</div>
            <div class="metric-sub">${reqTotal > 0 ? `通过 ${reqPassed} / 失败 ${reqFailed}` : `通过 ${counts.pass} / 失败 ${counts.fail}`}</div>
          </div>
          <div class="metric-cell">
            <div class="metric-value">${coreClosed} / ${coreTotal}</div>
            <div class="metric-label">核心场景闭环</div>
            <div class="metric-sub">通过 ${corePassed} / 失败 ${coreFailed}</div>
          </div>
          <div class="metric-cell">
            <div class="metric-value ${defects.length > 0 ? "is-fail" : "is-pass"}">${defects.length}</div>
            <div class="metric-label">独立产品缺陷</div>
            <div class="metric-sub">${defectSubParts.length > 0 ? defectSubParts.join(" · ") : "无活跃缺陷"}</div>
          </div>
        </div>
      </section>
      ${crossRoundHtml}

      <section class="section" aria-label="发现的问题">
        <div class="section-head">
          <h2 class="section-title">发现的问题</h2>
          ${severityFilterHtml}
        </div>
        <div class="defect-list" id="defectList">
          ${defectEntriesHtml}
        </div>
        ${envNoticeHtml}
      </section>

      ${pendingSectionHtml}
      ${matrixSectionHtml}

      <footer class="doc-footer">
        <span>基于 PRD 与已确认业务预期执行黑盒自测，未修改业务源码。</span>
        <span>单文件离线报告 · 支持浏览器直接打印为 PDF</span>
      </footer>
    </article>
  </div>

  <div class="lightbox" id="lightbox" role="dialog" aria-modal="true" aria-label="截图放大预览">
    <div class="lightbox-panel">
      <div class="lightbox-bar">
        <span class="lightbox-caption" id="lightboxCaption"></span>
        <div class="lightbox-controls">
          <button type="button" class="text-action" id="lbPrev">上一张</button>
          <button type="button" class="text-action" id="lbNext">下一张</button>
          <button type="button" class="text-action" id="lbClose">关闭 (Esc)</button>
        </div>
      </div>
      <div class="lightbox-stage" id="lightboxStage"></div>
    </div>
  </div>

  <script>
    const SHOTS = ${shotManifestJson};
    let activeIdx = 0;
    document.querySelectorAll("[data-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const filter = btn.getAttribute("data-filter");
        document.querySelectorAll("[data-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
        document.querySelectorAll(".defect-entry").forEach((entry) => {
          entry.classList.toggle("hidden", filter !== "all" && entry.getAttribute("data-severity") !== filter);
        });
      });
    });
    document.querySelectorAll("[data-case-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const filter = btn.getAttribute("data-case-filter");
        document.querySelectorAll("[data-case-filter]").forEach((b) => b.setAttribute("aria-pressed", String(b === btn)));
        document.querySelectorAll("#caseTable tbody tr").forEach((row) => {
          row.style.display = filter === "all" || row.getAttribute("data-status") === filter ? "" : "none";
        });
      });
    });
    const lb = document.getElementById("lightbox");
    const lbCap = document.getElementById("lightboxCaption");
    const lbStage = document.getElementById("lightboxStage");
    function showShot(idx) {
      if (!SHOTS.length) return;
      activeIdx = (idx + SHOTS.length) % SHOTS.length;
      const item = SHOTS[activeIdx];
      lbCap.textContent = item.caption;
      lbStage.innerHTML = "";
      const img = document.createElement("img");
      img.src = item.src;
      img.alt = item.caption;
      lbStage.appendChild(img);
      lb.classList.add("open");
    }
    document.querySelectorAll(".shot-thumb").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-shot");
        const idx = SHOTS.findIndex((s) => s.id === id);
        if (idx >= 0) showShot(idx);
      });
    });
    document.getElementById("lbPrev").addEventListener("click", () => showShot(activeIdx - 1));
    document.getElementById("lbNext").addEventListener("click", () => showShot(activeIdx + 1));
    document.getElementById("lbClose").addEventListener("click", () => lb.classList.remove("open"));
    lb.addEventListener("click", (e) => { if (e.target === lb) lb.classList.remove("open"); });
    document.addEventListener("keydown", (e) => {
      if (!lb.classList.contains("open")) return;
      if (e.key === "Escape") lb.classList.remove("open");
      if (e.key === "ArrowLeft") showShot(activeIdx - 1);
      if (e.key === "ArrowRight") showShot(activeIdx + 1);
    });
  </script>
</body>
</html>`;
    return cleanLocalAbsolutePaths(htmlRaw).cleaned;
  };

  const safetyOk = findings.length === 0 && blockedReasons.length === 0;
  const safety: OverviewExportSafety = {
    ok: safetyOk,
    imageFiles,
    cleanedLocalPaths: localPathCleanup.replacedCount,
    findings,
    blockedReasons,
  };

  if (!safetyOk && params.failOnSafetyError !== false) {
    const details = [
      ...blockedReasons,
      ...findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.snippet}`),
    ];
    throw new CliError(
      `外发安全门禁拦截（发现未脱敏内容或非法路径），已终止导出：\n- ${details.join("\n- ")}`,
      2,
    );
  }

  const html = safetyOk ? buildCleanedHtml() : "";

  // Concise IM / Feishu Group Summary Text
  const textLines: string[] = [
    `【测试总览】${title}（${testDate}）`,
    `结论：${verdict.headline}${verdict.reason ? `（${verdict.reason.slice(0, 120)}）` : ""}`,
    reqTotal > 0
      ? `覆盖：需求完整验证 ${reqCompleted}/${reqTotal}（通过 ${reqPassed} / 失败 ${reqFailed}）${reqPartial > 0 ? `，部分验证 ${reqPartial}` : ""}；核心场景闭环 ${coreClosed}/${coreTotal}`
      : `覆盖：业务场景通过 ${counts.pass}/${counts.total}，失败 ${counts.fail}`,
  ];
  if (defects.length > 0) {
    textLines.push(`缺陷（共 ${defects.length} 个）：`);
    const topDefects = defects.slice(0, 5);
    for (const d of topDefects) {
      textLines.push(`- [${d.severity}] ${d.id} ${d.title}`);
    }
    if (defects.length > topDefects.length) {
      textLines.push(`- 另有 ${defects.length - topDefects.length} 个缺陷（详见附件）`);
    }
  } else {
    textLines.push("缺陷：本轮未发现产品缺陷");
  }
  if (pendingCount > 0) {
    textLines.push(
      `待补：另有 ${pendingCount} 项待补验证与未覆盖（${pendingBreakdown.join("、")}，详见附件折叠区）`,
    );
  }

  return {
    fileName: `测试总览-${safeFileSlug(title)}.html`,
    title,
    recommendation: verdict.recommendation,
    verdictHeadline: verdict.headline,
    verdictReason: verdict.reason,
    html,
    textSummary: textLines.join("\n"),
    estimatedHtmlBytes: Buffer.byteLength(html, "utf8"),
    defectCount: defects.length,
    pendingCount,
    imageCount: embeddedShots.length,
    safety,
  };
}
