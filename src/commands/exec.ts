import { randomUUID } from "node:crypto";
import type { NetworkProof } from "../core/role-browser.js";
import { checkBrief, type BriefOptions } from "../core/receipt.js";
import { existsSync, realpathSync } from "node:fs";
import { runForwarded } from "../utils/child.js";
import { categoryOf, stepContext, type StepContext } from "../core/timing.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadConfig } from "../core/config.js";
import { assertReviewedScope } from "../core/charter-review.js";
import { runRoleBrowser, type SequenceGuard } from "../core/role-browser.js";
import { beginWrite, findRunDir, loadRunFile, reconcileMessage, saveRunFile } from "../core/run-store.js";
import {
  type BrowserDriver,
  BrowserDriverSchema,
  type StepLogEntry,
  type StepPhase,
  StepPhaseSchema,
} from "../core/schemas.js";
import {
  appendStepLog,
  buildPaceHint,
  computeRoundPace,
  detectImplicitRetry,
  type PaceHint,
  readStepLog,
  stepLogPath,
} from "../core/step-log.js";
import { CliError } from "../utils/output.js";

function sanitizeActionText(parts: string[]): string {
  const joined = parts
    .map((p) => (/\s/.test(p) ? `"${p}"` : p))
    .join(" ");
  // Basic redaction for common inline secret flags/tokens before logging
  return joined
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer ***REDACTED***")
    .replace(
      /(password|passwd|token|secret|cookie)\s*[:=]\s*[^\s"']+/gi,
      "$1=***REDACTED***",
    )
    .slice(0, 300);
}

export interface ExecCommandResult {
  exitCode: number;
  logFile: string;
  entry: StepLogEntry;
  pace?: PaceHint;
  write?: { entry: number; requestIds: string[]; status: "RECONCILE_REQUIRED" };
  network?: NetworkProof[];
  routes?: string[];
  output?: string;
}

export function execReceipt(res: ExecCommandResult, json: boolean, role?: string) {
  if (json) return { stdout: "", stderr: JSON.stringify(res, null, 2) + "\n" };
  let stdout = res.routes ? res.routes.join("\n") + "\n" : "";
  if (res.network) { stdout += JSON.stringify({network:res.network, archive:res.entry.archive}) + "\n"; }
  if (res.output) stdout += res.output + "\n";
  let stderr = role && res.entry.note ? res.entry.note + "\n" : "";
  if (res.pace && (res.pace.action !== "continue" || res.pace.dbRecovery)) {
    stderr +=
      `[selftest pace${res.pace.segmentIndex ? ` seg ${res.pace.segmentIndex}` : ""}] ${res.pace.elapsedMin}/${res.pace.targetMin}min -> ${res.pace.action} (remaining ${res.pace.remainingMin}min${
        res.pace.externalWaitMin > 0
          ? `, excluded external wait ${res.pace.externalWaitMin}min`
          : ""
      }${
        res.pace.totalActiveMin !== undefined
          ? `, total active ${res.pace.totalActiveMin}min`
          : ""
      })\n` +
      (res.pace.dbRecovery ? `[DB] ${res.pace.dbRecovery.message}\n` : "") +
      (res.pace.coreWarning ? `[WARN] ${res.pace.coreWarning}\n` : "");
  }
  return { stdout, stderr };
}

export async function runExecCommand(params: StepContext & BriefOptions & {
  saveNetwork?: boolean;
  label?: string;
  json?: boolean;
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  phase?: string;
  driver?: string;
  role?: string;
  retry?: boolean;
  note?: string;
  writeTable?: string;
  guard?: SequenceGuard;
  sequenceStep?: number;
  commandArgs: string[];
}): Promise<ExecCommandResult> {
  if (params.commandArgs.length === 0) {
    throw new CliError(
      "No command specified after '--'. Example: selftest exec --run <id> --round R1 -- agent-browser snapshot -i",
      2,
    );
  }

  const phaseRes = StepPhaseSchema.safeParse(params.phase ?? "exec");
  if (!phaseRes.success) {
    throw new CliError(
      `Invalid --phase "${params.phase}". Expected: prep | exec | evidence | recover`,
      2,
    );
  }
  const phase: StepPhase = phaseRes.data;

  let driver: BrowserDriver | undefined;
  if (params.driver) {
    const dRes = BrowserDriverSchema.safeParse(params.driver);
    if (!dRes.success) {
      throw new CliError(
        `Invalid --driver "${params.driver}". Expected: agent-browser | playwright-mcp | ego-browser`,
        2,
      );
    }
    driver = dRes.data;
  }

  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);

  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(
      `Round "${params.round}" not found in run ${params.runId}.`,
      2,
    );
  }

  const [cmd, ...args] = params.commandArgs;
  const effectiveDriver = driver ?? roundObj.browserDriver;
  if (
    params.role !== undefined &&
    (cmd !== "agent-browser" ||
      (effectiveDriver !== undefined && effectiveDriver !== "agent-browser"))
  ) {
    throw new CliError("--role requires the agent-browser driver and command", 2);
  }
  const detailed = !!loaded.config.execution?.metrics?.detailed_timing;
  const context = detailed ? stepContext(params, categoryOf({ phase, action: cmd! })) : undefined;
  if (params.writeTable !== undefined && (!params.writeTable || !params.role || !params.testCase || args[0] !== "act")) {
    throw new CliError("--write-table requires --role, --case and agent-browser act.", 2);
  }
  const checkScope = () => assertReviewedScope(runDir, params.round, loaded.config, {
    roles: params.role ? [params.role] : [], writeCases: params.writeTable ? [params.testCase!] : [],
  });
  if (cmd === "agent-browser" && args[0] === "act") checkScope();
  checkBrief(params, !!params.role && !!params.label && /^[\w-][\w.-]*$/.test(params.label));
  const brief = params.brief ? { ...params, file: join(runDir, "evidence", params.round, params.label + ".json") } : undefined;
  if (brief && existsSync(brief.file)) throw new CliError("Duplicate browser evidence label.", 2);
  let writeEntry: number | undefined;
  const beforeWrite = params.writeTable ? () => {
    checkScope();
    writeEntry = beginWrite(runDir, params.round, params.writeTable!, params.testCase!, "act:" + params.role);
  } : undefined;
  if (params.saveNetwork && (!params.role || !["act","wait-ready"].includes(args[0]!) || !args.includes("--wait-api"))) {
    throw new CliError("--save-network requires role act/wait-ready with --wait-api",2);
  }
  const archive = params.saveNetwork ? {dir:join(runDir,"evidence",params.round),proofs:[] as NetworkProof[],missing:0,pendingIds:[] as string[]} : undefined;
  const startedMs = Date.now();
  const outcome = params.role !== undefined
    ? await runRoleBrowser(loaded, params.cwd, runFile.runId, params.round, params.role, args, beforeWrite, brief, params.guard, archive)
    : await (async () => {
        const child = await runForwarded(cmd!, args, params.cwd, detailed);
        return { bytes: child.bytes, exitCode: child.status ?? 1, note: child.error && "spawn error: " + child.error.message };
      })();
  const durationMs = Math.max(0, Date.now() - startedMs);
  const { exitCode } = outcome;
  const ok = exitCode === 0;
  let write: ExecCommandResult["write"];
  if (writeEntry !== undefined) {
    const requestIds = "requestIds" in outcome && Array.isArray(outcome.requestIds) ? outcome.requestIds : [];
    write = { entry: writeEntry, requestIds, status: "RECONCILE_REQUIRED" };
    const updated = loadRunFile(runDir);
    const pending = updated.unregistered.filter(u => u.round === params.round)[writeEntry - 1]!;
    pending.write!.requestIds = requestIds;
    saveRunFile(runDir, updated);
  }
  const note = [params.note, outcome.note, write && reconcileMessage(write.entry),
    write?.requestIds.length && "requestIds=" + write.requestIds.join(",")].filter(Boolean).join(" · ");

  const actionText = params.guard ? "agent-browser act-seq " + params.guard.operation : params.role
    ? sanitizeActionText(["agent-browser", "[" + params.role + "]", ...args])
    : sanitizeActionText(params.commandArgs);
  const nowIso = new Date().toISOString();
  let autoRetry = false;
  if (!params.retry) {
    try {
      const prior = readStepLog(runDir, params.round);
      autoRetry = detectImplicitRetry(prior, actionText, Date.parse(nowIso));
    } catch {
      // ignore if log does not exist yet
    }
  }

  let pageCapture: StepLogEntry["pageCapture"];
  if (ok && params.role && "screenshot" in outcome && outcome.screenshot) {
    try {
      const dir = join(realpathSync(runDir), "evidence", params.round);
      const file = relative(dir, realpathSync(resolve(params.cwd, outcome.screenshot)));
      if (file && !isAbsolute(file) && file !== ".." && !file.startsWith(".." + sep)) {
        pageCapture = { role: params.role, file: file.split(sep).join("/") };
      }
    } catch { /* A missing screenshot cannot establish page provenance. */ }
  }
  const entry: StepLogEntry = {
    ...(pageCapture && { pageCapture }),
    ...(archive && { archive: {
      actionId: randomUUID(), role: params.role!, sequenceStep: params.sequenceStep,
      scope: args[0] === "act" ? "new" : args.includes("--request-id") ? "request"
        : args.includes("--after-id") || args.includes("--since-count") ? "since" : "history",
      missing: archive.missing, proofs: archive.proofs, pendingIds: archive.pendingIds,
      reason: archive.missing ? "timeout" : archive.proofs.some(p => !p.file) ? "capture-failed"
        : !archive.proofs.length ? (outcome.note?.includes("No network baseline") ? "no-baseline" : "action-failed") : undefined,
    }}),
    ...context,
    ts: nowIso,
    round: params.round,
    phase,
    driver: effectiveDriver ?? (params.role ? "agent-browser" : undefined),
    action: actionText,
    ok,
    exitCode,
    durationMs,
    retry: Boolean(params.retry) || autoRetry,
    ...(note && !params.guard ? { note } : {}),
  };

  let pace: PaceHint | undefined;
  try {
    const entries = [...readStepLog(runDir, params.round), entry];
    const computed = computeRoundPace(entries, {
      live: roundObj.status === "open",
    });
    if (computed) pace = buildPaceHint(computed, runDir, params.round);
  } catch {
    // Non-fatal: never block exec return on pace summary
  }

  const result: ExecCommandResult = {
    exitCode,
    ...(write ? { write } : {}),
    ...(archive ? {network:archive.proofs} : {}),
    logFile: stepLogPath(runDir, params.round),
    entry,
    ...("routes" in outcome && Array.isArray(outcome.routes) ? { routes: outcome.routes } : {}),
    ...("output" in outcome && typeof outcome.output === "string" ? { output: outcome.output } : {}),
    ...(pace ? { pace } : {}),
  };
  const forwarded = "bytes" in outcome ? outcome.bytes : 0;
  if (params.guard && note && !ok) result.output = note;
  if (detailed && !params.guard && typeof forwarded === "number") {
    // JSON includes the byte counter itself. Only its digit count can change.
    let bytes = forwarded;
    do {
      entry.outputBytes = bytes;
      const receipt = execReceipt(result, !!params.json, params.role);
      bytes = forwarded + Buffer.byteLength(receipt.stdout) + Buffer.byteLength(receipt.stderr);
    } while (params.json && bytes !== entry.outputBytes);
    entry.outputBytes = bytes;
  }
  appendStepLog(runDir, entry);
  return result;
}
