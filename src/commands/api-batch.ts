import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { evaluateAssertions, interpolateVars, loadRoundVars } from "../core/api-client.js";
import { loadConfig } from "../core/config.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import { stepContext, type StepContext } from "../core/timing.js";
import { appendStepLog, dbRecovery, readStepLog } from "../core/step-log.js";
import { CliError, formatResult } from "../utils/output.js";
import { apiRequestCommand, type ApiRequestParams, parseCaptureSpecs } from "./api.js";

function isSafeBatchPath(p: string): boolean {
  if (!p.startsWith("/")) return false;
  const rawSegments = p.slice(1).split("/");
  if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === "") {
    rawSegments.pop();
  }
  if (rawSegments.length === 0) return false;
  const segRe = /^(?:[\w.-]+|\{\{var:[\w.-]+\}\})+$/;
  return rawSegments.every((seg) => seg !== "." && seg !== ".." && segRe.test(seg));
}

// One controlled creation per request so every returned primary key has a ledger entry.
const planSchema = z.array(z.object({
  label: z.string().regex(/^[\w-][\w.-]*$/),
  path: z.string().refine(isSafeBatchPath, "Invalid relative API path"),
  method: z.enum(["POST", "PUT"]).default("POST"),
  body: z.record(z.string(), z.unknown()),
  expectHttp: z.number().int().min(200).max(299),
  expectJson: z.array(z.string().trim().min(1)).min(1),
  recordTable: z.string().trim().min(1),
  recordIdPath: z.string().trim().min(1),
  recordParent: z.string().optional(),
  recordMarker: z.string().optional(),
  capture: z.array(z.string()).default([]),
  testCase: z.string().trim().min(1).optional(),
}).strict()).min(1);

export async function apiBatchCommand(params: StepContext & Pick<ApiRequestParams, "json" | "cwd" | "configPath" | "workspaceRoot" | "fetchImpl"> & {
  runId: string; round: string; role: string; file: string;
}) {
  const loaded = loadConfig(params.cwd, params);
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const run = loadRunFile(runDir);
  if (!run.rounds.some(r => r.round === params.round && r.status === "open")) throw new CliError("Batch needs an open round", 2);
  if (!loaded.config.env.api_base_url || !Object.hasOwn(loaded.config.browser.roles, params.role)) {
    throw new CliError("Batch needs a configured api_base_url and role", 2);
  }
  let input: unknown;
  try { input = JSON.parse(readFileSync(resolve(params.cwd, params.file), "utf8")); }
  catch { throw new CliError("Cannot read batch JSON file", 2); }
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) throw new CliError("Invalid batch field at " + parsed.error.issues[0]!.path.join("."), 2);
  const labels = new Set<string>();
  const known = loadRoundVars(loaded.workspaceRoot, run.runId, params.round);
  for (const item of parsed.data) {
    if (labels.has(item.label) || existsSync(join(runDir, "evidence", params.round, item.label + ".json"))) {
      throw new CliError("Duplicate evidence label. Reconcile prior writes and submit only outstanding steps: " + item.label, 2);
    }
    labels.add(item.label);
    evaluateAssertions({ httpStatus: 200, jsonBody: {}, expectJson: item.expectJson });
    interpolateVars(JSON.stringify([item.path, item.body, item.recordParent, item.recordMarker]), known);
    for (const spec of parseCaptureSpecs(item.capture)) known[spec.name] = "";
  }
  const { testCase: batchCase, ...request } = params;
  const results = [];
  let stoppedAt: string | undefined;
  for (const item of parsed.data) {
    const paused = dbRecovery(readStepLog(runDir, params.round));
    if (paused) throw new CliError(paused.message, 1);
    const { path, body, ...step } = item;
    const result = await apiRequestCommand({
      ...request, batchCase, ...step, runId: run.runId, phase: "prep", pathOrUrl: path, fixtureBody: body,
    });
    const { ok } = result;
    results.push({ label: item.label, ok, httpStatus: result.httpStatus, sessionExpired: result.sessionExpired,
      ledger: result.ledger, capturedKeys: result.capturedKeys, evidencePath: result.evidencePath });
    if (!ok) {
      stoppedAt = item.label;
      break;
    }
  }
  const result = { ok: !stoppedAt, results, ...(stoppedAt ? { stoppedAt } : {}) };
  if (loaded.config.execution?.metrics?.detailed_timing) {
    appendStepLog(runDir, {
      ...stepContext(params, "data"), round: params.round, ts: new Date().toISOString(),
      kind: "cmd", phase: "prep", action: "api-batch", durationMs: 0, ok: result.ok, retry: false,
      outputBytes: Buffer.byteLength(formatResult(result, formatBatchResult, !!params.json)),
    });
  }
  return result;
}

export function formatBatchResult(r: Awaited<ReturnType<typeof apiBatchCommand>>): string {
  return r.results.map(step =>
    [step.label, step.ok ? "OK" : "STOP · reconcile before resuming", step.httpStatus, step.ledger?.id ?? step.ledger?.warning, step.evidencePath].join(" ")
  ).join("\n");
}
