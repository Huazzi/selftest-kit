import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { reviewCore } from "./core-coverage.js";
import { decideRound } from "./round-decision.js";
import { reportDefects } from "./report-sections.js";
import { businessText } from "./export-text.js";
import {
  inferEvidenceKind,
  isActiveDefect,
  severityLabelZh,
  sideLabelZh,
  type DefectEvidenceKind,
  type StoredDefect,
} from "./defect-store.js";
import {
  deliveryStamp,
  validatedEvidence,
  withExportDelivery,
  type ExportDelivery,
  type ExportRequest,
} from "./export-delivery.js";
import { loadRunFile } from "./run-store.js";
import {
  cleanLocalAbsolutePaths,
  containsSecret,
  scanTextForSecrets,
  type SanitizeFinding,
} from "./sanitizer.js";
import { createZipBuffer, type ZipEntryInput } from "./zip-writer.js";
import { CliError } from "../utils/output.js";

export interface ExportEvidenceItem {
  bugIds: string[];
  sourceRelPath: string;
  archivePath: string;
  label: string;
  kind: DefectEvidenceKind;
  size: number;
  origin: "defect" | "failed-assertion";
}

export interface ExportSafetyResult {
  ok: boolean;
  scannedTextFiles: number;
  imageFiles: string[];
  cleanedLocalPaths: number;
  findings: SanitizeFinding[];
  blockedReasons: string[];
}

type DefectSummary = Pick<StoredDefect, "id" | "severity" | "side" | "status" | "cases" | "title" | "impactKind"> & {
  evidenceCount: number;
};

export interface BugsExportResult {
  delivery: ExportDelivery;
  fileName: string;
  layout: "flat" | "split";
  defectSource: "defects-json" | "report-md-legacy" | "none";
  allDefects: DefectSummary[];
  includedDefects: DefectSummary[];
  evidenceFiles: ExportEvidenceItem[];
  totalEvidenceInRound: number;
  filteredOutCount: number;
  bugsMarkdown: string;
  zipBuffer: Buffer;
  estimatedZipBytes: number;
  safety: ExportSafetyResult;
}

function countFilesRecursive(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isDirectory()) total += countFilesRecursive(join(dirPath, entry.name));
    else if (entry.isFile()) total++;
  }
  return total;
}

function safeSlugForFile(raw: string): string {
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return cleaned || "export";
}

function extractTitleFromCharter(runDir: string, fallback: string): string {
  const charterPath = join(runDir, "charter.md");
  if (!existsSync(charterPath)) return fallback;
  const md = readFileSync(charterPath, "utf8");
  const m = md.match(/^#\s+(.+)$/m);
  if (!m) return fallback;
  return m[1]!
    .replace(/^(?:自测清单|产品验收自测清单)[：:]\s*/, "")
    .replace(/\s*[·・]\s*产品验收自测清单\s*$/, "")
    .trim() || fallback;
}

function extractCharterReqDescriptions(runDir: string): Map<string, string> {
  const map = new Map<string, string>();
  const charterPath = join(runDir, "charter.md");
  if (!existsSync(charterPath)) return map;
  const md = readFileSync(charterPath, "utf8");
  for (const line of md.split(/\r?\n/)) {
    // Table row: | REQ-01 | description | ...
    const tableMatch = line.match(/^\|\s*\*?\*?(REQ-\d+)\*?\*?\s*\|\s*([^|]+)\|/);
    if (tableMatch) {
      const id = tableMatch[1]!.toUpperCase();
      const desc = tableMatch[2]!.replace(/\*\*/g, "").trim();
      if (desc && !map.has(id)) map.set(id, desc);
      continue;
    }
    // Bullet row: - REQ-01: description
    const bulletMatch = line.match(/^\s*[-*]\s*\*?\*?(REQ-\d+)\*?\*?[：:\s]+(.+)$/);
    if (bulletMatch) {
      const id = bulletMatch[1]!.toUpperCase();
      const desc = bulletMatch[2]!.replace(/\*\*/g, "").trim();
      if (desc && !map.has(id)) map.set(id, desc);
    }
  }
  return map;
}

function publicEndpoint(raw?: string) {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol)) return;
    return url.origin + url.pathname.replace(/\/$/, "");
  } catch { return; }
}

