import { existsSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { z } from "zod";
import { parseStructuredReport, type ParsedDefectCard } from "../ui-server/report-parser.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

export const DEFECT_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type DefectSeverity = (typeof DEFECT_SEVERITIES)[number];
export const ImpactKindSchema = z.enum(["outcome", "interaction", "presentation", "advice"]);

export const DEFECT_STATUSES = [
  "open",
  "fixed",
  "reopened",
  "not_retested",
  "wontfix",
] as const;
export type DefectStatus = (typeof DEFECT_STATUSES)[number];

export const DEFECT_SIDES = [
  "frontend",
  "backend",
  "fullstack",
  "unknown",
] as const;
export type DefectSide = (typeof DEFECT_SIDES)[number];

export const DEFECT_EVIDENCE_KINDS = [
  "screenshot",
  "api",
  "db",
  "log",
  "other",
] as const;
export type DefectEvidenceKind = (typeof DEFECT_EVIDENCE_KINDS)[number];

export const DefectEvidenceSchema = z.object({
  label: z.string().min(1),
  path: z.string().min(1),
  kind: z.enum(DEFECT_EVIDENCE_KINDS).default("other"),
});
export type DefectEvidence = z.infer<typeof DefectEvidenceSchema>;

export const DefectPrdBasisSchema = z.object({
  ref: z.string().default(""),
  excerpt: z.string().default(""),
});

export const DefectReproSchema = z.object({
  preconditions: z.string().default(""),
  roles: z.array(z.string().min(1)).default([]),
  routes: z.array(z.string().min(1)).default([]),
  apis: z.array(z.string().min(1)).default([]),
  steps: z.array(z.string().min(1)).default([]),
  dataNote: z.string().default(""),
});

export const DefectCodeHintsSchema = z.object({
  inspected: z.boolean().default(false),
  summary: z.string().nullable().default(null),
  files: z.array(z.string().min(1)).default([]),
});

export const StoredDefectSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  severity: z.enum(DEFECT_SEVERITIES).default("P2"),
  status: z.enum(DEFECT_STATUSES).default("open"),
  side: z.enum(DEFECT_SIDES).default("unknown"),
  cases: z.array(z.string().min(1)).default([]),
  reqs: z.array(z.string().min(1)).default([]),
  dimensions: z.array(z.string().min(1)).default([]),
  impact: z.string().default(""),
  impactKind: ImpactKindSchema.optional(),
  prdBasis: DefectPrdBasisSchema.default({ ref: "", excerpt: "" }),
  repro: DefectReproSchema.default({
    preconditions: "",
    roles: [],
    routes: [],
    apis: [],
    steps: [],
    dataNote: "",
  }),
  expected: z.string().default(""),
  actual: z.string().default(""),
  acceptance: z.array(z.string().min(1)).default([]),
  evidence: z.array(DefectEvidenceSchema).default([]),
  codeHints: DefectCodeHintsSchema.default({
    inspected: false,
    summary: null,
    files: [],
  }),
});
export type StoredDefect = z.infer<typeof StoredDefectSchema>;

export function isActiveDefect(defect: StoredDefect): boolean {
  return defect.status === "open" || defect.status === "reopened" || defect.status === "not_retested";
}

// Suggestions stay visible, but cannot account for a failure or a blocked check.
export function canLinkDefect(defect: StoredDefect): boolean {
  return isActiveDefect(defect) && defect.impactKind !== "advice";
}

export const DefectsFileSchema = z.object({
  schema: z.literal(1).default(1),
  round: z.string().min(1),
  updatedAt: z.string().min(1),
  defects: z.array(StoredDefectSchema).default([]),
});
export type DefectsFile = z.infer<typeof DefectsFileSchema>;

export function defectsFilePath(runDir: string, round: string): string {
  return join(runDir, `defects-${round}.json`);
}

export function normalizeDefectSeverity(raw?: string | null): DefectSeverity {
  const s = (raw ?? "").trim().toUpperCase();
  if (/P0|阻断|致命|BLOCKER|CRITICAL/.test(s)) return "P0";
  if (/P1|高|严重|HIGH/.test(s)) return "P1";
  if (/P2|中|一般|MEDIUM/.test(s)) return "P2";
  if (/P3|低|轻微|LOW/.test(s)) return "P3";
  return "P2";
}

