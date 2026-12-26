import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { loadCaseResultsFile } from "./case-store.js";
import {
  inferEvidenceKind,
  resolveRoundDefects,
  severityLabelZh,
  sideLabelZh,
  type DefectEvidenceKind,
  type StoredDefect,
} from "./defect-store.js";
import {
  deliveryStamp,
  isExportableEvidence,
  withExportDelivery,
  type ExportDelivery,
  type ExportRequest,
} from "./export-delivery.js";
import { loadRunFile } from "./run-store.js";
import {
  cleanLocalAbsolutePaths,
  isForbiddenExportRelPath,
  isScannableTextFile,
  scanTextForSecrets,
  type SanitizeFinding,
} from "./sanitizer.js";
import { readStepLog } from "./step-log.js";
import { createZipBuffer, type ZipEntryInput } from "./zip-writer.js";
import { CliError } from "../utils/output.js";

export interface ExportEvidenceItem {
  bugIds: string[];
  sourceRelPath: string;
  archivePath: string;
  label: string;
  kind: DefectEvidenceKind;
  size: number;
  origin: "defect" | "failed-assertion" | "manual";
}

export interface ExportSafetyResult {
  ok: boolean;
  scannedTextFiles: number;
  imageFiles: string[];
  cleanedLocalPaths: number;
  findings: SanitizeFinding[];
  blockedReasons: string[];
}