function inspectApiEvidenceJson(bytes: Buffer, apiBaseUrl?: string) {
  const data = JSON.parse(bytes.toString("utf8"));
  const request = data?.request?.url ? data.request : data;
  const role = data?.meta?.auth?.role ?? data?.role;
  const url = request?.url ?? request?.path;
  let endpoint: string | undefined;
  if (typeof url === "string" && typeof request?.method === "string") {
    const path = apiBaseUrl && url.startsWith(apiBaseUrl) ? url.slice(apiBaseUrl.length) : url.replace(/^https?:\/\/[^/]*/i, "").split(/[?#]/)[0];
    endpoint = businessText(request.method.toUpperCase() + " " + (path || "/"));
  }
  return { endpoint, role: typeof role === "string" && businessText(role) };
}

function kindTagZh(kind: DefectEvidenceKind): string {
  switch (kind) {
    case "screenshot":
      return "截图";
    case "api":
      return "API 请求响应";
    case "db":
      return "DB 快照";
    case "log":
      return "文本";
    case "other":
      return "附件";
  }
}

function renderSingleBugSection(params: {
  defect: StoredDefect;
  evidenceItems: ExportEvidenceItem[];
  archivePrefixForLink: (archivePath: string) => string;
  reqDescMap: Map<string, string>;
  enrichedApis: string[];
  enrichedRoles: string[];
}): string {
  const { defect: d } = params;
  const advice = d.impactKind === "advice";
  const lines: string[] = [];

  lines.push(`## [${d.id}] ${d.title}`);
  lines.push("");
  const headerMeta = [
    `**严重度**：${severityLabelZh(d.severity)}`,
    d.side !== "unknown" ? `**涉及端**：${sideLabelZh(d.side)}` : "",
    d.dimensions.length > 0 ? `**维度**：${d.dimensions.join(" / ")}` : "",
  ].filter(Boolean);
  lines.push(`- ${headerMeta.join(" ｜ ")}`);
  if (d.impact) {
    lines.push(`- **影响范围**：${d.impact}`);
  }
  lines.push("");

  // 1. PRD / Expectation Basis
  if (d.prdBasis.ref || d.prdBasis.excerpt || d.reqs.length || !advice) {
    lines.push(advice ? "### 建议依据" : "### 1. 预期依据（PRD / 业务预期）");
  }
  if (d.prdBasis.ref) {
    lines.push(`- **来源**：${d.prdBasis.ref}${d.reqs.length > 0 ? `（对应需求点：${d.reqs.map((r) => `\`${r}\``).join("、")}）` : ""}`);
  } else if (d.reqs.length > 0) {
    lines.push(`- **对应需求点**：${d.reqs.map((r) => `\`${r}\``).join("、")}`);
  }
  if (d.prdBasis.excerpt) {
    lines.push(`- **原文要点**：${d.prdBasis.excerpt}`);
  } else if (d.reqs.length > 0) {
    const snippets = d.reqs
      .map((r) => {
        const desc = businessText(params.reqDescMap.get(r));
        return desc ? `${r}：${desc}` : "";
      })
      .filter(Boolean);
    if (snippets.length > 0) {
      lines.push(`- **需求要点摘录**：${snippets.join("；")}`);
    }
  }
  lines.push("");

  // 2. Reproduction Info (Local + Test Env Reference, Zero Credentials)
  const allRoles = Array.from(new Set([...d.repro.roles, ...params.enrichedRoles]));
  const allApis = Array.from(new Set([...d.repro.apis, ...params.enrichedApis]));
  if (d.repro.preconditions || allRoles.length || allApis.length || d.repro.routes.length || d.repro.steps.length || !advice) {
    lines.push(advice ? "### 复现信息" : "### 2. 复现信息");
  }
  if (d.repro.preconditions) {
    lines.push(`- **前置条件**：${d.repro.preconditions}`);
  }
  if (allRoles.length > 0) {
    lines.push(`- **测试角色**：${allRoles.map((r) => `\`${r}\``).join("、")}（测试凭据请自备）`);
  }
  if (d.repro.routes.length > 0 || allApis.length > 0) {
    lines.push("- **测试服入口与关键接口**：");
    for (const rt of d.repro.routes) {
      lines.push(`  - 页面路由：\`${rt}\``);
    }
    for (const api of allApis) {
      lines.push(`  - 关键接口：\`${api}\``);
    }
  }
  if (d.repro.steps.length > 0) {
    lines.push("- **最小复现步骤**：");
    d.repro.steps.forEach((step, i) => {
      lines.push(`  ${i + 1}. ${step}`);
    });
  }
  lines.push("");

  // 3. Black-box observations
  if (advice) {
    if (d.expected || d.actual) lines.push("### 黑盒观察");
    if (d.expected) lines.push(`- **建议**　${d.expected}`);
    if (d.actual) lines.push(`- **现状**　${d.actual}`);
  } else {
    lines.push("### 3. 黑盒观察");
    lines.push(`- **预期**：${d.expected || "见上述 PRD 预期依据"}`);
    lines.push(`- **实际**：${d.actual || "详见下方证据链"}`);
  }
  lines.push("");

  // 4. Evidence Chain (Sort JSON/DB first for CLI Dev Agents, then screenshots)
  if (params.evidenceItems.length || !advice) lines.push(advice ? "### 证据链" : "### 4. 证据链");
  const sortedEv = [...params.evidenceItems].sort((a, b) => {
    const rank = (k: DefectEvidenceKind) =>
      k === "api" ? 0 : k === "db" ? 1 : k === "log" ? 2 : k === "screenshot" ? 3 : 4;
    return rank(a.kind) - rank(b.kind);
  });
  if (sortedEv.length > 0) {
    for (const ev of sortedEv) {
      const linkTarget = params.archivePrefixForLink(ev.archivePath);
      lines.push(`- \`[${kindTagZh(ev.kind)}]\` [${ev.label}](${linkTarget})`);
    }
  } else if (!advice) {
    lines.push("- 无额外附件，请参考上方复现步骤与实测事实。");
  }
  lines.push("");

  // 5. Acceptance Criteria
  if (advice && !d.acceptance.length) return lines.join("\n").trimEnd() + "\n";
  lines.push(advice ? "### 采纳后验证" : "### 5. 修复验收标准");
  if (d.acceptance.length > 0) {
    for (const acc of d.acceptance) {
      lines.push(`- [ ] ${acc}`);
    }
  } else {
    lines.push("- [ ] 按上述预期复测通过");
  }
  lines.push("");

  return lines.join("\n");
}

