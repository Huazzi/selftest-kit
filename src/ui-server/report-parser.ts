import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { CaseFollowUpSchema, type CaseFollowUp } from "../core/case-store.js";
import { hasGeneratedDecision } from "../core/report-format.js";

export type NormalizedCaseStatus =
  | "pass"
  | "fail"
  | "partial"
  | "blocked"
  | "untested"
  | "pending"
  | "mixed"
  | "other";

export type CaseLayer = "unit" | "smoke" | "api" | "ui" | "vis" | "other";

export interface EvidenceLinkRef {
  label: string;
  target: string;
}

export interface CoverageAssertionItem {
  id?: string;
  requirements?: string[];
  recordedStatus?: "pass" | "fail";
  text: string;
  status: "pass" | "fail" | "pending" | "blocked";
  reqs?: string[];
  evidence?: EvidenceLinkRef[];
  note?: string;
  followUp?: CaseFollowUp;
  blockedBy?: string;
}

export interface CoverageMatrixRow {
  caseId: string;
  title?: string;
  unverifiedFailure?: boolean;
  verifiedReqs?: string[];
  failedReqs?: string[];
  partialReqs?: string[];
  checks?: CoverageAssertionItem[];
  layer: CaseLayer;
  result: string;
  normalizedStatus: NormalizedCaseStatus;
  expectationSource?: string;
  followUp?: CaseFollowUp;
  followUps?: Array<{ reason: string; owner: string; next: string; done: string }>;
  summary: string;
  evidenceLinks: EvidenceLinkRef[];
  rawCells: string[];
}

export interface CoverageCounts {
  total: number;
  pass: number;
  fail: number;
  partial: number;
  blocked: number;
  untested: number;
  pending: number;
  mixed: number;
  other: number;
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
}

export interface ParsedDefectCard {
  id: string;
  severity: string | null;
  title: string;
  rawMarkdown: string;
  fields: Array<{ label: string; valueMarkdown: string }>;
  evidenceLinks: EvidenceLinkRef[];
}

export interface ValidationSummaryRow {
  layer: string;
  summaryMarkdown: string;
  detailAnchor?: string;
}

export interface StructuredReport {
  hasStructuredFormat: boolean;
  isDualFile: boolean;
  statusBlockMarkdown: string | null;
  metaLineMarkdown: string | null;
  summaryProseMarkdown: string | null;
  crossRoundTable: ParsedTable | null;
  defects: ParsedDefectCard[];
  envIssuesMarkdown: string | null;
  pendingTable: ParsedTable | null;
  pendingProseMarkdown: string | null;
  validationRows: ValidationSummaryRow[];
  expectationStatusMarkdown: string | null;
  cleanupProseMarkdown: string | null;
  timingMarkdown: string | null;
  scopeNoteMarkdown: string | null;
}

export interface DetailsSection {
  id: string;
  heading: string;
  kind: "matrix" | "reconciliation" | "visual" | "process" | "verify" | "other";
  markdown: string;
}

export interface VisualComparisonItem {
  state: string;
  leftViewport: string;
  rightViewport: string;
  leftLabel: string;
  leftPath: string;
  rightLabel: string;
  rightPath: string;
}

export interface RoundAttachmentItem {
  name: string;
  relPath: string;
  kind: string;
  size: number;
}

export function normalizeCaseStatus(raw: string): NormalizedCaseStatus {
  const s = raw.replace(/\*/g, "").trim();
  if (/失败|不通过|偏离|fail|deviat/i.test(s)) return "fail";
  if (/部分覆盖|部分通过|partial/i.test(s)) return "partial";
  if (/阻塞\s*[／/]\s*未覆盖/.test(s)) return "mixed";
  if (/待确认|pending/i.test(s)) return "pending";
  if (/阻塞|block/i.test(s)) return "blocked";
  if (/未覆盖|未执行|未测|暂缓|untested|skip/i.test(s)) return "untested";
  if (/通过|pass/i.test(s)) return "pass";
  return "other";
}

export function inferCaseLayer(caseId: string, explicitLayer?: string): CaseLayer {
  const src = (explicitLayer || caseId).trim().toLowerCase();
  if (/^unit/.test(src)) return "unit";
  if (/^smoke/.test(src)) return "smoke";
  if (/^api/.test(src)) return "api";
  if (/^ui/.test(src)) return "ui";
  if (/^vis/.test(src)) return "vis";
  return "other";
}

export function computeCoverageCounts(rows: CoverageMatrixRow[]): CoverageCounts {
  const counts: CoverageCounts = {
    total: rows.length,
    pass: 0,
    fail: 0,
    partial: 0,
    blocked: 0,
    untested: 0,
    pending: 0,
    mixed: 0,
    other: 0,
  };
  for (const r of rows) {
    counts[r.normalizedStatus] += 1;
  }
  return counts;
}