export interface BugsExportResult {
  delivery: ExportDelivery;
  fileName: string;
  layout: "flat" | "split";
  defectSource: "defects-json" | "report-md-legacy" | "none";
  allDefects: StoredDefect[];
  includedDefects: StoredDefect[];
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
  for (const entry of readdirSync(dirPath)) {
    const full = join(dirPath, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      total += countFilesRecursive(full);
    } else if (st.isFile()) {
      total += 1;
    }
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

function inspectApiEvidenceJson(
  absPath: string,
  apiBaseUrl?: string,
): { endpoint?: string; role?: string } {
  if (extname(absPath).toLowerCase() !== ".json") return {};
  try {
    const raw = JSON.parse(readFileSync(absPath, "utf8")) as Record<string, unknown>;
    const req = raw.request as Record<string, unknown> | undefined;
    const meta = raw.meta as Record<string, unknown> | undefined;
    const auth = meta?.auth as Record<string, unknown> | undefined;
    let endpoint: string | undefined;
    if (req && typeof req.method === "string" && typeof req.url === "string") {
      let pathPart = req.url;
      if (apiBaseUrl && pathPart.startsWith(apiBaseUrl)) {
        pathPart = pathPart.slice(apiBaseUrl.length) || "/";
      } else {
        try {
          pathPart = new URL(pathPart).pathname;
        } catch {
          // keep as is
        }
      }
      endpoint = `${req.method.toUpperCase()} ${pathPart}`;
    }
    const role = typeof auth?.role === "string" ? auth.role : undefined;
    return { endpoint, role };
  } catch {
    return {};
  }
}

function extractStepExcerpt(
  runDir: string,
  round: string,
  cases: string[],
): string[] {
  if (cases.length === 0) return [];
  const steps = readStepLog(runDir, round);
  if (steps.length === 0) return [];
  const caseSet = new Set(cases.map((c) => c.toUpperCase()));
  const matched = steps.filter(
    (s) => s.round === round && s.case && caseSet.has(s.case.toUpperCase()) && !s.event,
  );
  if (matched.length === 0) return [];
  const trimmed = matched.slice(-12);
  return trimmed.map((s, idx) => {
    const kind = (s.kind ?? "step").toUpperCase();
    const { cleaned } = cleanLocalAbsolutePaths(s.action);
    const status = s.ok ? "OK" : "FAIL";
    const note = s.note ? `（${cleanLocalAbsolutePaths(s.note).cleaned}）` : "";
    return `${idx + 1}. \`${kind}\` ${cleaned} -> ${status}${note}`;
  });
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
      return "日志";
    case "other":
      return "附件";
  }
}

function renderSingleBugSection(params: {
  defect: StoredDefect;
  evidenceItems: ExportEvidenceItem[];
  archivePrefixForLink: (archivePath: string) => string;
  reqDescMap: Map<string, string>;
  stepExcerpt: string[];
  enrichedApis: string[];
  enrichedRoles: string[];
}): string {
  const { defect: d } = params;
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
  lines.push("### 1. 预期依据（PRD / 业务预期）");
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
        const desc = params.reqDescMap.get(r);
        return desc ? `${r}：${desc}` : "";
      })
      .filter(Boolean);
    if (snippets.length > 0) {
      lines.push(`- **需求要点摘录**：${snippets.join("；")}`);
    }
  }
  lines.push("");

  // 2. Reproduction Info (Local + Test Env Reference, Zero Credentials)
  lines.push("### 2. 复现信息");
  if (d.repro.preconditions) {
    lines.push(`- **前置条件**：${d.repro.preconditions}`);
  }
  const allRoles = Array.from(new Set([...d.repro.roles, ...params.enrichedRoles]));
  if (allRoles.length > 0) {
    lines.push(`- **测试角色**：${allRoles.map((r) => `\`${r}\``).join("、")}（测试凭据请自备）`);
  }
  const allApis = Array.from(new Set([...d.repro.apis, ...params.enrichedApis]));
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
  if (d.repro.dataNote) {
    lines.push(`- **复现数据说明**：${d.repro.dataNote}`);
  }
  lines.push("");

  // 3. Black-box observations
  lines.push("### 3. 黑盒观察");
  lines.push(`- **预期**：${d.expected || "见上述 PRD 预期依据"}`);
  lines.push(`- **实际**：${d.actual || "详见下方证据链"}`);
  lines.push("");

  // 4. Evidence Chain (Sort JSON/DB first for CLI Dev Agents, then screenshots)
  lines.push("### 4. 证据链");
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
  } else {
    lines.push("- 无额外附件，请参考上方复现步骤与实测事实。");
  }
  lines.push("");

  // Optional step trajectory excerpt
  if (params.stepExcerpt.length > 0) {
    lines.push(`<details>`);
    lines.push(`<summary>关键操作轨迹摘要（共 ${params.stepExcerpt.length} 步）</summary>`);
    lines.push("");
    lines.push(...params.stepExcerpt);
    lines.push("");
    lines.push(`</details>`);
    lines.push("");
  }

  // 5. Acceptance Criteria
  lines.push("### 5. 修复验收标准");
  if (d.acceptance.length > 0) {
    for (const acc of d.acceptance) {
      lines.push(`- [ ] ${acc}`);
    }
  } else {
    lines.push("- [ ] 按上述 PRD 预期复测通过，且不破坏相邻业务路径");
  }
  lines.push("");

  // 6. Optional Code Hints (strictly separated from facts)
  if (d.codeHints.inspected && (d.codeHints.summary || d.codeHints.files.length > 0)) {
    lines.push("### 6. 初步排查线索（仅供参考，请以当前分支源码核实）");
    if (d.codeHints.summary) {
      lines.push(d.codeHints.summary);
    }
    if (d.codeHints.files.length > 0) {
      lines.push(`- 参考文件：${d.codeHints.files.map((f) => `\`${f}\``).join("、")}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

interface BugsExportParams extends ExportRequest {
  bugIds?: string[];
  layout?: "flat" | "split";
  extraEvidence?: string[];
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

  const title = extractTitleFromCharter(params.runDir, runFile.slug || runFile.runId);
  const resolved = resolveRoundDefects({ runDir: params.runDir, round: params.round });
  const allDefects = resolved.defects;
  const layout = params.layout ?? "flat";

  let selectedDefects: StoredDefect[];
  if (params.bugIds && params.bugIds.length > 0) {
    const wanted = new Set(params.bugIds.map((id) => id.trim().toUpperCase()));
    selectedDefects = allDefects.filter((d) => wanted.has(d.id.toUpperCase()));
    const missing = [...wanted].filter(
      (w) => !selectedDefects.some((d) => d.id.toUpperCase() === w),
    );
    if (missing.length > 0) {
      throw new CliError(`Defect ID(s) not found in ${params.round}: ${missing.join(", ")}`, 2);
    }
  } else {
    // Default: active (non-fixed, non-wontfix) defects
    selectedDefects = allDefects.filter(
      (d) => d.status !== "fixed" && d.status !== "wontfix",
    );
    if (selectedDefects.length === 0 && allDefects.length > 0) {
      selectedDefects = allDefects;
    }
  }