interface BugsExportParams extends ExportRequest {
  bugIds?: string[];
  layout?: "flat" | "split";
  allowEmpty?: boolean;
  failOnSafetyError?: boolean;
}

export function buildBugsExport(params: BugsExportParams): BugsExportResult {
  return withExportDelivery(params, delivery => renderBugsExport(params, delivery));
}

export function renderBugsExport(params: BugsExportParams, delivery: ExportDelivery): BugsExportResult {
  const runFile = loadRunFile(params.runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${runFile.runId}.`, 2);
  }

  const review = reviewCore(params.runDir, params.round);
  const decision = decideRound({ round: roundObj, review });
  const defects = reportDefects(decision, review.defects);
  const summaryText = (raw: string) => {
    const result = businessText(raw);
    return containsSecret(raw) || containsSecret(result) ? "（已隐藏）" : result;
  };
  const title = summaryText(extractTitleFromCharter(params.runDir, runFile.slug || "自测")) || "自测";
  const allDefects: DefectSummary[] = defects.map(({ id, title, severity, side, status, cases, evidence, impactKind }) => ({
    id, severity, side, status, impactKind, cases: cases.map(summaryText).filter(Boolean),
    title: summaryText(title),
    evidenceCount: evidence.length,
  }));
  const layout = params.layout ?? "flat";

  let selectedDefects: StoredDefect[];
  if (params.bugIds !== undefined) {
    const wanted = new Set(params.bugIds.map((id) => id.trim().toUpperCase()));
    selectedDefects = defects.filter((d) => wanted.has(d.id.toUpperCase()));
    const missing = [...wanted].filter(
      (w) => !selectedDefects.some((d) => d.id.toUpperCase() === w),
    );
    if (missing.length > 0) {
      throw new CliError(`Defect ID(s) not found in ${params.round}: ${missing.join(", ")}`, 2);
    }
  } else {
    selectedDefects = defects.filter(isActiveDefect);
  }

  if (selectedDefects.some(d => !/^[\p{L}\p{N}_-]+$/u.test(d.id))) {
    throw new CliError("缺陷编号不能作为安全的归档文件名，请核对编号", 2);
  }

  const evidenceDir = join(realpathSync(params.runDir), "evidence", params.round);
  const totalEvidenceInRound = existsSync(evidenceDir) && realpathSync(evidenceDir) === evidenceDir
    ? countFilesRecursive(evidenceDir) : 0;

  if (selectedDefects.length === 0) {
    if (params.allowEmpty) {
      return {
        delivery,
        fileName: `缺陷包-${safeSlugForFile(title)}.zip`,
        layout,
        defectSource: review.defectSource,
        allDefects,
        includedDefects: [],
        evidenceFiles: [],
        totalEvidenceInRound,
        filteredOutCount: totalEvidenceInRound,
        bugsMarkdown: "",
        zipBuffer: Buffer.alloc(0),
        estimatedZipBytes: 0,
        safety: {
          ok: true,
          scannedTextFiles: 0,
          imageFiles: [],
          cleanedLocalPaths: 0,
          findings: [],
          blockedReasons: [],
        },
      };
    }
    throw new CliError(
      "当前选中 0 个独立产品缺陷，未找到可导出的活跃缺陷。",
      2,
    );
  }

  const reqDescMap = extractCharterReqDescriptions(params.runDir);
  const materials = new Map<string, Buffer>();

  // Collect pruned evidence closure per bug and globally
  const bySourcePath = new Map<string, ExportEvidenceItem>();
  const bugEvidenceMap = new Map<string, Set<string>>();
  const blockedReasons: string[] = [];

  const registerEvidence = (
    bugId: string,
    relPathRaw: string,
    label: string,
    origin: ExportEvidenceItem["origin"],
    explicitKind?: DefectEvidenceKind,
  ) => {
    const cleanRel = relPathRaw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (containsSecret(label) || containsSecret(businessText(label))) {
      blockedReasons.push("证据标签含未脱敏内容");
      return;
    }
    const kind = explicitKind ?? inferEvidenceKind(cleanRel, label);
    const checked = validatedEvidence(params.runDir, params.round, cleanRel, kind);
    if ("error" in checked) {
      blockedReasons.push(checked.error);
      return;
    }
    // Plain .txt page snapshots also use the historical "log" evidence kind.
    if (/\.(?:log|jsonl)$/i.test(decodeURIComponent(cleanRel))) {
      blockedReasons.push(`${bugId} 的原始日志不能外发，请改用必要的脱敏业务证据`);
      return;
    }
    materials.set(cleanRel, checked.bytes);

    const set = bugEvidenceMap.get(bugId) ?? new Set<string>();
    set.add(cleanRel);
    bugEvidenceMap.set(bugId, set);

    const existing = bySourcePath.get(cleanRel);
    if (existing) {
      if (!existing.bugIds.includes(bugId)) existing.bugIds.push(bugId);
      return;
    }
    bySourcePath.set(cleanRel, {
      bugIds: [bugId],
      sourceRelPath: cleanRel,
      archivePath: "",
      label: businessText(label) || kindTagZh(kind),
      kind,
      size: checked.bytes.length,
      origin,
    });
  };

  for (const defect of selectedDefects) {
    // 1. Direct evidence on defect
    for (const ev of defect.evidence) {
      registerEvidence(defect.id, ev.path, ev.label, "defect", ev.kind);
    }
    // Use the same assertion/REQ matches as the decision. Shared cases still require
    // explicit attachments, even if the other card is outside the selected subset.
    for (const { caseId, cards, row, check } of review.failures) {
      if (!cards.some(card => card.id === defect.id)) continue;
      if (defects.some(d => d !== defect && d.cases.some(c => c.trim().toUpperCase() === caseId.toUpperCase()))) continue;
      const links = check ? check.evidence ?? []
        : !row.checks?.length && row.normalizedStatus === "fail" ? row.evidenceLinks : [];
      for (const ev of links) {
        if (defects.some(d => d !== defect && d.evidence.some(e => e.path === ev.target))) continue;
        registerEvidence(defect.id, ev.target, ev.label, "failed-assertion");
      }
    }
  }

  // Assign collision-safe archive paths inside evidence/
  const evidenceItems = Array.from(bySourcePath.values());
  const baseCounts = new Map<string, number>();
  for (const item of evidenceItems) {
    const base = basename(item.sourceRelPath);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const usedFlatNames = new Set<string>();
  for (const item of evidenceItems) {
    const base = basename(item.sourceRelPath);
    let targetName = base;
    if ((baseCounts.get(base) ?? 0) > 1 || usedFlatNames.has(targetName)) {
      const prefix = item.bugIds[0] ?? "EV";
      let candidate = `${prefix}-${base}`;
      let seq = 2;
      while (usedFlatNames.has(candidate)) {
        const ext = extname(base);
        const stem = ext ? base.slice(0, -ext.length) : base;
        candidate = `${prefix}-${stem}-${seq}${ext}`;
        seq += 1;
      }
      targetName = candidate;
    }
    usedFlatNames.add(targetName);
    item.archivePath = `evidence/${targetName}`;
  }

  // Build environment & version context (zero runId / round / unrelated local branch)
  const testDate = (roundObj.startedAt || new Date().toISOString()).slice(0, 10);
  const envFrontend = publicEndpoint(params.config.env.frontend_base_url);
  const envApi = publicEndpoint(params.config.env.api_base_url);
  const targetVersion = businessText(
    roundObj.targetRef ||
    (roundObj.deployedVersion && roundObj.deployedVersion !== "未知"
      ? roundObj.deployedVersion
      : ""));

  const renderHeaderAndContext = (defectsForDoc: StoredDefect[]): string[] => {
    const hasDefects = defectsForDoc.some(d => d.impactKind !== "advice");
    const hasAdvice = defectsForDoc.some(d => d.impactKind === "advice");
    const topic = hasAdvice ? (hasDefects ? "缺陷与体验建议" : "体验建议") : "缺陷";
    const header: string[] = [
      `# ${topic}交接：${title}`,
      "",
      `> **${deliveryStamp(delivery)}**`,
      "",
      `> **全轮提测建议**　${decision.headline}　${summaryText(decision.businessReason)}`,
      "",
      ...(hasAdvice ? ["> 体验建议供评估，采纳后再安排验证。", ""] : []),
      ...(hasDefects ? [
        "> **给开发 Agent 的缺陷处理指引**",
        "> 1. 请先对照证据复核黑盒观察。**预期依据以各缺陷列出的 PRD / 业务预期为准，请勿因现有代码逻辑而反向否定产品预期**。",
        "> 2. 建议优先阅读 `evidence/` 中的结构化 JSON（脱敏 API 请求/响应、DB 快照），再按需查看截图，在当前代码仓库中独立定位根因与影响面。",
        "> 3. 优先在本地源码定位并补充单元测试验证修复。如需在测试服复现，可参考下方测试服入口与接口信息（凭据请使用自己的测试账号）。修完后请逐条核对“修复验收标准”。",
        "",
      ] : []),
      "## 测试环境与版本参考",
      `- **测试日期**：${testDate}`,
    ];
    if (envFrontend) header.push(`- **前端地址**：\`${envFrontend}\``);
    if (envApi) header.push(`- **接口基址**：\`${envApi}\``);
    if (targetVersion) header.push(`- **被测目标版本**：\`${targetVersion}\``);
    if (
      roundObj.deployedVersion &&
      roundObj.deployedVersion !== "未知" &&
      roundObj.deployedVersion !== targetVersion
    ) {
      header.push(`- **部署版本说明**：${businessText(roundObj.deployedVersion)}`);
    }
    header.push("");

    if (defectsForDoc.length > 1) {
      header.push(`## ${topic}清单`);
      header.push("| 编号 | 严重度 | 涉及端 | 标题 | 证据 |");
      header.push("| --- | --- | --- | --- | --- |");
      for (const d of defectsForDoc) {
        const evCount = (bugEvidenceMap.get(d.id) ?? new Set()).size;
        header.push(
          `| ${d.id} | ${d.severity} | ${sideLabelZh(d.side)} | ${d.title.replace(/\|/g, "\\|")} | ${evCount} 项 |`,
        );
      }
      header.push("");
      header.push("---");
      header.push("");
    }
    return header;
  };

  // Assemble Markdown & ZIP entries
  const zipEntries: ZipEntryInput[] = [];
  const findings: SanitizeFinding[] = [];
  const imageFiles: string[] = [];
  let scannedTextFiles = 0;
  let cleanedLocalPaths = 0;

  const text = (raw: string) => {
    const cleaned = cleanLocalAbsolutePaths(raw);
    cleanedLocalPaths += cleaned.replacedCount;
    return businessText(cleaned.cleaned);
  };
  const list = (values: string[]) => values.map(text).filter(Boolean);
  const project = (d: StoredDefect): StoredDefect => {
    return {
      ...d, title: (d.impactKind === "advice" ? "体验建议 · " : "") + text(d.title),
      dimensions: list(d.dimensions), reqs: list(d.reqs), impact: text(d.impact),
      prdBasis: { ref: text(d.prdBasis.ref), excerpt: text(d.prdBasis.excerpt) },
      repro: {
        preconditions: text(d.repro.preconditions), roles: list(d.repro.roles), routes: list(d.repro.routes),
        apis: list(d.repro.apis), steps: list(d.repro.steps), dataNote: "",
      },
      actual: text(d.actual), expected: text(d.expected), acceptance: list(d.acceptance),
    };
  };
  const cards = selectedDefects.map(project);

  const buildBugBody = (d: StoredDefect, linkMapper: (archivePath: string) => string) => {
    const relSet = bugEvidenceMap.get(d.id) ?? new Set<string>();
    const items = Array.from(relSet)
      .map((rel) => bySourcePath.get(rel)!)
      .filter(Boolean);
    const enrichedApis: string[] = [];
    const enrichedRoles: string[] = [];
    for (const item of items) {
      if (item.kind === "api") {
        const info = inspectApiEvidenceJson(
          materials.get(item.sourceRelPath)!,
          envApi,
        );
        if (info.endpoint) enrichedApis.push(info.endpoint);
        if (info.role) enrichedRoles.push(info.role);
      }
    }
    return renderSingleBugSection({
      defect: d,
      evidenceItems: items,
      archivePrefixForLink: linkMapper,
      reqDescMap,
      enrichedApis,
      enrichedRoles,
    });
  };

  const addAttachment = (item: ExportEvidenceItem, name: string) => {
    const bytes = materials.get(item.sourceRelPath)!;
    if (item.kind === "screenshot") imageFiles.push(name);
    else {
      scannedTextFiles++;
      findings.push(...scanTextForSecrets(bytes.toString("utf8"), name));
    }
    zipEntries.push({ name, data: bytes });
  };

  let bugsMarkdown = "";
  if (layout === "flat") {
    const rawMd = [
      ...renderHeaderAndContext(cards),
      ...cards.map((d) => buildBugBody(d, (p) => p)),
    ].join("\n");
    const cleaned = cleanLocalAbsolutePaths(rawMd);
    cleanedLocalPaths += cleaned.replacedCount;
    bugsMarkdown = cleaned.cleaned;
    scannedTextFiles += 1;
    findings.push(...scanTextForSecrets(bugsMarkdown, "bugs.md"));
    zipEntries.push({ name: "bugs.md", data: bugsMarkdown });

    for (const item of evidenceItems) addAttachment(item, item.archivePath);
  } else {
    // Split layout: <BUG-ID>/bug.md + <BUG-ID>/evidence/<file>
    const combinedMdParts: string[] = [];
    for (const d of cards) {
      const relSet = bugEvidenceMap.get(d.id) ?? new Set<string>();
      const items = Array.from(relSet)
        .map((rel) => bySourcePath.get(rel)!)
        .filter(Boolean);
      const rawMd = [
        ...renderHeaderAndContext([d]),
        buildBugBody(d, (p) => `evidence/${basename(p)}`),
      ].join("\n");
      const cleaned = cleanLocalAbsolutePaths(rawMd);
      cleanedLocalPaths += cleaned.replacedCount;
      combinedMdParts.push(cleaned.cleaned);
      const mdEntryName = `${d.id}/bug.md`;
      scannedTextFiles += 1;
      findings.push(...scanTextForSecrets(cleaned.cleaned, mdEntryName));
      zipEntries.push({ name: mdEntryName, data: cleaned.cleaned });

      for (const item of items) addAttachment(item, d.id + "/" + item.archivePath);
    }
    bugsMarkdown = combinedMdParts.join("\n\n---\n\n");
  }

  const safetyOk = findings.length === 0 && blockedReasons.length === 0;
  const safety: ExportSafetyResult = {
    ok: safetyOk,
    scannedTextFiles,
    imageFiles,
    cleanedLocalPaths,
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

  const zipBuffer = safetyOk ? createZipBuffer(zipEntries) : Buffer.alloc(0);
  const fileName =
    selectedDefects.length === 1
      ? `${cards[0]!.id}-${safeSlugForFile(safetyOk ? cards[0]!.title : "缺陷")}.zip`
      : `缺陷包-${safeSlugForFile(title)}.zip`;

  return {
    delivery,
    fileName,
    layout,
    defectSource: review.defectSource,
    allDefects,
    includedDefects: allDefects.filter(d => selectedDefects.some(c => c.id === d.id)),
    evidenceFiles: evidenceItems,
    totalEvidenceInRound,
    filteredOutCount: Math.max(0, totalEvidenceInRound - evidenceItems.length),
    bugsMarkdown: safetyOk ? bugsMarkdown : "",
    zipBuffer,
    estimatedZipBytes: zipBuffer.length,
    safety,
  };
}

/**
 * Pure string generator for local self-fixing (ZERO disk files created).
 */
export function buildLocalFixPrompt(params: {
  reportPath: string;
  evidenceDir: string;
  defect: StoredDefect;
}): string {
  const lines = [
    `请帮我核实并修复以下在本地黑盒自测中确认的产品缺陷：${params.defect.id}（${params.defect.title}）。`,
    `1. 请直接阅读本机测试报告中的 ${params.defect.id} 卡片：${params.reportPath}`,
    `2. 关联证据目录位于：${params.evidenceDir}${params.defect.evidence.length > 0 ? `（重点查看：${params.defect.evidence.map((e) => basename(e.path)).join("、")}）` : ""}`,
    `3. 预期依据以报告中的 PRD / 已确认业务预期为准，请勿因现有代码逻辑反向否定产品预期；若包含排查线索，仅供参考，请以当前分支源码独立核实根因。`,
    `4. 定位根因后请实施修复、补充对应单元测试或本地验证，并逐项核对修复验收标准。`,
  ];
  return lines.join("\n");
}