function splitMarkdownRow(row: string): string[] {
  return row
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
}

function extractLinksFromCell(cell: string, roundName?: string): EvidenceLinkRef[] {
  const links: EvidenceLinkRef[] = [];
  const linkRe = /!?\[([^\]]*)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(cell)) !== null) {
    const target = m[2]!;
    if (/^https?:\/\//i.test(target)) continue;
    links.push({
      label: m[1] || basename(target),
      target,
    });
  }
  if (links.length === 0) {
    const plainMatches = cell.match(
      /[A-Za-z0-9_.-]+\.(?:json|png|jpg|jpeg|webp|txt|log|md|sql|har)/g,
    );
    if (plainMatches) {
      const seen = new Set<string>();
      for (const f of plainMatches) {
        if (seen.has(f)) continue;
        seen.add(f);
        links.push({
          label: f,
          target: roundName && !f.includes("/") ? `evidence/${roundName}/${f}` : f,
        });
      }
    }
  }
  return links;
}

function parseFirstMarkdownTable(markdown: string): {
  table: ParsedTable | null;
  proseWithoutTable: string;
} {
  const lines = markdown.split(/\r?\n/);
  let start = -1;
  let end = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("|")) {
      if (start < 0) start = i;
      end = i;
    } else if (start >= 0) {
      if (end - start >= 2) break;
      start = -1;
      end = -1;
    }
  }

  if (start < 0 || end - start < 2) {
    return { table: null, proseWithoutTable: markdown.trim() };
  }

  const tableLines = lines.slice(start, end + 1).map((l) => l.trim());
  const headers = splitMarkdownRow(tableLines[0]!);
  const rows: string[][] = [];
  for (let i = 2; i < tableLines.length; i += 1) {
    const cells = splitMarkdownRow(tableLines[i]!);
    if (cells.length > 0 && cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }

  const remaining = [
    ...lines.slice(0, start),
    ...lines.slice(end + 1),
  ]
    .join("\n")
    .trim();

  return {
    table: rows.length > 0 ? { headers, rows } : null,
    proseWithoutTable: remaining,
  };
}

/**
 * Parses a `## 1. 完整覆盖矩阵` / `## 1. 覆盖矩阵` markdown table.
 */
export function parseCoverageMatrixFromMarkdown(
  md: string | null,
  roundName?: string,
): CoverageMatrixRow[] {
  if (!md) return [];
  const lines = md.split(/\r?\n/);
  const secStart = lines.findIndex((l) =>
    /^##\s*1\.\s*(?:完整)?覆盖矩阵/.test(l.trim()),
  );
  if (secStart < 0) return [];

  const tableLines: string[] = [];
  for (let i = secStart + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("## ")) break;
    if (trimmed.startsWith("|")) {
      tableLines.push(trimmed);
    } else if (tableLines.length > 0 && trimmed === "") {
      break;
    }
  }

  if (tableLines.length < 3) return [];
  const headers = splitMarkdownRow(tableLines[0]!);
  const layerColIdx = headers.findIndex((h) => /层级/.test(h));
  const resultColIdx = headers.findIndex((h) => /结果|状态/.test(h));
  const sourceColIdx = headers.findIndex((h) => /预期来源|预期依据/.test(h));
  const evidenceColIdx = headers.findIndex((h) => /证据/.test(h));
  const full = headers.findIndex((h) => /完整(?:验证|通过)\s*REQ/i.test(h));
  const failed = headers.findIndex((h) => /失败\s*REQ/i.test(h));
  const partial = headers.findIndex((h) => /部分验证\s*REQ/i.test(h));
  const ids = (cell = "") => cell.trim().split(/[、,，\s]+/).filter(v => v && !/^[-—]+$/.test(v));

  const rows: CoverageMatrixRow[] = [];
  for (let i = 2; i < tableLines.length; i += 1) {
    const cells = splitMarkdownRow(tableLines[i]!);
    if (cells.length === 0 || !cells[0]) continue;

    const caseId = cells[0].replace(/\*\*/g, "").trim();
    const layerCell = layerColIdx >= 0 ? (cells[layerColIdx] ?? "") : "";
    const resultCell =
      resultColIdx >= 0 ? (cells[resultColIdx] ?? "") : (cells[1] ?? "");
    const sourceCell =
      sourceColIdx >= 0
        ? (cells[sourceColIdx] ?? "").replace(/\*\*/g, "").trim()
        : "";
    const evidenceCell =
      evidenceColIdx >= 0
        ? (cells[evidenceColIdx] ?? "")
        : (cells[cells.length - 1] ?? "");

    const evidenceLinks = extractLinksFromCell(evidenceCell, roundName);
    const summaryCells = cells.filter(
      (_, idx) =>
        idx !== 0 &&
        idx !== layerColIdx &&
        idx !== resultColIdx &&
        idx !== sourceColIdx &&
        idx !== full && idx !== failed && idx !== partial &&
        idx !== evidenceColIdx,
    );

    rows.push({
      caseId,
      layer: inferCaseLayer(caseId, layerCell),
      ...(full >= 0 ? { verifiedReqs: ids(cells[full]) } : {}),
      ...(failed >= 0 ? { failedReqs: ids(cells[failed]) } : {}),
      ...(partial >= 0 ? { partialReqs: ids(cells[partial]) } : {}),
      result: resultCell.replace(/\*/g, "").trim(),
      normalizedStatus: normalizeCaseStatus(resultCell),
      ...(sourceCell && !/^[-—]+$/.test(sourceCell)
        ? { expectationSource: sourceCell }
        : {}),
      summary: summaryCells.join(" · "),
      evidenceLinks,
      rawCells: cells,
    });
  }

  return rows;
}

