import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadConfig } from "../core/config.js";
import {
  addRecord,
  addRecordsBatch,
  addUnregistered,
  findRunDir,
  loadRunFile,
  saveLedger,
} from "../core/run-store.js";
import { CliError } from "../utils/output.js";

export function recordAddCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  table: string;
  recordId: string;
  resolveEntry?: number;
  testCase: string;
  createdBy: string;
  parent?: string;
  marker?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");

  return addRecord(runsDir, params.runId, {
    round: params.round,
    table: params.table,
    id: params.recordId,
    case: params.testCase,
    createdBy: params.createdBy,
    parent: params.parent ?? null,
    marker: params.marker ?? null,
  }, params.resolveEntry);
}

export interface BatchRecordInputItem {
  table: string;
  id?: string;
  recordId?: string;
  case?: string;
  testCase?: string;
  createdBy?: string;
  parent?: string | null;
  marker?: string | null;
  round?: string;
}

export function recordAddBatchCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  filePath?: string;
  rawJson?: string;
  table?: string;
  ids?: string[];
  testCase?: string;
  createdBy?: string;
  parent?: string;
  marker?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");

  let items: Array<{
    table: string;
    id: string;
    case: string;
    createdBy: string;
    parent: string | null;
    marker: string | null;
    round?: string;
  }> = [];

  if (params.table && params.ids && params.ids.length > 0) {
    if (!params.testCase?.trim() || !params.createdBy?.trim()) {
      throw new CliError(
        "Shortcut mode (--table + --ids) requires --case and --created-by.",
        2,
      );
    }
    items = params.ids
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({
        table: params.table!.trim(),
        id,
        case: params.testCase!.trim(),
        createdBy: params.createdBy!.trim(),
        parent: params.parent ?? null,
        marker: params.marker ?? null,
      }));
  } else {
    let jsonText = params.rawJson;
    if (params.filePath) {
      const abs = resolve(params.cwd, params.filePath);
      if (!existsSync(abs)) {
        throw new CliError(`Batch records file not found: ${abs}`, 2);
      }
      jsonText = readFileSync(abs, "utf8");
    }
    if (!jsonText?.trim()) {
      throw new CliError(
        "Provide either --table <t> --ids <a,b,c> --case <SC> --created-by <src> OR --file <records.json> / --stdin.",
        2,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw new CliError(
        `Invalid JSON for record add-batch: ${err instanceof Error ? err.message : String(err)}`,
        2,
      );
    }
    const rawList: BatchRecordInputItem[] = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { records?: unknown }).records)
        ? ((parsed as { records: BatchRecordInputItem[] }).records)
        : [];
    if (rawList.length === 0) {
      throw new CliError(
        "Batch JSON must be a non-empty array or { records: [...] }.",
        2,
      );
    }
    items = rawList.map((row, idx) => {
      const table = String(row.table ?? params.table ?? "").trim();
      const id = String(row.id ?? row.recordId ?? "").trim();
      const testCase = String(row.case ?? row.testCase ?? params.testCase ?? "").trim();
      const createdBy = String(row.createdBy ?? params.createdBy ?? "").trim();
      if (!table || !id || !testCase || !createdBy) {
        throw new CliError(
          `Batch record at index ${idx} requires table, id, case, and createdBy.`,
          2,
        );
      }
      return {
        table,
        id,
        case: testCase,
        createdBy,
        parent: row.parent ?? params.parent ?? null,
        marker: row.marker ?? params.marker ?? null,
        ...(row.round ? { round: row.round } : {}),
      };
    });
  }

  return addRecordsBatch(runsDir, params.runId, params.round, items);
}

export function recordUnregisteredCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  table: string;
  testCase: string;
  createdBy: string;
  reason: string;
  hint?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");

  return addUnregistered(runsDir, params.runId, {
    round: params.round,
    table: params.table,
    case: params.testCase,
    createdBy: params.createdBy,
    reason: params.reason,
    ...(params.hint ? { hint: params.hint } : {}),
  });
}

export function recordListCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);

  const records = params.round
    ? runFile.records.filter((r) => r.round === params.round)
    : runFile.records;
  const unregistered = params.round
    ? runFile.unregistered.filter((u) => u.round === params.round)
    : runFile.unregistered;

  return {
    runId: runFile.runId,
    round: params.round ?? "all",
    records,
    ledgerChanges: (runFile.ledgerChanges ?? []).filter(c => !params.round || c.before.round === params.round),
    unregistered,
  };
}

export function recordCorrectCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  table: string;
  reason: string;
  recordId?: string;
  exclude?: boolean;
  newId?: string;
  newCase?: string;
  resolveEntry?: string;
}) {
  const loaded = loadConfig(params.cwd, params);
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const file = loadRunFile(runDir);
  const { round, table } = params;
  const reason = params.reason.trim();
  const at = new Date().toISOString();
  if (!reason) throw new CliError("Correction requires --reason.", 2);

  if (params.resolveEntry !== undefined) {
    const entry = file.unregistered.filter(u => u.round === round)[Number(params.resolveEntry) - 1];
    if (!entry || entry.table !== table || entry.resolution || params.recordId !== undefined ||
        params.newId !== undefined || params.newCase !== undefined || params.exclude) {
      throw new CliError("Select one unresolved entry by round-local number (1-based) and table.", 2);
    }
    entry.resolution = { at, reason };
    saveLedger(runDir, file, round);
    return { entry };
  }

  const before = file.records.find(r => r.round === round && r.table === table && r.id === params.recordId);
  if (!before) throw new CliError("Registered row not found.", 2);
  const id = params.newId?.trim() ?? before.id;
  const testCase = params.newCase?.trim() ?? before.case;
  if (!id || !testCase || (params.exclude
      ? params.newId !== undefined || params.newCase !== undefined
      : id === before.id && testCase === before.case)) {
    throw new CliError("Specify --exclude or a changed --new-id / --new-case.", 2);
  }
  if (id !== before.id && file.records.some(r => r.round === round && r.table === table && r.id === id)) {
    throw new CliError("Replacement already registered. Verify it and use --exclude on the wrong row.", 2);
  }
  const after = params.exclude ? null : { ...before, id, case: testCase };
  const change = { at, reason, before, after };
  (file.ledgerChanges ??= []).push(change);
  file.records.splice(file.records.indexOf(before), 1, ...(after ? [after] : []));
  if (after && id !== before.id) {
    for (const child of file.records) {
      if (child.round === round && child.parent === table + ":" + before.id) {
        child.parent = table + ":" + id;
      }
    }
  }
  saveLedger(runDir, file, round);
  return { change };
}