export function normalizeDefectStatus(raw?: string | null): DefectStatus {
  const s = (raw ?? "").trim().toLowerCase();
  if (/fixed|已修复|通过|关闭|closed/.test(s)) return "fixed";
  if (/reopen|再次复现|复现失败/.test(s)) return "reopened";
  if (/not_retested|未复测/.test(s)) return "not_retested";
  if (/wontfix|不修复|忽略/.test(s)) return "wontfix";
  return "open";
}

export function normalizeDefectSide(raw?: string | null): DefectSide {
  const s = (raw ?? "").trim().toLowerCase();
  if (/fullstack|前后端|全栈/.test(s)) return "fullstack";
  if (/frontend|前端|页面|ui/.test(s)) return "frontend";
  if (/backend|后端|接口|服务|db|权限/.test(s)) return "backend";
  return "unknown";
}

export function inferEvidenceKind(relPath: string, label = ""): DefectEvidenceKind {
  const ext = extname(relPath).toLowerCase();
  const low = `${relPath} ${label}`.toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) {
    return "screenshot";
  }
  if (ext === ".json") {
    if (/(?:^|[/_-])db[-_]|snapshot|sql|数据库|对账/.test(low)) return "db";
    return "api";
  }
  if ([".sql"].includes(ext)) return "db";
  if ([".log", ".txt", ".jsonl"].includes(ext)) return "log";
  return "other";
}

export function loadDefectsFile(runDir: string, round: string): DefectsFile | null {
  const filePath = defectsFilePath(runDir, round);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    return DefectsFileSchema.parse(raw);
  } catch (err) {
    throw new CliError(
      `Invalid ${basename(filePath)}: ${err instanceof Error ? err.message : String(err)}`,
      2,
    );
  }
}

export function saveDefectsFile(
  runDir: string,
  round: string,
  file: DefectsFile,
): string {
  const filePath = defectsFilePath(runDir, round);
  const parsed = DefectsFileSchema.parse({
    ...file,
    schema: 1,
    round,
    updatedAt: new Date().toISOString(),
  });
  atomicWriteFile(filePath, `${JSON.stringify(parsed, null, 2)}\n`);
  return filePath;
}

export function upsertDefect(
  runDir: string,
  round: string,
  incoming: StoredDefect,
): { filePath: string; file: DefectsFile; defect: StoredDefect; created: boolean } {
  const existingFile =
    loadDefectsFile(runDir, round) ?? {
      schema: 1 as const,
      round,
      updatedAt: new Date().toISOString(),
      defects: [],
    };
  const defect = StoredDefectSchema.parse(incoming);
  const idx = existingFile.defects.findIndex(
    (d) => d.id.toUpperCase() === defect.id.toUpperCase(),
  );
  const created = idx < 0;
  const nextDefects = [...existingFile.defects];
  if (created) {
    nextDefects.push(defect);
  } else {
    nextDefects[idx] = defect;
  }
  const nextFile: DefectsFile = {
    schema: 1,
    round,
    updatedAt: new Date().toISOString(),
    defects: nextDefects,
  };
  const filePath = saveDefectsFile(runDir, round, nextFile);
  return { filePath, file: nextFile, defect, created };
}

export function severityLabelZh(sev: DefectSeverity): string {
  switch (sev) {
    case "P0":
      return "阻断 / P0";
    case "P1":
      return "高 / P1";
    case "P2":
      return "中 / P2";
    case "P3":
      return "低 / P3";
  }
}

export function statusLabelZh(st: DefectStatus): string {
  switch (st) {
    case "open":
      return "待修复";
    case "fixed":
      return "已修复";
    case "reopened":
      return "再次复现";
    case "not_retested":
      return "未复测";
    case "wontfix":
      return "暂不修复";
  }
}

export function sideLabelZh(side: DefectSide): string {
  switch (side) {
    case "frontend":
      return "前端";
    case "backend":
      return "后端";
    case "fullstack":
      return "前后端";
    case "unknown":
      return "待确认";
  }
}

/**
 * Deterministic Markdown rendering for `report-R<n>.md` section 2.
 */
