import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  loadCaseResultsFile,
  normalizeCanonicalCaseStatus,
  parseEvidenceSpecs,
  type StoredCaseResult,
  upsertCaseResult,
} from "../core/case-store.js";
import { lintCharterMarkdown } from "../core/charter-linter.js";
import { loadConfig, resolveEffectiveRepoMode } from "../core/config.js";
import { coverageText, reviewCore } from "../core/core-coverage.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import {
  computeRoundPace,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import {
  computeCoverageCounts,
  groupPending,
  resolveCoverageMatrix,
} from "../ui-server/report-parser.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

function splitCsvIds(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .split(/[、,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s && !/^[-—]+$/.test(s));
  return cleaned;
}

export function runRecordCaseCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  id: string;
  title?: string;
  layer?: string;
  status: string;
  source?: string;
  verifiedReqs?: string;
  passedReqs?: string;
  failedReqs?: string;
  partialReqs?: string;
  summary?: string;
  evidence?: string[];
  reason?: string;
  owner?: string;
  next?: string;
  done?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  if (!runFile.rounds.some((r) => r.round === params.round)) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  const status = normalizeCanonicalCaseStatus(params.status);
  const hasAnyFollowUp = Boolean(
    params.reason || params.owner || params.next || params.done,
  );
  if (
    hasAnyFollowUp &&
    (!params.reason?.trim() ||
      !params.owner?.trim() ||
      !params.next?.trim() ||
      !params.done?.trim())
  ) {
    throw new CliError(
      "Follow-up action requires all 4 fields: --reason, --owner, --next, and --done.",
      2,
    );
  }

  const mergedVerified =
    params.verifiedReqs !== undefined || params.passedReqs !== undefined
      ? [
          ...new Set([
            ...(splitCsvIds(params.verifiedReqs) ?? []),
            ...(splitCsvIds(params.passedReqs) ?? []),
          ]),
        ]
      : undefined;

  const item: StoredCaseResult = {
    id: params.id.trim(),
    ...(params.title?.trim() ? { title: params.title.trim() } : {}),
    ...(params.layer?.trim() ? { layer: params.layer.trim() } : {}),
    status,
    ...(params.source?.trim() ? { expectationSource: params.source.trim() } : {}),
    ...(mergedVerified !== undefined ? { verifiedReqs: mergedVerified } : {}),
    ...(params.failedReqs !== undefined
      ? { failedReqs: splitCsvIds(params.failedReqs) ?? [] }
      : {}),
    ...(params.partialReqs !== undefined
      ? { partialReqs: splitCsvIds(params.partialReqs) ?? [] }
      : {}),
    actualAndGaps: (params.summary ?? "").trim(),
    evidence: parseEvidenceSpecs(params.evidence ?? [], params.round, runDir),
    ...(hasAnyFollowUp
      ? {
          followUp: {
            reason: params.reason!.trim(),
            owner: params.owner!.trim(),
            next: params.next!.trim(),
            done: params.done!.trim(),
          },
        }
      : {}),
  };

  const saved = upsertCaseResult(runDir, params.round, item);
  const review = reviewCore(runDir, params.round);

  return {
    runId: runFile.runId,
    round: params.round,
    filePath: saved.filePath,
    replaced: saved.replaced,
    totalRecordedCases: saved.file.cases.length,
    item,
    coreCoverage: review.coreCoverage,
    reqCoverage: review.reqCoverage,
  };
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "—";
}

