import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reviewCore } from "./core-coverage.js";
import type { DefectSeverity } from "./defect-store.js";
import { businessText } from "./export-text.js";
import {
  deliveryStamp,
  validatedEvidence,
  withExportDelivery,
  type ExportDelivery,
  type ExportRequest,
} from "./export-delivery.js";
import { loadRunFile } from "./run-store.js";
import {
  detectLocalAbsolutePaths,
  scanTextForSecrets,
  type SanitizeFinding,
} from "./sanitizer.js";
import { blockedRetestNote, decideRound, type Recommendation } from "./round-decision.js";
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
  delivery: ExportDelivery;
  fileName: string;
  title: string;
  recommendation: Recommendation;
  verdictHeadline: string;
  verdictReason: string;
  verifiedScope?: string;
  html: string;
  textSummary: string;
  estimatedHtmlBytes: number;
  defectCount: number;
  pendingCount: number;
  imageCount: number;
  safety: OverviewExportSafety;
}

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

interface OverviewExportParams extends ExportRequest {
  images?: OverviewImageMode;
  failOnSafetyError?: boolean;
}

export function buildOverviewExport(params: OverviewExportParams): OverviewExportResult {
  return withExportDelivery(params, delivery => renderOverviewExport(params, delivery));
}

export function renderOverviewExport(params: OverviewExportParams, delivery: ExportDelivery): OverviewExportResult {
  const stamp = deliveryStamp(delivery);
  const runFile = loadRunFile(params.runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${runFile.runId}.`, 2);
  }

  const review = reviewCore(params.runDir, params.round);
  const verdict = decideRound({ round: roundObj, review });
  const verdictTone = verdict.recommendation === "pass" ? "pass"
    : verdict.recommendation === "block" ? "fail" : "warn";
  const blockedReasons: string[] = [];
  const imageFiles: string[] = [];
  let imageCount = 0;

  // Select business fields before rendering either format. Never share hand-written
  // notes, report prose, raw coverage rows, logs, code hints or review identities.
  const selected: string[] = [];
  const field = (raw = "") => {
    const text = businessText(raw);
    selected.push(raw);
    if (text !== raw) selected.push(text);
    return text;
  };
  const title = field(extractTitle(params.runDir, runFile.slug ?? "")) || "业务自测";
  const testDate = roundObj.startedAt.slice(0, 10);
  const verdictReason = field(verdict.businessReason) || "请结合本轮业务验证结果判断";
  const verifiedScope = field(verdict.verifiedScope) || undefined;
  const uncarded = verdict.uncardedFailures;
  const failureNotice = uncarded.length && !verdictReason.includes("待归并为缺陷")
    ? `另有 ${uncarded.length} 项场景实测失败，待归并为缺陷` : "";

  const defects = [...verdict.activeDefects].sort((a, b) => a.severity.localeCompare(b.severity)).map(active => {
    const source = review.defects.find(d => d.id === active.id)!;
    const id = field(active.id);
    const shots: Array<{ label: string; src: string }> = [];
    if (params.images !== "none") {
      for (const ev of source.evidence) {
        if (ev.kind !== "screenshot") continue;
        const image = validatedEvidence(params.runDir, params.round, ev.path, ev.kind);
        if ("error" in image) {
          blockedReasons.push(image.error);
          continue;
        }
        const label = field(ev.label) || "问题截图";
        shots.push({ label, src: `data:${image.mime};base64,${image.bytes.toString("base64")}` });
        imageCount++;
        if (!imageFiles.includes(ev.path)) imageFiles.push(ev.path);
      }
    }
    const retest = active.blockedBranches.length
      ? field(blockedRetestNote(active)) || "修复后复测受阻分支" : "";
    return {
      id, severity: active.severity, title: field(active.title) || "待处理问题",
      impact: field(source.impact), expected: field(source.expected), actual: field(source.actual),
      preconditions: field(source.repro.preconditions), steps: source.repro.steps.map(field).filter(Boolean),
      acceptance: source.acceptance.map(field).filter(Boolean), retest, shots,
    };
  });

  const risks = verdict.coreRisks.map(risk => {
    const behavior = [...new Set(risk.branches.map(b => field(b.behavior)).filter(Boolean))].join("、");
    return { behavior: behavior || "核心路径", reason: field(risk.reason), next: field(risk.next) };
  });
  const pendingCount = risks.length;

  const toCheck = selected.join("\n");
  const findings = scanTextForSecrets(toCheck, "overview.html");
  const safety: OverviewExportSafety = {
    ok: !findings.length && !blockedReasons.length,
    imageFiles, cleanedLocalPaths: detectLocalAbsolutePaths(toCheck).length, findings, blockedReasons,
  };
  if (!safety.ok && params.failOnSafetyError !== false) {
    const details = [
      ...blockedReasons,
      ...findings.map((f) => `${f.file}:${f.line} [${f.rule}] ${f.snippet}`),
    ];
    throw new CliError(`外发安全门禁拦截（发现未脱敏内容或非法路径），已终止导出：\n- ${details.join("\n- ")}`, 2);
  }

  const defectEntriesHtml = defects.map(d => {
    const shots = d.shots.map(shot => `<button type="button" class="shot-thumb" data-caption="${escapeHtml(d.id + " " + shot.label)}">
          <span class="shot-thumb-media"><img src="${shot.src}" alt="${escapeHtml(shot.label)}" loading="lazy"></span>
          <span class="shot-thumb-caption"><span>${escapeHtml(shot.label)}</span><span class="shot-thumb-zoom">放大</span></span>
        </button>`).join("");
    const reproduce = d.steps.length || d.preconditions || shots
      ? `<details class="inline-disclosure">
          <summary>查看复现步骤与证据</summary>
          <div class="inline-disclosure-body">
            ${d.preconditions ? `<p>${escapeHtml(d.preconditions)}</p>` : ""}
            ${d.steps.length ? `<ol>${d.steps.map(step => `<li>${escapeHtml(step)}</li>`).join("")}</ol>` : ""}
            ${shots ? `<div class="shot-strip">${shots}</div>` : ""}
          </div>
        </details>` : "";
    return `<div class="defect-entry" data-severity="${d.severity}">
      <div class="defect-header">
        <span class="defect-sev ${sevCssClass(d.severity)}">${severityBadgeText(d.severity)}</span>
        <span class="defect-id">${escapeHtml(d.id)}</span>
        <h3 class="defect-title">${escapeHtml(d.title)}</h3>
      </div>
      ${d.impact ? `<p class="defect-meta">${escapeHtml(d.impact)}</p>` : ""}
      ${d.expected || d.actual ? `<div class="compare-grid">
        ${d.expected ? `<div class="compare-col"><div class="compare-col-label">预期</div><p>${escapeHtml(d.expected)}</p></div>` : ""}
        ${d.actual ? `<div class="compare-col"><div class="compare-col-label actual">实际表现</div><p>${escapeHtml(d.actual)}</p></div>` : ""}
      </div>` : ""}
      ${d.acceptance.length ? `<p class="defect-acceptance"><strong>修复验收</strong>　${escapeHtml(d.acceptance.join("；"))}</p>` : ""}
      ${d.retest ? `<p class="retest">${escapeHtml(d.retest)}</p>` : ""}
      ${reproduce}
    </div>`;
  }).join("\n");

  const levels = [...new Set(defects.map(d => d.severity))];
  const severityFilterHtml = levels.length > 1
    ? `<div class="segmented" role="group" aria-label="按严重度筛选缺陷">
        <button type="button" class="segmented-item" data-filter="all" aria-pressed="true">全部 ${defects.length}</button>
        ${levels.map(level => `<button type="button" class="segmented-item" data-filter="${level}" aria-pressed="false">${level} · ${defects.filter(d => d.severity === level).length}</button>`).join("")}
      </div>` : "";

  const riskSectionHtml = risks.length
    ? `<section class="section" aria-label="核心验证受阻">
        <h2 class="section-title">${risks.length} 项核心验证受阻</h2>
        ${risks.map(r => `<div class="risk">
          <strong>${escapeHtml(r.behavior)}</strong>
          ${r.reason ? `<p>${escapeHtml(r.reason)}</p>` : ""}
          ${r.next ? `<p>${escapeHtml(r.next)}</p>` : ""}
        </div>`).join("")}
      </section>` : "";
  const scopeLine = verifiedScope ? `已验证${verifiedScope}，未发现异常。` : "";

  const buildHtml = (): string => {
    return `<!DOCTYPE html>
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
    .page-wrap { max-width: 960px; margin: 0 auto; padding: 32px 24px 64px; }
    .sheet {
      background: var(--surface); border: 1px solid var(--line); overflow-wrap: anywhere;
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
    .doc-delivery { margin: 0 0 6px; font-size: var(--text-body); color: var(--ink-2); }
    .doc-meta { margin: 0; font-size: var(--text-sm); color: var(--ink-3); }
    .verdict-band {
      padding: 24px 40px;
      background: var(--${verdictTone}-bg); border-bottom: 1px solid var(--line);
    }
    .verdict-copy { padding-left: 16px; border-left: 3px solid var(--${verdictTone}); }
    .verdict-label { margin: 0 0 6px; font-size: var(--text-h); font-weight: 700; color: var(--${verdictTone}); }
    .verdict-reason { margin: 0; font-size: var(--text-body); color: var(--ink); }
    .risk { padding: 12px 16px; border-left: 3px solid var(--warn); background: var(--warn-bg); margin-top: 12px; }
    .risk p, .retest { margin: 4px 0 0; }
    .retest { color: var(--warn); }
    .scope { color: var(--ink-2); margin: 0; }
    .section { padding: 32px 40px; }
    .section + .section { border-top: 1px solid var(--line); }
    .section-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 20px; }
    .section-title { margin: 0; font-size: var(--text-h); font-weight: 600; letter-spacing: -0.015em; }
    .segmented { display: inline-flex; flex-wrap: wrap; align-items: center; background: var(--surface-subtle); padding: 3px; border-radius: 4px; border: 1px solid var(--line); }
    .segmented-item {
      border: none; background: transparent; color: var(--ink-2); font-size: var(--text-sm);
      font-weight: 500; padding: 5px 12px; border-radius: 3px; font-variant-numeric: tabular-nums;
      transition: background-color 160ms var(--ease), color 160ms var(--ease);
    }
    .segmented-item:hover { color: var(--ink); }
    .segmented-item[aria-pressed="true"] { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(17,24,28,0.08); }
    .defect-list { display: flex; flex-direction: column; }
    .defect-entry { padding: 24px 0 24px 18px; border-top: 1px solid var(--line); border-left: 3px solid var(--info); }
    .defect-entry:first-child { padding-top: 4px; border-top: none; }
    .defect-entry[data-severity="P0"], .defect-entry[data-severity="P1"] { border-left-color: var(--fail); }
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
    .doc-footer { padding: 18px 40px; border-top: 1px solid var(--line); background: var(--bg); font-size: var(--text-sm); color: var(--ink-3); display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 20px; }
    .lightbox { position: fixed; inset: 0; z-index: 1000; background: rgba(17,24,28,0.82); display: none; align-items: center; justify-content: center; padding: 24px; }
    .lightbox.open { display: flex; }
    .lightbox-panel { width: min(960px, 100%); background: var(--surface); border-radius: 6px; overflow: hidden; border: 1px solid var(--line-strong); }
    .lightbox-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 18px; border-bottom: 1px solid var(--line); }
    .lightbox-caption { font-size: var(--text-body); font-weight: 600; }
    .lightbox-controls { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .lightbox-stage { padding: 20px; background: var(--bg); display: flex; justify-content: center; }
    .lightbox-stage img { max-width: 100%; max-height: 74vh; border: 1px solid var(--line); border-radius: 4px; background: var(--surface); }
    @media (max-width: 768px) {
      .page-wrap { padding: 0; }
      .masthead-top { flex-wrap: wrap; gap: 8px; }
      .lightbox { padding: 12px; }
      .lightbox-bar { gap: 4px; padding: 8px; }
      .lightbox-stage img { max-height: 60vh; }
      .sheet { border-left: none; border-right: none; border-radius: 0; }
      .masthead, .verdict-band, .section, .doc-footer { padding-left: 18px; padding-right: 18px; }
      .doc-title { font-size: 22px; }
      .compare-grid, .shot-strip { grid-template-columns: 1fr; }
    }
    @media print {
      body { background: #FFFFFF; }
      .page-wrap { max-width: none; padding: 0; }
      .sheet { border: none; border-top: 3px solid var(--${verdictTone}); }
      .text-action, .segmented, .shot-thumb-zoom, .lightbox { display: none !important; }
      .defect-entry, .risk { break-inside: avoid; }
      .defect-entry.hidden { display: block; }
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
        <p class="doc-delivery"><strong>${escapeHtml(stamp)}</strong></p>
        <p class="doc-meta">测试日期　${escapeHtml(testDate)}</p>
      </header>

      <section class="verdict-band" aria-label="测试结论">
        <div class="verdict-copy">
          <h2 class="verdict-label">${escapeHtml(verdict.headline)}</h2>
          <p class="verdict-reason">${escapeHtml(verdictReason)}</p>
          ${failureNotice ? `<strong>${escapeHtml(failureNotice)}</strong>` : ""}
        </div>
      </section>
      ${defects.length ? `<section class="section" aria-label="发现的问题">
        <div class="section-head">
          <h2 class="section-title">发现的问题 · ${defects.length}</h2>
          ${severityFilterHtml}
        </div>
        <div class="defect-list" id="defectList">${defectEntriesHtml}</div>
      </section>` : ""}
      ${riskSectionHtml}
      ${scopeLine ? `<section class="section"><p class="scope">${escapeHtml(scopeLine)}</p></section>` : ""}
      <footer class="doc-footer">单文件离线报告 · 支持浏览器直接打印为 PDF</footer>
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
    const shots = document.querySelectorAll(".shot-thumb");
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
    const lb = document.getElementById("lightbox");
    const lbCap = document.getElementById("lightboxCaption");
    const lbStage = document.getElementById("lightboxStage");
    function showShot(idx) {
      if (!shots.length) return;
      activeIdx = (idx + shots.length) % shots.length;
      const item = shots[activeIdx];
      lbCap.textContent = item.dataset.caption;
      lbStage.replaceChildren(item.querySelector("img").cloneNode());
      lb.classList.add("open");
    }
    shots.forEach((btn, index) => btn.addEventListener("click", () => showShot(index)));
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
  };

  // Keep the same counts and decision as HTML, prioritizing severe issues
  // and every defect that carries a release condition.
  const html = safety.ok ? buildHtml() : "";
  const lines = [
    `【测试总览】${title}（${testDate}）`,
    stamp,
    `结论：${verdict.headline}（${verdictReason}）`,
    failureNotice,
  ];
  if (defects.length) {
    lines.push(`缺陷（共 ${defects.length} 个）`);
    const top = defects.filter((d, i) => i < 5 || d.retest);
    for (const d of top) {
      lines.push([`- [${d.severity}] ${d.id} ${d.title}`, d.impact || d.actual, d.retest].filter(Boolean).join(" · "));
    }
    if (defects.length > top.length) lines.push(`另有 ${defects.length - top.length} 个缺陷，详见报告。`);
  }
  if (risks.length && !verdictReason.includes("项核心验证受阻")) lines.push(`${risks.length} 项核心验证受阻`);
  for (const risk of risks) lines.push("- " + [risk.behavior, risk.reason, risk.next].filter(Boolean).join(" · "));
  if (scopeLine) lines.push(scopeLine);

  const safeTitle = safety.ok ? title : "测试总览";
  return {
    delivery,
    fileName: `测试总览-${safeFileSlug(safeTitle)}.html`,
    title: safeTitle,
    recommendation: verdict.recommendation,
    verdictHeadline: verdict.headline,
    verdictReason: safety.ok ? verdictReason : "",
    verifiedScope: safety.ok ? verifiedScope : undefined,
    html,
    textSummary: safety.ok ? lines.filter(Boolean).join("\n") : "",
    estimatedHtmlBytes: Buffer.byteLength(html, "utf8"),
    defectCount: defects.length,
    pendingCount,
    imageCount,
    safety,
  };
}