// Invalid follow-up metadata must not discard the recorded result.
function readFollowUp(value: unknown) {
  if (value == null) return {};
  const parsed = CaseFollowUpSchema.safeParse(value);
  return parsed.success ? { followUp: parsed.data } : {};
}

type StoredLink = { label?: string; path?: string; target?: string };

// Keep malformed bindings visible to the evidence audit. Silently dropping an
// empty path would let another valid attachment hide the broken reference.
function caseEvidenceLinks(runDir: string, round: string, value: (string | StoredLink)[] | undefined,
  scope: "scenario" | "assertion"): EvidenceLinkRef[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [null];
  const links: EvidenceLinkRef[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const ref = typeof item === "string" ? { path: scope === "scenario" ? item : "" } : item;
    const path = ref?.path ?? ref?.target;
    const raw = typeof path === "string" ? path.trim() : "";
    const target = !raw || raw.includes("/") || existsSync(join(runDir, raw)) ? raw : `evidence/${round}/${raw}`;
    if (scope === "scenario" && seen.has(target)) continue;
    seen.add(target);
    const label = typeof ref?.label === "string" ? ref.label.trim() : "";
    links.push({ label: label || basename(raw), target });
  }
  return links;
}

/**
 * Parses `case-results-R<n>.json` (supports both modern object evidence and legacy string array evidence).
 */