  const totalEvidenceInRound = countFilesRecursive(
    join(params.runDir, "evidence", params.round),
  );

  if (selectedDefects.length === 0) {
    if (params.allowEmpty) {
      return {
        delivery,
        fileName: `缺陷包-${safeSlugForFile(title)}.zip`,
        layout,
        defectSource: resolved.source,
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
      `当前轮次未发现可导出的活跃缺陷（共 0 个独立产品缺陷），已取消生成空缺陷包。`,
      2,
    );
  }

  const caseResults = loadCaseResultsFile(params.runDir, params.round);
  const caseMap = new Map(caseResults.cases.map((c) => [c.id.toUpperCase(), c]));
  const reqDescMap = extractCharterReqDescriptions(params.runDir);

  // Collect pruned evidence closure per bug and globally
  const bySourcePath = new Map<string, ExportEvidenceItem>();
  const bugEvidenceMap = new Map<string, Set<string>>();
  const blockedReasons: string[] = [];

  const registerEvidence = (
    bugId: string,
    relPathRaw: string,
    label: string,
    origin: "defect" | "failed-assertion" | "manual",
    explicitKind?: DefectEvidenceKind,
  ) => {
    const cleanRel = relPathRaw.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (!cleanRel) return;
    if (isForbiddenExportRelPath(cleanRel)) {
      blockedReasons.push(`禁止外发的受限路径引用：${cleanRel}`);
      return;
    }
    const absPath = resolve(params.runDir, cleanRel);
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      return;
    }
    if (!isExportableEvidence(params.runDir, absPath)) {
      blockedReasons.push(`证据路径越界或指向受限文件：${cleanRel}`);
      return;
    }

    const set = bugEvidenceMap.get(bugId) ?? new Set<string>();
    set.add(cleanRel);
    bugEvidenceMap.set(bugId, set);

    const existing = bySourcePath.get(cleanRel);
    if (existing) {
      if (!existing.bugIds.includes(bugId)) existing.bugIds.push(bugId);
      return;
    }
    const kind = explicitKind ?? inferEvidenceKind(cleanRel, label);
    bySourcePath.set(cleanRel, {
      bugIds: [bugId],
      sourceRelPath: cleanRel,
      archivePath: "",
      label: label || basename(cleanRel),
      kind,
      size: statSync(absPath).size,
      origin,
    });
  };

  for (const defect of selectedDefects) {
    // 1. Direct evidence on defect
    for (const ev of defect.evidence) {
      registerEvidence(defect.id, ev.path, ev.label, "defect", ev.kind);
    }
    // 2. Failed assertion & failed case evidence from case-results
    for (const scId of defect.cases) {
      const sc = caseMap.get(scId.toUpperCase());
      if (!sc) continue;
      for (const chk of sc.checks ?? []) {
        if (chk.status !== "fail") continue;
        for (const ev of chk.evidence ?? []) {
          registerEvidence(defect.id, ev.path, ev.label, "failed-assertion");
        }
      }
      if (sc.status === "失败") {
        for (const ev of sc.evidence ?? []) {
          registerEvidence(defect.id, ev.path, ev.label, "failed-assertion");
        }
      }
    }
  }

