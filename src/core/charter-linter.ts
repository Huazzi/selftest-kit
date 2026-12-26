export type ProductDimension = "FUNC" | "RULE" | "ERR" | "VIEW" | "CONS";

export interface CharterLintIssue {
  code:
    | "MISSING_CASE_TABLE"
    | "EMPTY_EXPECTATION_SOURCE"
    | "SOURCE_CODE_AS_EXPECTATION"
    | "UNKNOWN_REQ_REFERENCE"
    | "MISSING_REQ_LIST"
    | "MISSING_PLAN"
    | "INVALID_PLAN"
    | "CORE_ESTIMATE_UNCLEAR"
    | "CORE_SCOPE_OVER_BUDGET"
    | "CORE_BUDGET_EXCEEDS_EXEC_WINDOW"
    | "SCENARIO_TOO_COARSE"
    | "RISK_CLASS_UNREPRESENTED_IN_CORE"
    | "UNCOVERED_REQUIREMENT";
  severity: "error" | "warning";
  caseId?: string;
  reqId?: string;
  message: string;
}

export interface PlannedCharterCase {
  id: string;
  group: string;
  scope: string;
  condition?: string;
  data?: string;
  independentCheck?: string;
  reqCount: number;
}

export interface CharterCaseMeta {
  title: string;
  dimensions: ProductDimension[];
  expectationSource: string;
}

export interface CharterLintResult {
  ok: boolean;
  totalReqs: number;
  coveredReqs: string[];
  uncoveredReqs: string[];
  totalCases: number;
  caseReqs?: Record<string, string[]>;
  caseMeta?: Record<string, CharterCaseMeta>;
  plan?: {
    coreGroups: string[];
    coreCasesCount: number;
    coreCases: Array<{ id: string; group: string; data?: string; independentCheck?: string }>;
    allCases: PlannedCharterCase[];
    conditionalGroups: string[];
    conditionalCasesCount: number;
    deferredCasesCount: number;
    pendingCasesCount: number;
    coreReqs: string[];
    conditionalOnlyReqs: string[];
    deferredOnlyReqs: string[];
    outsideCoreReqs: string[];
    targetMin: number;
    execWindowMin: number;
    groupEstimates: GroupEstimate[];
    estimatedCoreMin?: number;
  };
  dimensionCounts: Record<ProductDimension, number>;
  pendingConfirmCases: Array<{ caseId: string; title: string }>;
  errors: CharterLintIssue[];
  warnings: CharterLintIssue[];
}

const VALID_DIMENSIONS: ProductDimension[] = [
  "FUNC",
  "RULE",
  "ERR",
  "VIEW",
  "CONS",
];

