import { join } from "node:path";
import { loadConfig } from "../core/config.js";
import {
  addRecord,
  addUnregistered,
  findRunDir,
  loadRunFile,
} from "../core/run-store.js";

export function recordAddCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  table: string;
  recordId: string;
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
  });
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
    unregistered,
  };
}