export function parseCoverageFromCaseResultsJson(
  runDir: string,
  roundName: string,
): CoverageMatrixRow[] | null {
  const jsonPath = join(runDir, `case-results-${roundName}.json`);
  if (!existsSync(jsonPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(jsonPath, "utf8")) as {
      round?: string;
      cases?: Array<{
        id?: string;
        title?: string;
        caseId?: string;
        layer?: string;
        status?: string;
        result?: string;
        expectationSource?: string;
        source?: string;
        actualAndGaps?: string;
        verifiedReqs?: string[];
        failedReqs?: string[];
        partialReqs?: string[];
        followUp?: unknown;
        checks?: Array<{
          id?: string;
          requirements?: string[];
          text?: string;
          status?: string;
          reqs?: string[];
          evidence?: StoredLink[];
          note?: string;
          followUp?: unknown;
          blockedBy?: unknown;
        }>;
        summary?: string;
        notes?: string;
        evidence?: Array<string | StoredLink>;
      }>;
    };
    if (parsed.round && parsed.round !== roundName) return null;
    if (!Array.isArray(parsed.cases) || parsed.cases.length === 0) return null;

    const rows: CoverageMatrixRow[] = [];
    for (const c of parsed.cases) {
      const caseId = (c.id ?? c.caseId ?? "").trim();
      if (!caseId) continue;
      const statusText = (c.status ?? c.result ?? "").trim();
      const summary = (c.actualAndGaps ?? c.summary ?? c.notes ?? "").trim();
      const evidenceLinks = caseEvidenceLinks(runDir, roundName, c.evidence, "scenario");

      const expectationSource = (
        c.expectationSource ??
        c.source ??
        ""
      ).trim();

      const checks: CoverageAssertionItem[] | undefined = Array.isArray(c.checks)
        ? c.checks
            .filter((chk) => chk && typeof chk.text === "string" && chk.text.trim())
            .map((chk) => {
              const stRaw = String(chk.status ?? "pending").trim().toLowerCase();
              const status: CoverageAssertionItem["status"] =
                stRaw === "pass" || stRaw === "passed" || stRaw === "通过"
                  ? "pass"
                  : stRaw === "fail" || stRaw === "failed" || stRaw === "失败"
                    ? "fail"
                    : stRaw === "blocked" || stRaw === "阻塞"
                      ? "blocked"
                      : "pending";
              const evLinks = caseEvidenceLinks(runDir, roundName, chk.evidence, "assertion");
              return {
                id: chk.id,
                requirements: chk.requirements,
                text: chk.text!.trim(),
                status,
                ...readFollowUp(chk.followUp),
                ...(typeof chk.blockedBy === "string" && chk.blockedBy.trim() ? { blockedBy: chk.blockedBy.trim() } : {}),
                ...(Array.isArray(chk.reqs) ? { reqs: chk.reqs.map(String) } : {}),
                ...(evLinks.length > 0 ? { evidence: evLinks } : {}),
                ...(typeof chk.note === "string" && chk.note.trim() ? { note: chk.note.trim() } : {}),
              };
            })
        : undefined;

      rows.push({
        caseId,
        ...(typeof c.title === "string" ? { title: c.title.trim() } : {}),
        layer: inferCaseLayer(caseId, c.layer),
        ...readFollowUp(c.followUp),
        ...(c.verifiedReqs !== undefined ? { verifiedReqs: Array.isArray(c.verifiedReqs) ? c.verifiedReqs : ["?"] } : {}),
        ...(c.failedReqs !== undefined ? { failedReqs: Array.isArray(c.failedReqs) ? c.failedReqs : ["?"] } : {}),
        ...(c.partialReqs !== undefined ? { partialReqs: Array.isArray(c.partialReqs) ? c.partialReqs : ["?"] } : {}),
        ...(checks && checks.length > 0 ? { checks } : {}),
        result: statusText,
        normalizedStatus: normalizeCaseStatus(statusText),
        ...(expectationSource ? { expectationSource } : {}),
        summary,
        evidenceLinks,
        rawCells: [caseId, statusText, summary],
      });
    }

    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

// A single prerequisite can unblock several rows. Never infer status from prose.
function attachFollowUps(rows: CoverageMatrixRow[], markdown: string) {
  const section = splitTopLevelSections(markdown).sections.find(s => /^(?:3\.\s*)?核心验证受阻/.test(s.heading));
  if (!section) return;
  const { table } = parseFirstMarkdownTable(section.body);
  if (!table) return;
  const byId = new Map(rows.map(r => [r.caseId.split(/\s+/)[0], r]));
  for (const cells of table.rows) {
    const get = (name: string) => cells[table.headers.indexOf(name)]?.trim() ?? "";
    const action = { reason: get("原因"), owner: get("建议负责人"), next: get("下一步"), done: get("验收标准") };
    if (!action.next) continue;
    for (const id of new Set(get("关联用例").split(/[、,，\s]+/))) {
      const row = byId.get(id);
      if (row) (row.followUps ??= []).push(action);
    }
  }
}

/**
 * 3-tier coverage resolution:
 * 1) `case-results-R<n>.json` when present, including an empty ledger
 * 2) `details-R<n>.md` (`## 1. 完整覆盖矩阵`)
 * 3) `report-R<n>.md` (`## 1. 覆盖矩阵`, legacy fallback)
 */
export function resolveCoverageMatrix(params: {
  runDir: string;
  roundName: string;
  detailsMarkdown: string | null;
  reportMarkdown: string | null;
}): {
  source: "case-results-json" | "details-md" | "report-md" | "none";
  rows: CoverageMatrixRow[];
  counts: CoverageCounts;
} {
  const fromJson = parseCoverageFromCaseResultsJson(
    params.runDir,
    params.roundName,
  );
  function result(source: "case-results-json" | "details-md" | "report-md", rows: CoverageMatrixRow[]) {
    if (source !== "case-results-json") attachFollowUps(rows, params.reportMarkdown ?? "");
    return { source, rows, counts: computeCoverageCounts(rows) };
  }

  // Some single-file legacy reports kept extra gate rows beside an unstarted placeholder.
  // As soon as the ledger has an observation or an assertion, only that ledger is authoritative.
  if (fromJson?.length && !params.detailsMarkdown && params.reportMarkdown && !hasGeneratedDecision(params.reportMarkdown)
      && fromJson.every(row => row.normalizedStatus === "untested" && !row.checks && !row.summary && !row.followUp &&
        !row.verifiedReqs?.length && !row.failedReqs?.length && !row.partialReqs?.length && !row.evidenceLinks.length)) {
    const legacy = parseCoverageMatrixFromMarkdown(params.reportMarkdown, params.roundName);
    if (legacy.length > fromJson.length) {
      const ids = new Set(fromJson.map(row => row.caseId.split(/\s+/)[0]));
      return result("case-results-json", [...fromJson, ...legacy.filter(row => !ids.has(row.caseId.split(/\s+/)[0]))]);
    }
  }

  // An empty, partial or unreadable ledger cannot inherit a previous passing snapshot.
  if (fromJson || existsSync(join(params.runDir, `case-results-${params.roundName}.json`))) {
    return result("case-results-json", fromJson ?? []);
  }

  // Tier 2: details-R<n>.md
  const fromDetails = parseCoverageMatrixFromMarkdown(params.detailsMarkdown, params.roundName);
  if (fromDetails.length > 0) {
    return result("details-md", fromDetails);
  }

  // Tier 3: report-R<n>.md (legacy)
  const fromReport = parseCoverageMatrixFromMarkdown(params.reportMarkdown, params.roundName);
  if (fromReport.length > 0) {
    return result("report-md", fromReport);
  }

  return {
    source: "none",
    rows: [],
    counts: computeCoverageCounts([]),
  };
}

function splitTopLevelSections(markdown: string): {
  preamble: string;
  sections: Array<{ heading: string; body: string }>;
} {
  const lines = markdown.split(/\r?\n/);
  const preambleLines: string[] = [];
  const sections: Array<{ heading: string; bodyLines: string[] }> = [];
  let inCodeFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence;
    }
    if (!inCodeFence && /^##\s+/.test(line)) {
      sections.push({
        heading: line.replace(/^##\s+/, "").trim(),
        bodyLines: [],
      });
    } else if (sections.length === 0) {
      preambleLines.push(line);
    } else {
      sections[sections.length - 1]!.bodyLines.push(line);
    }
  }

  return {
    preamble: preambleLines.join("\n").trim(),
    sections: sections.map((s) => ({
      heading: s.heading,
      body: s.bodyLines.join("\n").trim(),
    })),
  };
}

function parseDefectSubheading(heading: string): {
  id: string;
  severity: string | null;
  title: string;
} {
  // Pattern 1: `[BUG-01] 标题` or `[VID-02] 标题`
  const bracketMatch = heading.match(/^\[([A-Za-z0-9_-]+)\]\s*(.+)$/);
  if (bracketMatch) {
    return {
      id: bracketMatch[1]!,
      severity: null,
      title: bracketMatch[2]!.trim(),
    };
  }
  // Pattern 2: `VID-02 · 中：标题` or `BUG-01 · 高: 标题`
  const dotMatch = heading.match(
    /^([A-Za-z]+-\d+)\s*[·•|/]\s*([^：:\s]+)\s*[：:]\s*(.+)$/,
  );
  if (dotMatch) {
    return {
      id: dotMatch[1]!,
      severity: dotMatch[2]!.trim(),
      title: dotMatch[3]!.trim(),
    };
  }
  // Pattern 3: `VID-02：标题` or `BUG-01: 标题`
  const colonMatch = heading.match(/^([A-Za-z]+-\d+)\s*[：:\-]\s*(.+)$/);
  if (colonMatch) {
    return {
      id: colonMatch[1]!,
      severity: null,
      title: colonMatch[2]!.trim(),
    };
  }
  return { id: "ISSUE", severity: null, title: heading.trim() };
}

function parseDefectCardBody(body: string, roundName?: string): {
  fields: Array<{ label: string; valueMarkdown: string }>;
  evidenceLinks: EvidenceLinkRef[];
} {
  const lines = body.split(/\r?\n/);
  const fields: Array<{ label: string; valueLines: string[] }> = [];

  for (const line of lines) {
    const m = line.match(/^-\s+\*\*([^*]+)\*\*(?:[：:　]\s*(.*)|$)$/);
    if (m) {
      fields.push({
        label: m[1]!.trim(),
        valueLines: m[2]?.trim() ? [m[2].trim()] : [],
      });
    } else if (fields.length > 0 && line.trim()) {
      fields[fields.length - 1]!.valueLines.push(line);
    }
  }

  const parsedFields = fields.map((f) => ({
    label: f.label,
    valueMarkdown: f.valueLines.join("\n").trim(),
  }));

  // Extract semantic evidence links (prefer 核心证据 field, else whole body)
  const evField = parsedFields.find((f) => /核心证据|证据/.test(f.label));
  const linkSource = evField ? evField.valueMarkdown : body;
  const evidenceLinks = extractLinksFromCell(linkSource, roundName);

  return { fields: parsedFields, evidenceLinks };
}

function parseIssuesSection(body: string, roundName?: string): {
  defects: ParsedDefectCard[];
  envIssuesMarkdown: string | null;
} {
  const lines = body.split(/\r?\n/);
  const blocks: Array<{ heading: string | null; lines: string[] }> = [];
  let inFence = false;

  for (const line of lines) {
    if (/^```/.test(line.trim())) inFence = !inFence;
    if (!inFence && /^###\s+/.test(line)) {
      blocks.push({ heading: line.replace(/^###\s+/, "").trim(), lines: [] });
    } else if (blocks.length === 0) {
      blocks.push({ heading: null, lines: [line] });
    } else {
      blocks[blocks.length - 1]!.lines.push(line);
    }
  }

  const defects: ParsedDefectCard[] = [];
  const envChunks: string[] = [];

  for (const b of blocks) {
    if (!b.heading) {
      const intro = b.lines.join("\n").trim();
      if (/^环境/.test(intro)) {
        envChunks.push(intro);
      }
      continue;
    }

    if (!b.heading.startsWith("[") && /环境|执行可信度/.test(b.heading)) {
      const text = b.lines.join("\n").trim();
      if (text) envChunks.push(`### ${b.heading}\n\n${text}`);
      continue;
    }

    // Check if trailing paragraph after bullets is an inline "环境与执行可信度问题：..." note
    const cardLines: string[] = [];
    for (const ln of b.lines) {
      if (
        /^(?:\*\*)?(?:环境与执行可信度问题|环境\s*\/\s*执行可信度问题|部署可信度限制|部署可追溯性限制)(?:\*\*)?[：:]/.test(
          ln.trim(),
        )
      ) {
        envChunks.push(ln.trim());
      } else {
        cardLines.push(ln);
      }
    }

    const cardBody = cardLines.join("\n").trim();
    const meta = parseDefectSubheading(b.heading);
    const { fields, evidenceLinks } = parseDefectCardBody(cardBody, roundName);

    defects.push({
      id: meta.id,
      severity: meta.severity,
      title: meta.title,
      rawMarkdown: `### ${b.heading}\n\n${cardBody}`,
      fields,
      evidenceLinks,
    });
  }

  return {
    defects,
    envIssuesMarkdown: envChunks.length > 0 ? envChunks.join("\n\n") : null,
  };
}

function parseValidationSummarySection(body: string): {
  rows: ValidationSummaryRow[];
  expectationStatusMarkdown: string | null;
} {
  const { table, proseWithoutTable } = parseFirstMarkdownTable(body);
  const rows: ValidationSummaryRow[] = [];
  let expectationStatusMarkdown: string | null = null;

  if (table && table.rows.length > 0) {
    for (const r of table.rows) {
      rows.push({
        layer: (r[0] ?? "").replace(/\*\*/g, "").trim(),
        summaryMarkdown: (r[1] ?? "").trim(),
        detailAnchor: r[2]?.trim(),
      });
    }
  }

  const lines = proseWithoutTable.split(/\r?\n/);
  for (const ln of lines) {
    const m = ln.match(/^-\s+\*\*([^*]+)\*\*[：:]\s*(.+)$/);
    if (!m) continue;
    const label = m[1]!.trim();
    const val = m[2]!.trim();
    if (/预期/.test(label)) {
      expectationStatusMarkdown = val;
    } else if (rows.length === 0) {
      rows.push({
        layer: label,
        summaryMarkdown: val,
      });
    }
  }

  return { rows, expectationStatusMarkdown };
}

/**
 * Parses the modern 5-block `report-R<n>.md` into structured view models.
 * Gracefully sets `hasStructuredFormat: false` for legacy 8-section reports.
 */
export function parseStructuredReport(params: {
  reportMarkdown: string | null;
  detailsMarkdown: string | null;
  roundName: string;
}): StructuredReport {
  const empty: StructuredReport = {
    hasStructuredFormat: false,
    isDualFile: Boolean(params.detailsMarkdown),
    statusBlockMarkdown: null,
    metaLineMarkdown: null,
    summaryProseMarkdown: null,
    crossRoundTable: null,
    defects: [],
    envIssuesMarkdown: null,
    pendingTable: null,
    pendingProseMarkdown: null,
    validationRows: [],
    expectationStatusMarkdown: null,
    cleanupProseMarkdown: null,
    timingMarkdown: null,
    scopeNoteMarkdown: null,
  };

  if (!params.reportMarkdown) return empty;
  const report = params.reportMarkdown;
  const timing = report.match(/<!-- selftest:timing:start -->([\s\S]*?)<!-- selftest:timing:end -->/);
  const statusMatch = report.match(
    /<!--\s*selftest:status:start\s*-->([\s\S]*?)<!--\s*selftest:status:end\s*-->/,
  );
  const statusBlockMarkdown = statusMatch?.[1]?.replace(/^> ?/gm, "").trim() || null;
  // Parse machine metadata before stripping its delimiters from the displayed Markdown.
  const stripControls = (s: string) => s.replace(/^[ \t]*<!--\s*selftest:[^\r\n]*?-->[ \t]*\r?\n?/gm, "");
  let body = timing ? report.replace(timing[0], "") : report;
  if (statusMatch) body = body.replace(statusMatch[0], "");
  const md = stripControls(body);

  const { preamble, sections } = splitTopLevelSections(md);

  // Extract concise meta line from preamble (removing heading & status block)
  const preambleClean = preamble
    .split(/\r?\n/)
    .filter((l) => !/^#\s+/.test(l.trim()) && l.trim().length > 0)
    .join("\n")
    .trim();
  const metaLineMarkdown = preambleClean || null;

  const findSection = (re: RegExp) => sections.find((s) => re.test(s.heading));

  const secSummary = findSection(/^(?:1\.\s*)?结论摘要/);
  const secIssues = findSection(/^(?:2\.\s*)?待处理问题/);
  const secPending = findSection(/^(?:3\.\s*)?核心验证受阻/);
  const secValidation = findSection(/^(?:4\.\s*)?验证摘要/);
  const secCleanup = findSection(/^(?:5\.\s*)?数据清理/);

  const matchedCount = [
    secSummary,
    secIssues,
    secPending,
    secValidation,
    secCleanup,
  ].filter(Boolean).length;

  let summaryProseMarkdown: string | null = null;
  let crossRoundTable: ParsedTable | null = null;
  if (secSummary) {
    const parsed = parseFirstMarkdownTable(secSummary.body);
    crossRoundTable = parsed.table;
    summaryProseMarkdown =
      parsed.proseWithoutTable.replace(/^###\s*跨轮次变化.*$/gm, "").trim() ||
      null;
  }

  const issuesParsed = secIssues
    ? parseIssuesSection(secIssues.body, params.roundName)
    : { defects: [], envIssuesMarkdown: null };

  let pendingTable: ParsedTable | null = null;
  let pendingProseMarkdown: string | null = null;
  if (secPending) {
    const parsed = parseFirstMarkdownTable(secPending.body);
    pendingTable = parsed.table;
    pendingProseMarkdown = parsed.proseWithoutTable || null;
  }

  const validationParsed = secValidation
    ? parseValidationSummarySection(secValidation.body)
    : { rows: [], expectationStatusMarkdown: null };

  let cleanupProseMarkdown: string | null = null;
  let scopeNoteMarkdown: string | null = null;
  if (secCleanup) {
    const paragraphs = secCleanup.body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean);
    const last = paragraphs[paragraphs.length - 1];
    if (last && (/^>?\s*范围说明|本轮是.*自测/.test(last))) {
      scopeNoteMarkdown = last.replace(/^>\s*/, "").trim();
      paragraphs.pop();
    }
    cleanupProseMarkdown = paragraphs.join("\n\n") || null;
  }

  return {
    hasStructuredFormat: matchedCount >= 2 || (!!secSummary && hasGeneratedDecision(report)),
    isDualFile: Boolean(params.detailsMarkdown),
    statusBlockMarkdown,
    metaLineMarkdown,
    summaryProseMarkdown,
    crossRoundTable,
    defects: issuesParsed.defects,
    envIssuesMarkdown: issuesParsed.envIssuesMarkdown,
    pendingTable,
    pendingProseMarkdown,
    validationRows: validationParsed.rows,
    expectationStatusMarkdown: validationParsed.expectationStatusMarkdown,
    cleanupProseMarkdown,
    timingMarkdown: timing?.[1] ? stripControls(timing[1]).trim() || null : null,
    scopeNoteMarkdown,
  };
}

/**
 * Splits `details-R<n>.md` into structured sections so UI can render Matrix interactively
 * and isolate process/deviation notes from product defects.
 */
export function parseDetailsSections(
  detailsMarkdown: string | null,
): DetailsSection[] {
  if (!detailsMarkdown) return [];
  const { sections } = splitTopLevelSections(detailsMarkdown);
  return sections.map((s, idx) => {
    let kind: DetailsSection["kind"] = "other";
    if (/覆盖矩阵/.test(s.heading)) kind = "matrix";
    else if (/对账|判定边界/.test(s.heading)) kind = "reconciliation";
    else if (/视觉|健康|UI/.test(s.heading)) kind = "visual";
    else if (/偏差|重试|指标|过程/.test(s.heading)) kind = "process";
    else if (/证据校验|核查/.test(s.heading)) kind = "verify";

    return {
      id: `detail-sec-${idx + 1}`,
      heading: s.heading,
      kind,
      markdown: s.body,
    };
  });
}

/**
 * Extracts side-by-side dual-viewport visual comparison tables (e.g. `| 状态 | 1280×800 | 1920×1080 |`)
 * from `details-R<n>.md` (preferred) or `report-R<n>.md` (legacy fallback).
 */
export function parseVisualComparisons(
  detailsMarkdown: string | null,
  reportMarkdown: string | null,
): VisualComparisonItem[] {
  const candidates = [detailsMarkdown, reportMarkdown].filter(
    (s): s is string => Boolean(s),
  );

  for (const md of candidates) {
    const lines = md.split(/\r?\n/);
    for (let i = 0; i < lines.length - 2; i += 1) {
      const line = lines[i]!.trim();
      if (!line.startsWith("|")) continue;
      const headers = splitMarkdownRow(line);
      if (headers.length < 3) continue;
      const vpCols: number[] = [];
      for (let c = 0; c < headers.length; c += 1) {
        if (/\d{3,4}\s*[×xX]\s*\d{3,4}/.test(headers[c]!)) {
          vpCols.push(c);
        }
      }
      if (vpCols.length < 2) continue;
      const leftIdx = vpCols[0]!;
      const rightIdx = vpCols[1]!;
      const items: VisualComparisonItem[] = [];

      for (let r = i + 2; r < lines.length; r += 1) {
        const rowLine = lines[r]!.trim();
        if (!rowLine.startsWith("|")) break;
        const cells = splitMarkdownRow(rowLine);
        const leftLinks = extractLinksFromCell(cells[leftIdx] ?? "");
        const rightLinks = extractLinksFromCell(cells[rightIdx] ?? "");
        if (leftLinks.length === 0 && rightLinks.length === 0) continue;
        items.push({
          state: (cells[0] ?? "").replace(/\*\*/g, "").trim() || `状态 ${items.length + 1}`,
          leftViewport: headers[leftIdx]!,
          rightViewport: headers[rightIdx]!,
          leftLabel: leftLinks[0]?.label ?? "",
          leftPath: leftLinks[0]?.target ?? "",
          rightLabel: rightLinks[0]?.label ?? "",
          rightPath: rightLinks[0]?.target ?? "",
        });
      }

      if (items.length > 0) return items;
    }
  }

  return [];
}

/**
 * Loads `evidence/<round>/external-resources.json` if present (ES items, cloud/OSS objects, etc.).
 */
export function loadExternalResources(
  runDir: string,
  roundName: string,
): { filePath: string; data: Record<string, unknown> } | null {
  const rel = `evidence/${roundName}/external-resources.json`;
  const full = join(runDir, rel);
  if (!existsSync(full)) return null;
  try {
    const parsed = JSON.parse(readFileSync(full, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { filePath: rel, data: parsed as Record<string, unknown> };
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

/**
 * Lists useful round-scoped root attachments inside `runDir` for direct drawer inspection.
 */
export function scanRoundAttachments(
  runDir: string,
  roundName: string,
): RoundAttachmentItem[] {
  if (!existsSync(runDir)) return [];
  const roundRe = new RegExp(`(?:^|[-_])${roundName}(?:[.-]|$)`);
  const items: RoundAttachmentItem[] = [];

  for (const name of readdirSync(runDir)) {
    if (name.startsWith(".")) continue;
    const full = join(runDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    const isSharedCore =
      name === "run.json" ||
      name === "charter.md" ||
      name === "dispatch.json" ||
      name === "expect-check.json" ||
      name.startsWith("compare-");
    const isRoundMatch = roundRe.test(name);
    if (!isSharedCore && !isRoundMatch) continue;
    if (name === `report-${roundName}.md`) continue;

    let kind = "附件";
    if (name.startsWith("details-")) kind = "执行明细";
    else if (name.startsWith("case-results-")) kind = "用例结果 JSON";
    else if (name.startsWith("cleanup-")) kind = "清理 SQL";
    else if (name.startsWith("evidence-verify-")) kind = "证据校验报告";
    else if (name.startsWith("report-") && name.endsWith(".md")) kind = "补充核验";
    else if (name.startsWith("config-")) kind = "本轮配置快照";
    else if (name.startsWith("metrics-")) kind = "执行指标";
    else if (name.startsWith("step-log-")) kind = "逐步执行日志";
    else if (name.startsWith("evaluate-")) kind = "只读核验脚本";
    else if (name.startsWith("compare-")) kind = "多轮对照";
    else if (name === "run.json") kind = "运行账本";
    else if (name === "charter.md") kind = "自测清单";

    items.push({ name, relPath: name, kind, size: st.size });
  }

  return items.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

/**
 * Extracts a case-ID prefix (e.g. `API-11`, `UI-07`, `VIS-01`, `SMOKE-01`, `FINAL`) from an evidence filename.
 */
export function extractEvidenceCasePrefix(fileName: string): string {
  const caseMatch = fileName.match(/^((?:UNIT|SMOKE|API|UI|VIS|BUG|VID)-\d+)/i);
  if (caseMatch?.[1]) return caseMatch[1].toUpperCase();
  const stageMatch = fileName.match(/^(FINAL|RESUME|FIXTURE|PREFLIGHT|ALLOWLIST)[_-]/i);
  if (stageMatch?.[1]) return stageMatch[1].toUpperCase();
  return "OTHER";
}