function extractTitleFromCharter(charterMd: string | null, fallback: string): string {
  if (!charterMd) return fallback;
  const heading = charterMd.split(/\r?\n/).find((l) => l.startsWith("# "));
  if (!heading) return fallback;
  return (
    heading
      .replace(/^#\s*/, "")
      .replace(/^(?:产品验收)?自测清单[：:]\s*/, "")
      .trim() || fallback
  );
}

export interface ReportRenderResult {
  runId: string;
  round: string;
  reportPath: string;
  detailsPath: string;
  written: string[];
  skipped: string[];
  reportMarkdown: string;
  detailsMarkdown: string;
  stats: {
    totalCases: number;
    counts: ReturnType<typeof computeCoverageCounts>;
    dbTables: number;
    dbRows: number;
    unregisteredRows: number;
    reqCoverageText: string;
  };
}

export function reportRenderCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  write?: boolean;
  force?: boolean;
}): ReportRenderResult {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  const charterPath = join(runDir, "charter.md");
  const charterMd = existsSync(charterPath)
    ? readFileSync(charterPath, "utf8")
    : null;
  const charterLint = charterMd ? lintCharterMarkdown(charterMd) : undefined;
  const title = extractTitleFromCharter(charterMd, runFile.slug ?? runFile.runId);
  const repoMode = resolveEffectiveRepoMode(loaded);

  const stored = loadCaseResultsFile(runDir, params.round);
  const reportPath = join(runDir, `report-${params.round}.md`);
  const detailsPath = join(runDir, `details-${params.round}.md`);
  const resolved = resolveCoverageMatrix({
    runDir,
    roundName: params.round,
    detailsMarkdown: existsSync(detailsPath)
      ? readFileSync(detailsPath, "utf8")
      : null,
    reportMarkdown: existsSync(reportPath)
      ? readFileSync(reportPath, "utf8")
      : null,
  });

  const counts = resolved.counts;
  const review = reviewCore(runDir, params.round, reportPath);
  const reqCov = review.reqCoverage;
  const reqCoverageLine = coverageText(reqCov);

  // Step log & timing metrics
  const steps = readStepLog(runDir, params.round);
  const stepSummary = steps.length > 0 ? summarizeStepLog(steps) : null;
  const pace =
    steps.length > 0
      ? computeRoundPace(steps, { live: roundObj.status === "open" })
      : null;

  // DB records for this round
  const roundRecords = runFile.records.filter((r) => r.round === params.round);
  const roundUnregistered = runFile.unregistered.filter(
    (u) => u.round === params.round,
  );
  const recordsByTable = new Map<string, string[]>();
  for (const rec of roundRecords) {
    const list = recordsByTable.get(rec.table) ?? [];
    list.push(rec.id);
    recordsByTable.set(rec.table, list);
  }

  // --- 1. Build details-R<n>.md ---
  const storedById = new Map(stored.cases.map((c) => [c.id, c]));
  const matrixRowsMd =
    resolved.rows.length > 0
      ? resolved.rows.map((row) => {
          const shortId = row.caseId.split(/\s+/)[0]!;
          const sc = storedById.get(shortId);
          const mappedReqs =
            (sc?.mappedReqs?.length
              ? sc.mappedReqs
              : charterLint?.caseReqs?.[shortId]) ?? [];
          const dims = sc?.dimensions ?? [];
          const verified = row.verifiedReqs ?? sc?.verifiedReqs ?? [];
          const failed = row.failedReqs ?? sc?.failedReqs ?? [];
          const partial = row.partialReqs ?? sc?.partialReqs ?? [];
          const evLinks =
            row.evidenceLinks.length > 0
              ? row.evidenceLinks
                  .map((e) => `[${e.label}](${e.target})`)
                  .join("、")
              : "—";
          return `| ${escapeCell(row.caseId)} | ${escapeCell(mappedReqs.join("、"))} | ${escapeCell(dims.join(", "))} | ${escapeCell(row.expectationSource ?? sc?.expectationSource ?? "")} | ${escapeCell(row.result)} | ${escapeCell(row.summary)} | ${escapeCell(verified.join("、"))} | ${escapeCell(failed.join("、"))} | ${escapeCell(partial.join("、"))} | ${evLinks} |`;
        })
      : ["| — | — | — | — | 未执行 | 尚未通过 `selftest run case` 录入场景结果 | — | — | — | — |"];

  const dbTableRowsMd =
    recordsByTable.size > 0
      ? Array.from(recordsByTable.entries()).map(
          ([table, ids]) =>
            `| ${escapeCell(table)} | ${ids.length} | ${escapeCell(ids.join(", "))} |`,
        )
      : ["| — | 0 | 无 |"];

  const timingSummaryLine = pace
    ? pace.segments.length > 1
      ? `共 ${pace.segments.length} 段执行（当前段目标 ${pace.targetMin} 分钟）｜ 累计有效执行 ${(pace.totalActiveSec / 60).toFixed(1)} 分钟（${pace.segments.map((s) => `段${s.index} ${(s.elapsedSec / 60).toFixed(1)}m`).join(" + ")}；段间等待 ${(pace.interSegmentWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
      : `目标 ${pace.targetMin} 分钟 ｜ 确认后墙钟 ${(pace.rawElapsedSec / 60).toFixed(1)} 分钟 ｜ 有效执行 ${(pace.elapsedSec / 60).toFixed(1)} 分钟（扣除外部等待 ${(pace.externalWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
    : "未采集步骤日志（step-log 不存在）";

  const detailsMarkdown = [
    `# 执行明细：${title} · ${params.round}`,
    "",
    `> 主报告见 [report-${params.round}.md](report-${params.round}.md) ｜ 自测清单见 [charter.md](charter.md) ｜ \`runId=${runFile.runId}\``,
    "",
    "## 1. 完整覆盖矩阵（按业务场景与需求点）",
    "",
    "> 本表由 `selftest report render` 基于 `case-results-" +
      params.round +
      ".json` 与 `charter.md` 确定性生成；处理动作见主报告 [待补验证](report-" +
      params.round +
      ".md#3-待补验证)。",
    "",
    "| 场景 / 用例 | 对应需求点 | 维度标签 | 预期来源（PRD / EXP） | 结果 | 已验证断言与剩余缺口 | 完整通过REQ | 失败REQ | 部分验证REQ | 证据 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...matrixRowsMd,
    "",
    "## 2. 接口与数据对账明细",
    "",
    "<!-- selftest:narrative:api-db -->",
    "- <按需补充关键接口入参、响应要点与只读 SQL 核对>",
    "",
    "## 3. UI 与页面展示（VIEW）明细",
    "",
    "<!-- selftest:narrative:ui-view -->",
    "- <按需补充页面交互、控制台健康度与双视口截图观察；主观观感归入探索发现>",
    "",
    "## 4. 数据明细与执行过程记录",
    "",
    "### 4.1 已登记数据库记录明细",
    "| 表 | 行数 | 精确 ID |",
    "| --- | --- | --- |",
    ...dbTableRowsMd,
    "",
    ...(roundUnregistered.length > 0
      ? [
          "### 4.2 未登记 / 共享副作用记录",
          ...roundUnregistered.map(
            (u) => `- \`${u.table}\`（${u.case} / ${u.createdBy}）：${u.reason}`,
          ),
          "",
        ]
      : []),
    "### 4.3 指标口径",
    `- ${timingSummaryLine}`,
    "",
  ].join("\n");

  // --- 2. Build report-R<n>.md ---
  const reqSummaryDetail = (() => {
    if (!reqCov) return "未在 charter.md 检测到 REQ 列表";
    const active = reqCov.verified ?? reqCov.validVerified;
    const passedIds = active?.passedIds ?? active?.ids ?? [];
    const failedIds = active?.failedIds ?? [];
    const partialIds = active?.partialIds ?? [];
    const coveredSet = new Set([...passedIds, ...failedIds, ...partialIds]);
    const allDefined = charterLint
      ? [...charterLint.coveredReqs, ...charterLint.uncoveredReqs]
      : [];
    const unverifiedIds = allDefined.filter((id) => !coveredSet.has(id));
    const parts = [
      reqCoverageLine,
      passedIds.length > 0 ? `完整通过：${passedIds.join("、")}` : "完整通过：无",
      failedIds.length > 0 ? `已证实失败：${failedIds.join("、")}` : "",
      partialIds.length > 0 ? `部分验证：${partialIds.join("、")}` : "",
      unverifiedIds.length > 0 ? `未覆盖：${unverifiedIds.join("、")}` : "",
    ].filter(Boolean);
    return parts.join("；");
  })();

  const coreLine = review.coreCoverage
    ? `核心场景 ${review.coreCoverage.total} 项（通过 ${review.coreCoverage.passed} / 失败 ${review.coreCoverage.failed} / 部分覆盖 ${review.coreCoverage.partial} / 未闭环 ${review.coreCoverage.unfinished.length}）`
    : "未定义核心执行组";

  // Build grouped pending actions table from stored followUp objects
  const rawFollowUpRows: string[][] = [];
  for (const c of stored.cases) {
    if (!["部分覆盖", "阻塞", "未执行", "待确认"].includes(c.status)) continue;
    if (c.followUp) {
      rawFollowUpRows.push([
        c.id,
        c.followUp.reason,
        c.followUp.owner,
        c.followUp.next,
        c.followUp.done,
      ]);
    } else {
      rawFollowUpRows.push([
        c.id,
        "<待补充缺口原因>",
        "<待指定负责人>",
        "<待补充下一步操作>",
        "<待补充验收标准>",
      ]);
    }
  }
  const pendingHeaders = ["关联用例", "原因", "建议负责人", "下一步", "验收标准"];
  const groupedPending =
    rawFollowUpRows.length > 0
      ? groupPending({ headers: pendingHeaders, rows: rawFollowUpRows })
      : { headers: pendingHeaders, rows: [] };

  const pendingTableMd =
    groupedPending.rows.length > 0
      ? [
          `| ${groupedPending.headers.join(" | ")} |`,
          `| ${groupedPending.headers.map(() => "---").join(" | ")} |`,
          ...groupedPending.rows.map(
            (r) => `| ${r.map((cell) => escapeCell(cell)).join(" | ")} |`,
          ),
        ]
      : ["暂无待补验证项。"];

  const cleanupFile = roundObj.cleanup.sqlFile ?? `cleanup-${params.round}.sql`;

  const reportMarkdown = [
    `# 自测报告：${title} · ${params.round}`,
    "",
    "<!-- selftest:status:start -->",
    `> **最新状态摘要（${params.round}，自动维护；历史正文保留不覆盖）**`,
    "> - **当前状态**：首次执行报告，暂无后续更正。",
    "<!-- selftest:status:end -->",
    "",
    `> **元信息**：\`runId=${runFile.runId}\` ｜ 轮次 \`${params.round}\` ｜ 仓库模式 \`${repoMode}\` ｜ 分支/提交 \`${runFile.branch}\` (\`${roundObj.commit}\`) ｜ 环境 \`${runFile.env}\` ｜ 驱动 \`${roundObj.browserDriver ?? "none"}\` ｜ 清单 [charter.md](charter.md) ｜ 完整明细 [details-${params.round}.md](details-${params.round}.md)`,
    "",
    "## 1. 结论摘要",
    "",
    "<!-- selftest:narrative:verdict -->",
    `- **提测建议**：**${counts.fail > 0 ? "不建议提测" : review.coreCoverage?.unfinished.length ? "有风险提测" : "可提测"}**（请结合缺陷严重度与未覆盖风险复核）`,
    "- **直接理由**：<请用 1–2 句写明产品级因果判断>",
    `- **需求点覆盖**：${reqSummaryDetail}`,
    `- **场景统计（六态）**：共 ${counts.total} 项（通过 ${counts.pass} / 失败 ${counts.fail} / 部分覆盖 ${counts.partial} / 阻塞 ${counts.blocked} / 未执行 ${counts.untested} / 待确认 ${counts.pending}）；${coreLine}`,
    `- **执行时间与步数**：${timingSummaryLine}`,
    `- **已有单测（可选）**：${loaded.config.backend.run_unit_tests ? "已启用（请填写单测结果）" : "未启用（`backend.run_unit_tests: false`，默认跳过）"}`,
    "",
    "## 2. 待处理问题（产品视角）",
    "",
    "<!-- selftest:narrative:defects -->",
    counts.fail > 0
      ? "<存在失败场景，请在此按产品短卡片格式逐项列出独立缺陷 [BUG-01] 及核心证据链接>"
      : "本轮无已证实违反 PRD / 已确认预期的独立产品缺陷。",
    "",
    "## 3. 待补验证",
    "",
    ...pendingTableMd,
    "",
    "## 4. 产品维度覆盖摘要",
    "",
    charterLint
      ? `- 清单维度分布：\`FUNC\` ${charterLint.dimensionCounts.FUNC} ｜ \`RULE\` ${charterLint.dimensionCounts.RULE} ｜ \`ERR\` ${charterLint.dimensionCounts.ERR} ｜ \`VIEW\` ${charterLint.dimensionCounts.VIEW} ｜ \`CONS\` ${charterLint.dimensionCounts.CONS}`
      : "- 详见执行明细。",
    "",
    "## 5. 数据清理与附件索引",
    "",
    `- **数据库登记**：共 ${recordsByTable.size} 张表 ${roundRecords.length} 行，未登记/共享副作用 ${roundUnregistered.length} 条；清理脚本 [${cleanupFile}](${cleanupFile})（精确 \`WHERE id IN\`，**仅生成、未执行**；人工核对行数执行后运行 \`selftest cleanup mark-cleaned --run ${runFile.runId} --round ${params.round}\`）`,
    ...(roundUnregistered.length > 0
      ? roundUnregistered.map(
          (u) => `  - 共享/未登记：\`${u.table}\`（${u.case}）— ${u.reason}`,
        )
      : []),
    `- **附件索引**：[执行明细](details-${params.round}.md) · [自测清单](charter.md) · [结构化结果](case-results-${params.round}.json) · [清理SQL](${cleanupFile}) · [DB账本](run.json)`,
    "",
    "> 范围说明：本报告数据摘要段由 `selftest report render` 确定性生成；阶段 0–4 未修改业务源码与已有单测；未执行数据库清理。",
    "",
  ].join("\n");

  const written: string[] = [];
  const skipped: string[] = [];
  if (params.write) {
    if (!existsSync(detailsPath) || params.force) {
      atomicWriteFile(detailsPath, detailsMarkdown);
      written.push(detailsPath);
    } else {
      skipped.push(detailsPath);
    }
    if (!existsSync(reportPath) || params.force) {
      atomicWriteFile(reportPath, reportMarkdown);
      written.push(reportPath);
    } else {
      skipped.push(reportPath);
    }
  }

  return {
    runId: runFile.runId,
    round: params.round,
    reportPath,
    detailsPath,
    written,
    skipped,
    reportMarkdown,
    detailsMarkdown,
    stats: {
      totalCases: counts.total,
      counts,
      dbTables: recordsByTable.size,
      dbRows: roundRecords.length,
      unregisteredRows: roundUnregistered.length,
      reqCoverageText: reqCoverageLine,
    },
  };
}