  for (const extra of params.extraEvidence ?? []) {
    const targetBug = selectedDefects[0]!.id;
    registerEvidence(targetBug, extra, basename(extra), "manual");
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
  const envFrontend = params.config.env.frontend_base_url;
  const envApi = params.config.env.api_base_url;
  const targetVersion =
    roundObj.targetRef ||
    (roundObj.deployedVersion && roundObj.deployedVersion !== "未知"
      ? roundObj.deployedVersion
      : "");

  const renderHeaderAndContext = (defectsForDoc: StoredDefect[]): string[] => {
    const header: string[] = [
      `# 缺陷交接：${title}`,
      "",
      `> **${deliveryStamp(delivery)}**`,
      "",
      "> **给开发 Agent 的处理指引**",
      "> 1. 请先对照证据复核黑盒观察。**预期依据以各缺陷列出的 PRD / 业务预期为准，请勿因现有代码逻辑而反向否定产品预期**。",
      "> 2. 建议优先阅读 `evidence/` 中的结构化 JSON（脱敏 API 请求/响应、DB 快照），再按需查看截图，在当前代码仓库中独立定位根因与影响面。",
      "> 3. 若包含“初步排查线索”，其内容仅供参考，请以当前分支源码为准。",
      "> 4. 优先在本地源码定位并补充单元测试验证修复；如需在测试服复现，可参考下方测试服入口与接口信息（凭据请使用自己的测试账号）。修完后请逐条核对“修复验收标准”。",
      "",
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
      header.push(`- **部署版本说明**：${roundObj.deployedVersion}`);
    }
    header.push("");

    if (defectsForDoc.length > 1) {
      header.push("## 缺陷清单");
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
          resolve(params.runDir, item.sourceRelPath),
          envApi,
        );
        if (info.endpoint) enrichedApis.push(info.endpoint);
        if (info.role) enrichedRoles.push(info.role);
      }
    }
    const stepExcerpt = extractStepExcerpt(params.runDir, params.round, d.cases);
    return renderSingleBugSection({
      defect: d,
      evidenceItems: items,
      archivePrefixForLink: linkMapper,
      reqDescMap,
      stepExcerpt,
      enrichedApis,
      enrichedRoles,
    });
  };

  let bugsMarkdown = "";
  if (layout === "flat") {
    const rawMd = [
      ...renderHeaderAndContext(selectedDefects),
      ...selectedDefects.map((d) => buildBugBody(d, (p) => p)),
    ].join("\n");
    const cleaned = cleanLocalAbsolutePaths(rawMd);
    cleanedLocalPaths += cleaned.replacedCount;
    bugsMarkdown = cleaned.cleaned;
    scannedTextFiles += 1;
    findings.push(...scanTextForSecrets(bugsMarkdown, "bugs.md"));
    zipEntries.push({ name: "bugs.md", data: bugsMarkdown });

    for (const item of evidenceItems) {
      const absPath = resolve(params.runDir, item.sourceRelPath);
      const rawBuf = readFileSync(absPath);
      if (isScannableTextFile(absPath)) {
        const txt = rawBuf.toString("utf8");
        scannedTextFiles += 1;
        findings.push(...scanTextForSecrets(txt, item.archivePath));
      } else if (item.kind === "screenshot") {
        imageFiles.push(item.archivePath);
      }
      zipEntries.push({ name: item.archivePath, data: rawBuf });
    }
  } else {
    // Split layout: <BUG-ID>/bug.md + <BUG-ID>/evidence/<file>
    const combinedMdParts: string[] = [];
    for (const d of selectedDefects) {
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

      const seenPerBug = new Set<string>();
      for (const item of items) {
        const absPath = resolve(params.runDir, item.sourceRelPath);
        const rawBuf = readFileSync(absPath);
        const base = basename(item.archivePath);
        if (seenPerBug.has(base)) continue;
        seenPerBug.add(base);
        const entryName = `${d.id}/evidence/${base}`;
        if (isScannableTextFile(absPath)) {
          scannedTextFiles += 1;
          findings.push(...scanTextForSecrets(rawBuf.toString("utf8"), entryName));
        } else if (item.kind === "screenshot") {
          imageFiles.push(entryName);
        }
        zipEntries.push({ name: entryName, data: rawBuf });
      }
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
      ? `${selectedDefects[0]!.id}-${safeSlugForFile(selectedDefects[0]!.title)}.zip`
      : `缺陷包-${safeSlugForFile(title)}.zip`;

  return {
    delivery,
    fileName,
    layout,
    defectSource: resolved.source,
    allDefects,
    includedDefects: selectedDefects,
    evidenceFiles: evidenceItems,
    totalEvidenceInRound,
    filteredOutCount: Math.max(0, totalEvidenceInRound - evidenceItems.length),
    bugsMarkdown,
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