// Detects source-code paths/symbols mistakenly cited as expectation source ("实现自证")
const SOURCE_CODE_LEAK_RE =
  /(?:^|[\s`(/])(?:src\/(?:main|test)\/|backend:|frontend:|com\/[a-z]+\/|[A-Za-z0-9_]+\.(?:java|kt|ts|tsx|js|jsx|vue|py|go|cs|xml|sql)(?::\d+)?|[A-Za-z0-9]+(?:Controller|ServiceImpl|Service|Mapper|Repository|Entity|DTO|VO)\b)/i;

function splitMarkdownRow(row: string): string[] {
  return row
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim());
}

function extractDefinedReqs(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const reqs = new Set<string>();
  let inReqSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s+/.test(trimmed)) {
      inReqSection = /需求点|需求清单|需求追溯|PRD\s*需求/i.test(trimmed);
      continue;
    }
    if (inReqSection) {
      // Table row `| REQ-01 | ...` or bullet `- REQ-01：...` / `- **REQ-01** ...`
      const m = trimmed.match(/^(?:\|\s*|\-\s+)?\*?\*?(REQ-\d+)\*?\*?/i);
      if (m?.[1]) {
        reqs.add(m[1].toUpperCase());
      }
    }
  }

  return Array.from(reqs).sort();
}

function findCaseTable(markdown: string) {
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length - 2; i += 1) {
    const line = lines[i]!.trim();
    if (!line.startsWith("|")) continue;
    const sep = lines[i + 1]?.trim() ?? "";
    if (!/^\|[\s:|-]+\|$/.test(sep)) continue;

    const headers = splitMarkdownRow(line);
    const hasCaseCol = headers.some((h) => /用例|编号|场景/.test(h));
    const hasSourceCol = headers.some((h) => /预期来源|依据/.test(h));
    if (!hasCaseCol || !hasSourceCol) continue;

    const caseColIdx = Math.max(0, headers.findIndex((h) => /用例|编号/.test(h)));
    const rows = [];
    for (let r = i + 2; r < lines.length; r += 1) {
      const rowLine = lines[r]!.trim();
      if (!rowLine.startsWith("|")) break;
      const cells = splitMarkdownRow(rowLine);
      if (cells.length > 0 && cells.some((c) => c.length > 0)) {
        const caseId = (cells[caseColIdx] ?? "").replace(/\*\*/g, "").trim();
        rows.push({ cells, line: r + 1, caseId, shortId: caseId.split(/\s+/)[0]! });
      }
    }
    return { headers, rows };
  }
  return null;
}

function detectTargetMinFromCharter(markdown: string): number {
  for (const line of markdown.split(/\r?\n/)) {
    if (!/(?:执行至交付目标|目标(?:执行|有效测试)?时间|核证交付目标)/.test(line)) continue;
    // Ignore unedited template placeholder like "<15 / 30 / 自定义> 分钟"
    if (/15\s*\/\s*30/.test(line)) continue;
    const m = line.match(/(\d{1,3})\s*分钟/);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 5 && n <= 120) return n;
    }
  }
  return 30;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface GroupEstimate {
  group: string;
  minutes: number;
  source: "table" | "inline";
  line: number;
}

function coreEstimates(markdown: string, groups: Set<string>, warnings: CharterLintIssue[]) {
  const lines = markdown.split(/^##\s*(?:PRD\s*需求点|业务场景用例)/m)[0]!.split(/\r?\n/);
  const estimates: GroupEstimate[] = [];
  let table: { group: number; minutes: number } | undefined;
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim().replaceAll("**", "");
    const cells = line.startsWith("|") ? splitMarkdownRow(line) : undefined;
    if (!cells) table = undefined;
    if (cells && /^\s*\|[\s:|-]+\|\s*$/.test(lines[index + 1] ?? "")) {
      table = {
        group: cells.findIndex(c => /^(执行组|核心组|组号|组别|组)$/.test(c)),
        minutes: cells.findIndex(c => /^(预计耗时|估时|预计时间|耗时|预算|时间预算)([（(]分钟[）)])?$/.test(c)),
      };
      continue;
    }
    for (const group of groups) {
      const escaped = escapeRegExp(group);
      let match: RegExpMatchArray | null;
      if (cells) {
        // Legacy two-column rows may lack a header. Never scan data-cost tables.
        const name = cells[table?.group ?? 0] ?? "";
        if (!new RegExp("^" + escaped + "(?:$|\\s)").test(name)) continue;
        const value = cells[table?.minutes ?? (cells.length === 2 ? 1 : -1)];
        match = value?.match(/^(\d{1,3})\s*(?:分钟)?$/) ?? null;
      } else {
        match = line.match(new RegExp("(?:^|[\\s（(、，,;；])" + escaped + "(?![A-Za-z0-9_])" +
          "(?:\\s*[：:（(]?\\s*|[：:][^；;]*?估时\\s*)(\\d{1,3})\\s*分钟"));
      }
      const minutes = Number(match?.[1]);
      if (minutes > 0 && minutes <= 120) {
        estimates.push({ group, minutes, source: cells ? "table" : "inline", line: index + 1 });
      }
    }
  }

  const chosen: GroupEstimate[] = [];
  for (const group of groups) {
    const matches = estimates.filter(e => e.group === group);
    const selected = matches.find(e => e.source === "table") ?? matches[0];
    if (!selected || matches.some(e => e.minutes !== selected.minutes)) {
      warnings.push({
        code: "CORE_ESTIMATE_UNCLEAR", severity: "warning",
        message: selected
          ? group + " 估时冲突，请核对行号与分钟数：" + matches.map(e => e.line + "/" + e.minutes).join("、")
          : group + " 缺少明确估时，请在执行组表中填写预计耗时。",
      });
    } else chosen.push(selected);
  }
  return {
    groupEstimates: estimates,
    estimatedCoreMin: groups.size && chosen.length === groups.size
      ? chosen.reduce((sum, e) => sum + e.minutes, 0) : undefined,
  };
}

const MAX_REQS_PER_SCENARIO = 6;
const CROSS_ENTRY_HINT_RE = /入口|汇总|学情|作答记录|收藏|候选|举一反三|跨端|多入口/;

export function lintCharterMarkdown(
  markdown: string,
  options?: { targetMin?: number },
): CharterLintResult {
  const errors: CharterLintIssue[] = [];
  const warnings: CharterLintIssue[] = [];
  const dimensionCounts: Record<ProductDimension, number> = {
    FUNC: 0,
    RULE: 0,
    ERR: 0,
    VIEW: 0,
    CONS: 0,
  };
  const pendingConfirmCases: Array<{ caseId: string; title: string }> = [];

  const definedReqs = extractDefinedReqs(markdown);
  if (definedReqs.length === 0) {
    warnings.push({
      code: "MISSING_REQ_LIST",
      severity: "warning",
      message:
        "charter.md 未检测到编号需求点列表（REQ-01..REQ-N）。建议在清单前段拆解 PRD 需求点以建立完整需求追溯矩阵。",
    });
  }

  const caseTable = findCaseTable(markdown);
  if (!caseTable || caseTable.rows.length === 0) {
    errors.push({
      code: "MISSING_CASE_TABLE",
      severity: "error",
      message:
        "charter.md 缺少包含「用例/编号」与「预期来源」列的用例表，无法执行机械校验。",
    });
    return {
      ok: false,
      totalReqs: definedReqs.length,
      coveredReqs: [],
      uncoveredReqs: definedReqs,
      totalCases: 0,
      dimensionCounts,
      pendingConfirmCases,
      errors,
      warnings,
    };
  }

  const { headers, rows } = caseTable;
  // Check the whole table before assigning any ID to a scope, REQ or title.
  const firstLines = new Map<string, number>();
  const duplicates = new Set<string>();
  for (const { shortId, line } of rows) {
    if (!shortId) continue;
    const first = firstLines.get(shortId);
    if (first === undefined) {
      firstLines.set(shortId, line);
    } else {
      duplicates.add(shortId);
      errors.push({ code: "INVALID_PLAN", severity: "error", caseId: shortId,
        message: `用例编号 ${shortId} 重复，见 charter.md 第 ${first} 行和第 ${line} 行。请为每个场景分配唯一编号。` });
    }
  }
  const titleColIdx = headers.findIndex((h) => /场景|名称|步骤|要点|标题/.test(h));
  const reqColIdx = headers.findIndex((h) => /需求点|对应\s*PRD|REQ/i.test(h));
  const dimColIdx = headers.findIndex((h) => /维度|标签/.test(h));
  const sourceColIdx = headers.findIndex((h) => /预期来源|依据/.test(h));

  const definedReqSet = new Set(definedReqs);
  const coveredReqSet = new Set<string>();
  const caseReqs: Record<string, string[]> = Object.create(null);
  const caseMeta: Record<string, CharterCaseMeta> = Object.create(null);
  const groupIndex = headers.indexOf("执行组");
  const scopeIndex = headers.indexOf("安排");
  const conditionIndex = headers.indexOf("前提或暂缓原因");
  const dataIndex = headers.indexOf("数据安排");
  const independentIndex = headers.indexOf("可独立验证");
  const hasPlan = groupIndex >= 0 || scopeIndex >= 0;
  const coreGroups = new Set<string>();
  const conditionalGroups = new Set<string>();
  const coreReqs = new Set<string>();
  const conditionalReqs = new Set<string>();
  const deferredReqs = new Set<string>();
  const coreCases: NonNullable<CharterLintResult["plan"]>["coreCases"] = [];
  const allCases: PlannedCharterCase[] = [];
  let conditionalCasesCount = 0;
  let deferredCasesCount = 0;
  let pendingCasesCount = 0;
  let coreConsCount = 0;
  let coreCrossEntryCount = 0;
  let conditionalCrossEntryCount = 0;
  const targetMin = options?.targetMin ?? detectTargetMinFromCharter(markdown);
  const execWindowMin = Math.round(targetMin * 0.85);
  if (!hasPlan) {
    warnings.push({ code: "MISSING_PLAN", severity: "warning",
      message: "旧清单未区分执行组和本轮安排，引用需求不代表本轮能验证。" });
  }

  for (const { cells, caseId, shortId } of rows) {
    if (!caseId) continue;
    const duplicate = duplicates.has(shortId);

    const title =
      titleColIdx >= 0 ? (cells[titleColIdx] ?? "").trim() : caseId;
    const sourceRaw =
      sourceColIdx >= 0 ? (cells[sourceColIdx] ?? "").replace(/\*\*/g, "").trim() : "";
    const scope = cells[scopeIndex]?.trim();

    // 1. Expectation source must not be empty
    if (!sourceRaw || /^[-—–/\\]+$|^无$|^N\/A$/i.test(sourceRaw)) {
      errors.push({
        code: "EMPTY_EXPECTATION_SOURCE",
        severity: "error",
        caseId,
        message: `用例 ${caseId} 缺少「预期来源」（必须填写 PRD 章节、REQ-xx、EXP-xxx 或标为「待确认」）。`,
      });
    } else {
      // 2. Expectation source MUST NOT cite source code (prevents "实现自证")
      if (SOURCE_CODE_LEAK_RE.test(sourceRaw)) {
        errors.push({
          code: "SOURCE_CODE_AS_EXPECTATION",
          severity: "error",
          caseId,
          message: `用例 ${caseId} 的「预期来源」引用了代码实现（"${sourceRaw}"）。业务预期严禁以源码为依据，请改为 PRD 章节 / REQ-xx / EXP-xxx，无产品依据的标为「待确认」。`,
        });
      }

      if (scope === "待确认" || /待确认/.test(sourceRaw)) {
        pendingConfirmCases.push({ caseId, title });
      }
    }

    // 3. Requirement traceability check (REQ-xx)
    const reqScanText = [
      reqColIdx >= 0 ? (cells[reqColIdx] ?? "") : "",
      sourceRaw,
    ].join(" ");
    const reqMatches = reqScanText.match(/\bREQ-\d+\b/gi) ?? [];
    const rowReqs = [...new Set(reqMatches.map(r => r.toUpperCase()).filter(r => definedReqSet.has(r)))];
    const group = cells[groupIndex]?.trim();
    const dimText =
      dimColIdx >= 0 ? (cells[dimColIdx] ?? "").toUpperCase() : caseId.toUpperCase();
    const hasConsDim = /\bCONS\b/.test(dimText);
    const hasCrossEntryHint = CROSS_ENTRY_HINT_RE.test(title);
    if (hasPlan) {
      const valid = (v?: string) => v && !/^(?:[-—<>]+|<[^>]+>)$/.test(v);
      const condition = cells[conditionIndex]?.trim();
      const data = cells[dataIndex]?.trim();
      const independentCheck = cells[independentIndex]?.trim();
      if (!valid(group) || !valid(condition) ||
          !["核心", "条件", "暂缓", "待确认"].includes(scope ?? "") ||
          (/待确认/.test(sourceRaw) && scope !== "待确认")) {
        errors.push({ code: "INVALID_PLAN", severity: "error", caseId,
          message: `${caseId} 请填写执行组、安排（核心/条件/暂缓/待确认）及前提或暂缓原因，口径未定不能列为可执行。` });
      } else if (!duplicate) {
        allCases.push({
          id: shortId,
          group: group!,
          scope: scope!,
          condition,
          data,
          independentCheck,
          reqCount: rowReqs.length,
        });
        if (scope === "核心") {
          coreGroups.add(group!);
          if ((dataIndex >= 0 && !valid(data)) || (independentIndex >= 0 && !valid(independentCheck))) {
            errors.push({ code: "INVALID_PLAN", severity: "error", caseId,
              message: `${shortId} 请说明数据安排与可独立验证的断言。必须新建时可写“无，需本轮写入”。` });
          }
          coreCases.push({ id: shortId, group: group!, data, independentCheck });
          for (const req of reqMatches) coreReqs.add(req.toUpperCase());
          if (hasConsDim) coreConsCount += 1;
          if (hasCrossEntryHint) coreCrossEntryCount += 1;
        } else if (scope === "条件") {
          conditionalGroups.add(group!);
          conditionalCasesCount += 1;
          for (const req of reqMatches) conditionalReqs.add(req.toUpperCase());
          if (hasCrossEntryHint) conditionalCrossEntryCount += 1;
        } else if (scope === "暂缓") {
          deferredCasesCount += 1;
          for (const req of reqMatches) deferredReqs.add(req.toUpperCase());
        } else if (scope === "待确认") {
          pendingCasesCount += 1;
          for (const req of reqMatches) deferredReqs.add(req.toUpperCase());
        }

        if ((scope === "核心" || scope === "条件") && rowReqs.length > MAX_REQS_PER_SCENARIO) {
          warnings.push({
            code: "SCENARIO_TOO_COARSE",
            severity: "warning",
            caseId: shortId,
            message: `用例 ${shortId}（${scope}）单条挂载了 ${rowReqs.length} 个 REQ（建议 ≤ ${MAX_REQS_PER_SCENARIO}），粒度过粗容易把通过、失败与未闭环混成一条结果；请按页面或接口上下文拆分为多条独立场景。`,
          });
        }
      }
    }
    for (const rawReq of reqMatches) {
      const reqId = rawReq.toUpperCase();
      if (definedReqs.length > 0 && !definedReqSet.has(reqId)) {
        errors.push({
          code: "UNKNOWN_REQ_REFERENCE",
          severity: "error",
          caseId,
          reqId,
          message: `用例 ${caseId} 引用了未在需求点列表中定义的 ${reqId}。`,
        });
      } else if (!duplicate) {
        coveredReqSet.add(reqId);
      }
    }

    // 4. Dimension tags (FUNC / RULE / ERR / VIEW / CONS)
    const rowDims: ProductDimension[] = [];
    for (const d of VALID_DIMENSIONS) {
      if (new RegExp(`\\b${d}\\b`).test(dimText)) {
        dimensionCounts[d] += 1;
        rowDims.push(d);
      }
    }
    if (duplicate) continue;
    caseReqs[shortId] = rowReqs;
    caseMeta[shortId] = {
      title,
      dimensions: rowDims,
      expectationSource: sourceRaw,
    };
  }

  const coveredReqs = definedReqs.filter((r) => coveredReqSet.has(r));
  const uncoveredReqs = definedReqs.filter((r) => !coveredReqSet.has(r));

  for (const reqId of uncoveredReqs) {
    warnings.push({
      code: "UNCOVERED_REQUIREMENT",
      severity: "warning",
      reqId,
      message: `PRD 需求点 ${reqId} 尚未被任何用例覆盖，请在闸门 1 确认是否补测或显式声明排除范围。`,
    });
  }

  const coreCasesCount = coreCases.length;
  const { groupEstimates, estimatedCoreMin } = coreEstimates(markdown, coreGroups, warnings);
  const conditionalOnlyReqs = definedReqs.filter(
    (id) => !coreReqs.has(id) && conditionalReqs.has(id),
  );
  const deferredOnlyReqs = definedReqs.filter(
    (id) => !coreReqs.has(id) && !conditionalReqs.has(id) && deferredReqs.has(id),
  );

  if (hasPlan) {
    const maxGroups = targetMin <= 15 ? 2 : 5;
    const maxCases = targetMin <= 15 ? 12 : 25;
    if (coreGroups.size > maxGroups || coreCasesCount > maxCases) {
      warnings.push({
        code: "CORE_SCOPE_OVER_BUDGET",
        severity: "warning",
        message: `核心范围偏大（当前 ${coreGroups.size} 组 / ${coreCasesCount} 条核心用例，目标 ${targetMin} 分钟建议 ≤ ${maxGroups} 组且 ≤ ${maxCases} 条）。请复用同一路径的操作和材料，保留必测范围，必要时分段续测。`,
      });
    }
    if (estimatedCoreMin !== undefined) {
      if (estimatedCoreMin > execWindowMin) {
        warnings.push({
          code: "CORE_BUDGET_EXCEEDS_EXEC_WINDOW",
          severity: "warning",
          message: `核心组估时合计 ${estimatedCoreMin} 分钟，已超过目标 ${targetMin} 分钟的 85% 执行窗（${execWindowMin} 分钟），将挤压收尾对账或导致超时。请分段续测或与用户确认延长目标时间。`,
        });
      } else if (estimatedCoreMin === execWindowMin && conditionalGroups.size > 0) {
        warnings.push({
          code: "CORE_BUDGET_EXCEEDS_EXEC_WINDOW",
          severity: "warning",
          message: `核心组估时合计 ${estimatedCoreMin} 分钟已占满 85% 执行窗（${execWindowMin} 分钟），条件组（${[...conditionalGroups].join("、")}，覆盖 ${conditionalOnlyReqs.length} 个核心外 REQ）在本轮实际预算为 0 分钟；若含高风险跨入口项，请调入核心或使用分段续测。`,
        });
      }
    }
    if (
      (dimensionCounts.CONS >= 2 && coreConsCount === 0) ||
      (conditionalCrossEntryCount > 0 && coreCrossEntryCount === 0 && conditionalOnlyReqs.length >= 6)
    ) {
      warnings.push({
        code: "RISK_CLASS_UNREPRESENTED_IN_CORE",
        severity: "warning",
        message: `清单包含跨入口/汇总类风险场景（条件组含 ${conditionalOnlyReqs.length} 个核心外 REQ），但核心组未安排任何跨入口代表路径。建议优先抽取 1–2 个高风险入口代表进首轮核心，将次要展示/组合项后置，避免限时测试漏掉跨入口 P1 缺陷。`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    totalReqs: definedReqs.length,
    coveredReqs,
    caseReqs,
    caseMeta,
    uncoveredReqs,
    totalCases: rows.length,
    ...(hasPlan ? { plan: {
      groupEstimates,
      coreGroups: [...coreGroups],
      coreCasesCount,
      coreCases,
      allCases,
      conditionalGroups: [...conditionalGroups],
      conditionalCasesCount,
      deferredCasesCount,
      pendingCasesCount,
      coreReqs: definedReqs.filter(id => coreReqs.has(id)),
      conditionalOnlyReqs,
      deferredOnlyReqs,
      outsideCoreReqs: definedReqs.filter(id => !coreReqs.has(id)),
      targetMin,
      execWindowMin,
      ...(estimatedCoreMin !== undefined ? { estimatedCoreMin } : {}),
    } } : {}),
    dimensionCounts,
    pendingConfirmCases,
    errors,
    warnings,
  };
}
