import { randomInt } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, ensureDir, findPackageRoot } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { syncReportStatusBlock } from "./report-status.js";
import {
  type BrowserDriver,
  type PrdFingerprint,
  type RepoSnapshot,
  type RoundAmendment,
  type RoundMetrics,
  type RunFile,
  RunFileSchema,
  type RunRecord,
  RunRecordSchema,
  type UnregisteredRecord,
  UnregisteredRecordSchema,
} from "./schemas.js";

const LOWER_ALPHA = "abcdefghijklmnopqrstuvwxyz";

export function formatYyMmDd(date: Date): string {
  const yy = String(date.getFullYear()).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

export function slugify(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (!cleaned) {
    throw new CliError(
      `Invalid slug "${raw}": must contain at least one alphanumeric character.`,
      2,
    );
  }
  return cleaned;
}

export function generateRunId(runsDir: string, now = new Date()): string {
  const prefix = formatYyMmDd(now);
  const existing = existsSync(runsDir) ? readdirSync(runsDir) : [];

  for (let attempt = 0; attempt < 100; attempt += 1) {
    let suffix = "";
    for (let i = 0; i < 4; i += 1) {
      suffix += LOWER_ALPHA[randomInt(0, LOWER_ALPHA.length)];
    }
    const candidate = `${prefix}${suffix}`;
    const collides = existing.some((name) => name.startsWith(candidate));
    if (!collides) {
      return candidate;
    }
  }
  throw new CliError("Failed to generate unique runId after 100 attempts.", 1);
}

export function findRunDir(runsDir: string, runId: string): string {
  if (!existsSync(runsDir)) {
    throw new CliError(`Runs directory does not exist: ${runsDir}`, 1);
  }
  const matches = readdirSync(runsDir).filter(
    (name) => name === runId || name.startsWith(`${runId}-`),
  );
  if (matches.length === 0) {
    throw new CliError(`No run directory found for runId "${runId}" in ${runsDir}`, 1);
  }
  if (matches.length > 1) {
    throw new CliError(
      `Ambiguous runId "${runId}": matched multiple directories (${matches.join(", ")})`,
      1,
    );
  }
  return join(runsDir, matches[0]!);
}

export function loadRunFile(runDir: string): RunFile {
  const runJsonPath = join(runDir, "run.json");
  if (!existsSync(runJsonPath)) {
    throw new CliError(`run.json not found in ${runDir}`, 1);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(runJsonPath, "utf8"));
  } catch (err) {
    throw new CliError(
      `Failed to parse ${runJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
      2,
    );
  }
  const parsed = RunFileSchema.safeParse(raw);
  if (!parsed.success) {
    throw new CliError(
      `Invalid run.json at ${runJsonPath}:\n${parsed.error.issues
        .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
        .join("\n")}`,
      2,
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export function saveRunFile(runDir: string, data: RunFile): void {
  const validated = RunFileSchema.parse(data);
  const runJsonPath = join(runDir, "run.json");
  atomicWriteFile(runJsonPath, `${JSON.stringify(validated, null, 2)}\n`);
}

function renderCharterTemplate(params: {
  title: string;
  runId: string;
  dirName: string;
  branch: string;
  env: string;
  commit: string;
  date: string;
}): string {
  try {
    const tmplPath = join(findPackageRoot(), "templates", "charter.md.tmpl");
    if (existsSync(tmplPath)) {
      return readFileSync(tmplPath, "utf8")
        .replaceAll("{{TITLE}}", params.title)
        .replaceAll("{{RUN_ID}}", params.runId)
        .replaceAll("{{DIR_NAME}}", params.dirName)
        .replaceAll("{{BRANCH}}", params.branch)
        .replaceAll("{{ENV}}", params.env)
        .replaceAll("{{COMMIT}}", params.commit)
        .replaceAll("{{DATE}}", params.date);
    }
  } catch {
    // fallback inline template below
  }

  return `# 产品验收自测清单：${params.title}
- runId：${params.runId}  目录：${params.dirName}  分支：${params.branch}  环境：${params.env}

## 调度与测试范围
- 测试视角：产品黑盒优先（PRD 驱动，禁止先读源码反推预期）
- 执行策略：真实 UI 场景为主 + 黑盒接口补全边界 + 后台 DB 只读对账与清理记账
- 按需能力：浏览器 [x]（驱动：<>）  黑盒接口 [ ]  DBHub 只读对账 [ ]  角色登录态 [ ]（角色：<>）  已有单测 [ ]（默认关闭）
- 代码回归参考（可选）：无 / <仅用于补充老功能 CONS 回归场景>

## PRD 需求点清单（REQ）
| 需求点 | 来源章节 | 产品要求摘要 |
| --- | --- | --- |

## 业务场景用例（按 PRD 场景组织，5 维度做标签：FUNC / RULE / ERR / VIEW / CONS）
| 用例 | 业务场景与步骤要点 | 对应需求点 | 维度标签 | 期望结果 | 预期来源 | 涉及能力 | 写操作 |
| --- | --- | --- | --- | --- | --- | --- | --- |

## 需复核（needs_review）
- 无

## 待确认
- 无

## 轮次记录
- R1（${params.date}，commit ${params.commit}）：待执行
`;
}

export function startRun(params: {
  runsDir: string;
  slug: string;
  title?: string;
  branch: string;
  commit: string;
  repos?: RepoSnapshot[];
  repoCommits?: Record<string, string>;
  targetRef?: string;
  deployedVersion?: string;
  env: string;
  browserDriver?: BrowserDriver;
  prdFingerprints?: PrdFingerprint[];
  now?: Date;
}): { runId: string; runDir: string; dirName: string; runFile: RunFile } {
  const now = params.now ?? new Date();
  ensureDir(params.runsDir);

  const normalizedSlug = slugify(params.slug);
  const runId = generateRunId(params.runsDir, now);
  const dirName = `${runId}-${normalizedSlug}`;
  const runDir = join(params.runsDir, dirName);

  ensureDir(runDir);
  ensureDir(join(runDir, "evidence", "R1"));

  const runFile: RunFile = {
    runId,
    slug: normalizedSlug,
    branch: params.branch,
    ...(params.repos && params.repos.length > 0 ? { repos: params.repos } : {}),
    env: params.env,
    rounds: [
      {
        round: "R1",
        commit: params.commit,
        ...(params.repoCommits ? { repoCommits: params.repoCommits } : {}),
        ...(params.targetRef ? { targetRef: params.targetRef } : {}),
        ...(params.deployedVersion ? { deployedVersion: params.deployedVersion } : {}),
        startedAt: now.toISOString(),
        ...(params.browserDriver ? { browserDriver: params.browserDriver } : {}),
        status: "open",
        cleanup: { sqlFile: null, executedAt: null },
        ...(params.prdFingerprints && params.prdFingerprints.length > 0
          ? { prdFingerprints: params.prdFingerprints }
          : {}),
        amendments: [],
      },
    ],
    records: [],
    unregistered: [],
  };

  saveRunFile(runDir, runFile);

  const charterContent = renderCharterTemplate({
    title: params.title || normalizedSlug,
    runId,
    dirName,
    branch: params.branch,
    env: params.env,
    commit: params.commit,
    date: now.toISOString().slice(0, 10),
  });
  atomicWriteFile(join(runDir, "charter.md"), charterContent);

  return { runId, runDir, dirName, runFile };
}

export function nextRound(params: {
  runsDir: string;
  runId: string;
  commit: string;
  repoCommits?: Record<string, string>;
  targetRef?: string;
  deployedVersion?: string;
  browserDriver?: BrowserDriver;
  prdFingerprints?: PrdFingerprint[];
  now?: Date;
}): { runDir: string; round: string; runFile: RunFile } {
  const now = params.now ?? new Date();
  const runDir = findRunDir(params.runsDir, params.runId);
  const runFile = loadRunFile(runDir);

  // Close previous open rounds
  for (const r of runFile.rounds) {
    if (r.status === "open") {
      r.status = "closed";
    }
  }

  const maxNum = runFile.rounds.reduce((acc, r) => {
    const n = Number.parseInt(r.round.slice(1), 10);
    return Number.isNaN(n) ? acc : Math.max(acc, n);
  }, 0);
  const newRoundName = `R${maxNum + 1}`;

  runFile.rounds.push({
    round: newRoundName,
    commit: params.commit,
    ...(params.repoCommits ? { repoCommits: params.repoCommits } : {}),
    ...(params.targetRef ? { targetRef: params.targetRef } : {}),
    ...(params.deployedVersion ? { deployedVersion: params.deployedVersion } : {}),
    startedAt: now.toISOString(),
    ...(params.browserDriver ? { browserDriver: params.browserDriver } : {}),
    status: "open",
    cleanup: { sqlFile: null, executedAt: null },
    ...(params.prdFingerprints && params.prdFingerprints.length > 0
      ? { prdFingerprints: params.prdFingerprints }
      : {}),
    amendments: [],
  });

  ensureDir(join(runDir, "evidence", newRoundName));
  saveRunFile(runDir, runFile);

  return { runDir, round: newRoundName, runFile };
}

// Invalidate the previous script before persisting a changed ledger. Failure
// between the two writes must leave a harmless file, never stale DELETEs.
export function saveLedger(runDir: string, file: RunFile, round: string) {
  const target = file.rounds.find(r => r.round === round);
  if (!target || target.status === "cleaned") {
    throw new CliError("Cannot change a missing or cleaned round.", 2);
  }
  const excluded = new Set(file.ledgerChanges
    ?.filter(c => c.before.round === round && c.before.id !== c.after?.id)
    .map(c => c.before.table + "\0" + c.before.id));
  if (file.records.some(r => r.round === round && excluded.has(r.table + "\0" + r.id))) {
    throw new CliError("Cannot re-register an excluded primary key in this round.", 2);
  }
  const path = join(runDir, `cleanup-${round}.sql`);
  if (existsSync(path)) {
    atomicWriteFile(path, "-- BLOCKED: ledger changed. Regenerate with selftest cleanup gen.\n");
  }
  target.cleanup.sqlFile = null;
  saveRunFile(runDir, file);
}

// Persist intent before dispatch. A crash, timeout or lost response must
// leave cleanup blocked, including when no network identifier was captured.
export function beginWrite(runDir: string, round: string, table: string, testCase: string, createdBy: string) {
  const file = loadRunFile(runDir);
  if (!/^[a-zA-Z_][a-zA-Z0-9_$.]*$/.test(table) || !testCase.trim()) {
    throw new CliError("Expected a table identifier and case for a tracked write.", 2);
  }
  const entries = file.unregistered.filter(u => u.round === round);
  const pending = entries.findIndex(u => u.write && !u.resolution && u.table === table && u.case === testCase);
  if (pending >= 0) throw new CliError(reconcileMessage(pending + 1), 2);
  file.unregistered.push({
    round, table, case: testCase, createdBy,
    reason: "RECONCILE_REQUIRED: verify creation and register the actual ID. Do not replay.",
    write: { startedAt: new Date().toISOString() },
  });
  saveLedger(runDir, file, round);
  return entries.length + 1;
}

export function reconcileMessage(entry: number) {
  return "RECONCILE_REQUIRED entry=" + entry +
    ". Do not replay. Verify read-only, then record add --resolve-entry " + entry + " with the confirmed ID.";
}

export function addRecord(
  runsDir: string,
  runId: string,
  recordInput: RunRecord,
  resolveEntry?: number,
): { runDir: string; record: RunRecord; totalRoundRecords: number } {
  const record = RunRecordSchema.parse(recordInput);
  const runDir = findRunDir(runsDir, runId);
  const runFile = loadRunFile(runDir);

  const roundExists = runFile.rounds.some((r) => r.round === record.round);
  if (!roundExists) {
    throw new CliError(
      `Round "${record.round}" not found in run ${runId}. Available rounds: ${runFile.rounds
        .map((r) => r.round)
        .join(", ")}`,
      2,
    );
  }

  // Deduplicate exact (round, table, id)
  const duplicate = runFile.records.find(
    (r) =>
      r.round === record.round &&
      r.table === record.table &&
      r.id === record.id,
  );
  if (resolveEntry !== undefined) {
    const entry = runFile.unregistered.filter(u => u.round === record.round)[resolveEntry - 1];
    if (!entry?.write || entry.resolution || entry.table !== record.table || entry.case !== record.case ||
        (duplicate && duplicate.case !== record.case)) {
      throw new CliError("Expected an unresolved tracked write for the same round, table and case. For updates to existing IDs or manual exceptions, verify the ledger and DB first, then record correct --resolve-entry with --reason. Do not replay.", 2);
    }
    entry.write.registeredId = record.id;
    entry.resolution = { at: new Date().toISOString(), reason: "Registered ID " + record.id };
  }
  if (!duplicate) runFile.records.push(record);
  if (!duplicate || resolveEntry !== undefined) saveLedger(runDir, runFile, record.round);

  const totalRoundRecords = runFile.records.filter(
    (r) => r.round === record.round,
  ).length;
  return { runDir, record: duplicate ?? record, totalRoundRecords };
}

export function addRecordsBatch(
  runsDir: string,
  runId: string,
  round: string,
  inputs: Array<Omit<RunRecord, "round"> & { round?: string }>,
): {
  runDir: string;
  round: string;
  added: number;
  skippedDuplicates: number;
  totalRoundRecords: number;
  byTable: Record<string, number>;
} {
  if (inputs.length === 0) {
    throw new CliError("add-batch requires at least one record item.", 2);
  }
  const runDir = findRunDir(runsDir, runId);
  const runFile = loadRunFile(runDir);

  if (!runFile.rounds.some((r) => r.round === round)) {
    throw new CliError(
      `Round "${round}" not found in run ${runId}. Available rounds: ${runFile.rounds
        .map((r) => r.round)
        .join(", ")}`,
      2,
    );
  }

  const existingKeys = new Set(
    runFile.records.map((r) => `${r.round}\0${r.table}\0${r.id}`),
  );
  let added = 0;
  let skippedDuplicates = 0;
  const byTable: Record<string, number> = {};

  for (const raw of inputs) {
    const parsed = RunRecordSchema.parse({
      ...raw,
      round: raw.round ?? round,
      parent: raw.parent ?? null,
      marker: raw.marker ?? null,
    });
    if (parsed.round !== round) {
      throw new CliError(
        `Batch item round "${parsed.round}" does not match target round "${round}".`,
        2,
      );
    }
    const key = `${parsed.round}\0${parsed.table}\0${parsed.id}`;
    if (existingKeys.has(key)) {
      skippedDuplicates += 1;
      continue;
    }
    existingKeys.add(key);
    runFile.records.push(parsed);
    added += 1;
    byTable[parsed.table] = (byTable[parsed.table] ?? 0) + 1;
  }

  if (added > 0) {
    saveLedger(runDir, runFile, round);
  }

  const totalRoundRecords = runFile.records.filter(
    (r) => r.round === round,
  ).length;
  return {
    runDir,
    round,
    added,
    skippedDuplicates,
    totalRoundRecords,
    byTable,
  };
}

export function addUnregistered(
  runsDir: string,
  runId: string,
  entryInput: UnregisteredRecord,
): { runDir: string; entry: UnregisteredRecord; totalUnregistered: number } {
  const entry = UnregisteredRecordSchema.parse(entryInput);
  const runDir = findRunDir(runsDir, runId);
  const runFile = loadRunFile(runDir);

  if (!runFile.rounds.some((r) => r.round === entry.round)) {
    throw new CliError(`Round "${entry.round}" not found in run ${runId}.`, 2);
  }

  runFile.unregistered.push(entry);
  saveLedger(runDir, runFile, entry.round);

  return {
    runDir,
    entry,
    totalUnregistered: runFile.unregistered.length,
  };
}

export function updateRoundMetrics(
  runsDir: string,
  runId: string,
  roundName: string,
  metrics: RoundMetrics,
): { runDir: string; round: string; metrics: RoundMetrics } {
  const runDir = findRunDir(runsDir, runId);
  const runFile = loadRunFile(runDir);
  const target = runFile.rounds.find((r) => r.round === roundName);
  if (!target) {
    throw new CliError(`Round "${roundName}" not found in run ${runId}.`, 2);
  }

  target.metrics = {
    ...(target.metrics ?? {}),
    ...metrics,
    browserDriver: metrics.browserDriver ?? target.metrics?.browserDriver ?? target.browserDriver,
  };
  saveRunFile(runDir, runFile);
  return { runDir, round: roundName, metrics: target.metrics };
}

export function addRoundAmendment(params: {
  runsDir: string;
  runId: string;
  round: string;
  conclusion: string;
  resolvedItems?: string[];
  remainingRisks?: string[];
  note: string;
  ref?: string;
  now?: Date;
}): {
  runDir: string;
  amendment: RoundAmendment;
  reportUpdated: boolean;
  reportPath: string;
} {
  const runDir = findRunDir(params.runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  const target = runFile.rounds.find((r) => r.round === params.round);
  if (!target) {
    throw new CliError(
      `Round "${params.round}" not found in run ${params.runId}.`,
      2,
    );
  }

  target.amendments = target.amendments ?? [];
  const nextIndex = target.amendments.length + 1;
  const id = `AMD-${String(nextIndex).padStart(2, "0")}`;
  const amendment: RoundAmendment = {
    id,
    timestamp: (params.now ?? new Date()).toISOString(),
    conclusion: params.conclusion,
    resolvedItems: params.resolvedItems ?? [],
    remainingRisks: params.remainingRisks ?? [],
    note: params.note,
    ...(params.ref ? { ref: params.ref } : {}),
  };

  target.amendments.push(amendment);
  saveRunFile(runDir, runFile);

  const synced = syncReportStatusBlock(runDir, target);
  return {
    runDir,
    amendment,
    reportUpdated: synced.updated,
    reportPath: synced.reportPath,
  };
}

export interface RoundComparisonRow {
  round: string;
  driver: string;
  commit: string;
  status: string;
  durationSec: number | null;
  prepDurationSec: number | null;
  uiStepsTotal: number | null;
  uiStepsFailed: number | null;
  uiStepsRetries: number | null;
  stepSuccessRate: string;
  authFailures: number | null;
  recordsCount: number;
  unregisteredCount: number;
  notes: string;
}

export function compareRounds(
  runFile: RunFile,
  roundFilter?: string[],
): { rows: RoundComparisonRow[]; markdown: string } {
  const selected =
    roundFilter && roundFilter.length > 0
      ? runFile.rounds.filter((r) => roundFilter.includes(r.round))
      : runFile.rounds;

  if (selected.length === 0) {
    throw new CliError("No matching rounds found to compare.", 2);
  }

  const rows: RoundComparisonRow[] = selected.map((r) => {
    const total = r.metrics?.uiStepsTotal ?? null;
    const failed = r.metrics?.uiStepsFailed ?? null;
    let rate = "-";
    if (total !== null && total > 0 && failed !== null) {
      const pct = (((total - failed) / total) * 100).toFixed(1);
      rate = `${pct}% (${total - failed}/${total})`;
    }
    return {
      round: r.round,
      driver: r.metrics?.browserDriver ?? r.browserDriver ?? "-",
      commit: r.commit,
      status: r.status,
      durationSec: r.metrics?.durationSec ?? null,
      prepDurationSec: r.metrics?.phaseBreakdown?.prep?.durationSec ?? null,
      uiStepsTotal: total,
      uiStepsFailed: failed,
      uiStepsRetries: r.metrics?.uiStepsRetries ?? null,
      stepSuccessRate: rate,
      authFailures: r.metrics?.authFailures ?? null,
      recordsCount: runFile.records.filter((rec) => rec.round === r.round).length,
      unregisteredCount: runFile.unregistered.filter((u) => u.round === r.round && !u.resolution)
        .length,
      notes: r.metrics?.notes ?? "",
    };
  });

  const escapeCell = (val: string) =>
    val.replaceAll("|", "\\|").replace(/\r?\n/g, " ").trim() || "-";

  const header = [
    `# 轮次对比（runId: ${runFile.runId}）`,
    "",
    "| 轮次 | 浏览器驱动 | Commit | 状态 | 执行耗时(s) | 准备耗时(s) | UI 步骤通过率 | 重试 | 登录失败 | 登记记录 | 未登记 | 备注 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const body = rows.map(
    (row) =>
      `| ${escapeCell(row.round)} | ${escapeCell(row.driver)} | ${escapeCell(
        row.commit,
      )} | ${escapeCell(row.status)} | ${row.durationSec ?? "-"} | ${
        row.prepDurationSec ?? "-"
      } | ${escapeCell(row.stepSuccessRate)} | ${row.uiStepsRetries ?? "-"} | ${
        row.authFailures ?? "-"
      } | ${row.recordsCount} | ${row.unregisteredCount} | ${escapeCell(
        row.notes,
      )} |`,
  );

  return { rows, markdown: [...header, ...body].join("\n") };
}