/** Keep complete evidence and traceability in the companion details file. */
export function renderDefectBrief(d: StoredDefect): string {
  const steps = [d.repro.preconditions, ...d.repro.steps].filter(Boolean);
  const evidence = d.evidence.slice(0, 2).map(e => `[${e.label}](${e.path})`);
  return [
    `### [${d.id}] ${d.title}`,
    `- **${d.severity} · ${d.impactKind === "advice" ? "体验建议" : statusLabelZh(d.status)}**${d.impact ? "　" + d.impact : ""}`,
    steps.length && `- **最小复现**　${steps.join(" → ")}`,
    d.actual && `- **实际**　${d.actual}`,
    d.expected && `- **预期**　${d.expected}`,
    d.acceptance.length && `- **${d.impactKind === "advice" ? "采纳后验证" : "修复验收"}**　${d.acceptance.join("；")}`,
    evidence.length && `- **核心证据**　${evidence.join("、")}`,
  ].filter(Boolean).join("\n");
}

export function renderDefectsForReport(defects: StoredDefect[]): string {
  if (defects.length === 0) {
    return "本轮无已证实违反 PRD / 已确认预期的独立产品缺陷。";
  }
  return defects
    .map((d) => {
      const lines: string[] = [
        `### [${d.id}] ${d.title}`,
        `- **严重度 / 状态**：${severityLabelZh(d.severity)} ｜ ${d.impactKind === "advice" && isActiveDefect(d) ? "体验建议" : statusLabelZh(d.status)}${d.side !== "unknown" ? ` ｜ 归属：${sideLabelZh(d.side)}` : ""}`,
      ];
      if (d.reqs.length > 0 || d.cases.length > 0 || d.dimensions.length > 0) {
        const metaParts = [
          d.reqs.length > 0 ? `需求 ${d.reqs.join("、")}` : "",
          d.cases.length > 0 ? `场景 ${d.cases.join("、")}` : "",
          d.dimensions.length > 0 ? `维度 ${d.dimensions.join(" / ")}` : "",
        ].filter(Boolean);
        lines.push(`- **对应需求与维度**：${metaParts.join(" ｜ ")}`);
      }
      if (d.impact) lines.push(`- **影响范围**：${d.impact}`);
      if (d.prdBasis.ref || d.prdBasis.excerpt) {
        const basis = [d.prdBasis.ref, d.prdBasis.excerpt].filter(Boolean).join("；");
        lines.push(`- **预期依据**：${basis}`);
      }
      if (d.repro.steps.length > 0 || d.repro.preconditions) {
        const reproText = [
          d.repro.preconditions ? `前置：${d.repro.preconditions}` : "",
          d.repro.steps.length > 0
            ? d.repro.steps.map((s, idx) => `${idx + 1}. ${s}`).join(" ")
            : "",
        ]
          .filter(Boolean)
          .join("；");
        lines.push(`- **最小复现**：${reproText}`);
      }
      if (d.expected || d.actual) {
        lines.push(
          `- **预期与实际**：预期：${d.expected || "见 PRD 依据"}；实际：${d.actual || "见证据"}`,
        );
      }
      if (d.evidence.length > 0) {
        lines.push(
          `- **核心证据**：${d.evidence.map((e) => `[${e.label}](${e.path})`).join("、")}`,
        );
      }
      if (d.acceptance.length > 0) {
        lines.push(`- **${d.impactKind === "advice" ? "采纳后验证" : "修复验收"}**：${d.acceptance.join("；")}`);
      }
      if (d.codeHints.inspected && (d.codeHints.summary || d.codeHints.files.length > 0)) {
        const filesStr =
          d.codeHints.files.length > 0
            ? `（参考位置：${d.codeHints.files.map((f) => `\`${f}\``).join("、")}）`
            : "";
        lines.push(
          `- **源码排查线索（仅供参考）**：${d.codeHints.summary ?? ""}${filesStr}`,
        );
      }
      return lines.join("\n");
    })
    .join("\n\n");
}

function stripMdLinks(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/!?\[([^\]]*)\]\([^)]+\)/g, "$1")
    .trim();
}

function extractAllRelativeLinks(md: string): DefectEvidence[] {
  const out: DefectEvidence[] = [];
  const seen = new Set<string>();
  const re = /!?\[([^\]]*)\]\(([^)\s]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) {
    const target = m[2]!.trim();
    if (/^https?:\/\//i.test(target) || target.startsWith("#")) continue;
    // Only include evidence-like files, skip navigation links to report/details/charter
    if (/^(?:report|details|charter|cleanup|run\.json|case-results)/i.test(basename(target))) {
      continue;
    }
    if (seen.has(target)) continue;
    seen.add(target);
    const label = (m[1] || basename(target)).trim();
    out.push({
      label,
      path: target,
      kind: inferEvidenceKind(target, label),
    });
  }
  return out;
}

function extractMatches(text: string, regex: RegExp): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const matches = text.match(regex) ?? [];
  for (const item of matches) {
    const norm = item.toUpperCase();
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function parseLegacyCardToDefect(card: ParsedDefectCard): StoredDefect {
  const raw = card.rawMarkdown;
  const fieldVal = (pattern: RegExp): string => {
    const found = card.fields.find((f) => pattern.test(f.label));
    return found ? found.valueMarkdown.trim() : "";
  };

  // Fallback for prose bullets like "- **预期与实际**。期望..." (without colon)
  const bulletVal = (pattern: RegExp): string => {
    const direct = fieldVal(pattern);
    if (direct) return direct;
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*-\s*\*\*([^*]+)\*\*[：:。.,，\s]*(.*)$/);
      if (m && pattern.test(m[1]!)) {
        return (m[2] ?? "").trim();
      }
    }
    return "";
  };

  // On short cards the label carries status. The value is impact prose and may contain “通过”.
  const brief = card.fields.find(f => /^P[0-3]\s*·/.test(f.label));
  const sevRaw = brief?.label ?? card.severity ?? bulletVal(/严重|优先级|状态/);
  const severity = normalizeDefectSeverity(sevRaw || raw.slice(0, 220));
  const status = normalizeDefectStatus(brief?.label ?? bulletVal(/严重|状态|待修复|已修复/));

  const cases = extractMatches(raw, /\bSC-\d+\b/gi);
  const reqs = extractMatches(raw, /\bREQ-\d+\b/gi);
  const dimensions = extractMatches(raw, /\b(?:FUNC|RULE|ERR|VIEW|CONS)\b/g);

  const reqField = bulletVal(/对应需求|影响范围|需求与维度/);
  const impactField = brief?.valueMarkdown || bulletVal(/影响范围/) || reqField;
  const prdText = stripMdLinks(bulletVal(/预期依据|PRD\s*依据/));
  const reproText = stripMdLinks(bulletVal(/复现步骤|最小复现/));
  const expActText = stripMdLinks(bulletVal(/预期与实际|期望与实际/));
  const acceptanceText = stripMdLinks(bulletVal(/修复验收|验收/));
  const hintText = stripMdLinks(bulletVal(/排查线索|源码/));

  let expected = stripMdLinks(fieldVal(/^预期$/));
  let actual = stripMdLinks(fieldVal(/^实际$/));
  const eaSplit = expActText.match(
    /^(?:(?:预期|期望)[：:，,\s]*)?([\s\S]*?)(?:[；;。]\s*实际[：:，,\s]*|实际[：:，,\s]+)([\s\S]*)$/,
  );
  if (eaSplit) {
    expected = eaSplit[1]!.replace(/[；;。\s]+$/, "").trim();
    actual = eaSplit[2]!.trim();
  } else {
    // Try multi-line "- 预期：..." / "- 实际：..."
    const expLine = raw.match(/^\s*-\s*(?:预期|期望)[：:]\s*(.+)$/m);
    const actLine = raw.match(/^\s*-\s*实际[：:]\s*(.+)$/m);
    if (expLine) expected = stripMdLinks(expLine[1]!);
    if (actLine) actual = stripMdLinks(actLine[1]!);
    if (!expected && !actual && expActText) {
      actual = expActText;
    }
  }

  // Infer side from text cues
  let side: DefectSide = "unknown";
  if (/前端|页面|样式|按钮|刷新|文案|弹窗|显示|排版|间距/.test(`${card.title} ${actual}`)) {
    side = /后端|接口|权限|数据库|队列|430|500|Controller|Service/.test(`${card.title} ${actual} ${hintText}`)
      ? "fullstack"
      : "frontend";
  } else if (/后端|接口|权限|数据库|队列|业务码|SQL|Service|Controller/.test(`${card.title} ${actual} ${hintText}`)) {
    side = "backend";
  }

  const apis = Array.from(
    new Set(
      (raw.match(/\b(?:GET|POST|PUT|DELETE|PATCH)\s+\/[A-Za-z0-9_./{}-]+/g) ?? []).map((x) =>
        x.trim(),
      ),
    ),
  );
  const routes = Array.from(
    new Set(
      (raw.match(/\/front\/[A-Za-z0-9_/-]+/g) ?? []).map((x) => x.trim()),
    ),
  );

  const notInspected =
    !hintText ||
    /未读取(?:业务实现)?源码|纯黑盒模式|未接入本地源码|未查阅源码/.test(hintText);

  const codeFiles = notInspected
    ? []
    : Array.from(
        new Set(
          (hintText.match(/[A-Za-z0-9_./-]+\.(?:java|ts|tsx|vue|js|jsx|kt|py|go)(?::\d+)?/g) ?? []),
        ),
      );

  const evidence = extractAllRelativeLinks(raw);

  const reproSteps = reproText
    ? reproText
        .split(/(?:\n|\s*\d+[.、]\s*)/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const acceptance = acceptanceText
    ? acceptanceText
        .split(/[；;\n]+/)
        .map((s) => s.replace(/^[•*-]\s*/, "").trim())
        .filter(Boolean)
    : [];

  return {
    id: card.id,
    title: card.title,
    severity,
    status,
    side,
    cases,
    reqs,
    dimensions,
    impact: stripMdLinks(impactField),
    prdBasis: {
      ref: prdText,
      excerpt: "",
    },
    repro: {
      preconditions: "",
      roles: [],
      routes,
      apis,
      steps: reproSteps,
      dataNote: stripMdLinks(bulletVal(/复现数据说明/)),
    },
    expected,
    actual,
    acceptance,
    evidence,
    codeHints: {
      inspected: !notInspected,
      summary: notInspected ? null : hintText,
      files: codeFiles,
    },
  };
}

// A damaged ledger cannot let a later, less severe duplicate suppress an active blocker.
// Use the same representative for every projection, and require reconciliation before delivery.
function uniqueDefects(defects: StoredDefect[]) {
  const byId = new Map<string, StoredDefect>();
  const duplicates = new Set<string>();
  for (const defect of defects) {
    const key = defect.id.trim().toUpperCase();
    const old = byId.get(key);
    if (old) {
      duplicates.add(key);
      if (!isActiveDefect(defect) || (isActiveDefect(old) && old.severity <= defect.severity)) continue;
    }
    byId.set(key, defect);
  }
  return {
    defects: [...byId.values()],
    ...(duplicates.size ? { conflict: "缺陷编号 " + [...duplicates].join("、") + " 重复，请核对原始记录" } : {}),
  };
}

/**
 * 2-tier defect resolution:
 * 1) `defects-R<n>.json` (structured source of truth)
 * 2) Read-only Legacy Fallback Adapter parsing `report-R<n>.md`
 */
export function resolveRoundDefects(params: {
  runDir: string;
  round: string;
  reportMarkdown?: string | null;
}): {
  source: "defects-json" | "report-md-legacy" | "none";
  defects: StoredDefect[];
  conflict?: string;
} {
  const structured = loadDefectsFile(params.runDir, params.round);
  if (structured && structured.round !== params.round) {
    return { source: "defects-json", defects: [], conflict: "缺陷清单与当前轮次不符，请复核" };
  }
  // An explicitly empty ledger supersedes the cards in a previous render.
  if (structured) {
    return { source: "defects-json", ...uniqueDefects(structured.defects) };
  }

  const reportMd =
    params.reportMarkdown !== undefined
      ? params.reportMarkdown
      : existsSync(join(params.runDir, `report-${params.round}.md`))
        ? readFileSync(join(params.runDir, `report-${params.round}.md`), "utf8")
        : null;

  if (!reportMd) {
    return { source: "none", defects: [] };
  }

  const parsed = parseStructuredReport({
    reportMarkdown: reportMd,
    detailsMarkdown: null,
    roundName: params.round,
  });
  if (parsed.defects.length === 0) {
    return { source: "none", defects: [] };
  }

  return {
    source: "report-md-legacy",
    ...uniqueDefects(parsed.defects.map(parseLegacyCardToDefect)),
  };
}
