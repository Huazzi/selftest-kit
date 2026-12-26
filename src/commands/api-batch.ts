import { enabled, guardText, recipe, transition } from "../core/assets.js";
import { batchDraftPath } from "./assets.js";
import { createHash, randomUUID } from "node:crypto";
import { expandFlow, flowParams } from "../core/flow-params.js";
import { atomicWriteFile } from "../utils/fs.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { evaluateAssertions, getJsonPath, parseJsonLosslessBigInt, loadRoundVars, redactSensitiveData, resolveRoleAuth, saveRoundVars } from "../core/api-client.js";
import { loadConfig } from "../core/config.js";
import { assertReviewedScope } from "../core/charter-review.js";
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
  const segRe = /^(?:[\w.-]+|\{\{(?:var|step|param):[\w.-]+\}\})+$/;
  return rawSegments.every((seg) => seg !== "." && seg !== ".." && segRe.test(seg));
}

// One controlled creation per request so every returned primary key has a ledger entry.
const planSchema = z.array(z.object({
  label: z.string().regex(/^[\w-][\w.-]*$/),
  path: z.string().refine(isSafeBatchPath, "Invalid relative API path"),
  role: z.string().min(1).optional(),
  method: z.enum(["POST", "PUT", "GET"]).default("POST"),
  body: z.record(z.string(), z.unknown()).optional(),
  expectHttp: z.number().int().min(200).max(299),
  expectJson: z.array(z.string().trim().min(1)).min(1),
  recordTable: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_$.]*$/).optional(),
  recordIdPath: z.string().trim().min(1).optional(),
  recordParent: z.string().optional(),
  recordMarker: z.string().optional(),
  capture: z.array(z.string()).default([]),
  testCase: z.string().trim().min(1).optional(),
  ready: z.string().regex(/^[a-zA-Z][\w.-]{0,63}$/).optional(),
}).strict()).min(1);

export async function apiBatchCommand(params: StepContext & Pick<ApiRequestParams, "json" | "cwd" | "configPath" | "workspaceRoot" | "fetchImpl"> & {
  mapRole?: string[]; dryRun?: boolean;
  runId: string; round: string; role?: string; file?: string; asset?: string; label?: string; resume?: boolean; params?: string[];
}) {
  const batchStart = Date.now();
  const loaded = loadConfig(params.cwd, params);
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const run = loadRunFile(runDir);
  if (!run.rounds.some(r => r.round === params.round && r.status === "open")) throw new CliError("Batch needs an open round", 2);
  if (!loaded.config.env.api_base_url) {
    throw new CliError("Batch needs a configured api_base_url and role", 2);
  }
  if (!!params.file === !!params.asset || params.asset && params.label) throw new CliError("Use --file [--label] to capture, or --asset without --label to replay.",2);
  const asset = params.asset ? recipe(loaded,"fixture",params.asset) : undefined;
  if (params.label) enabled(loaded,true);
  const draft = params.label && batchDraftPath(loaded.workspaceRoot,run.runId,params.round,params.label);
  if (draft && existsSync(draft)) throw new CliError("Duplicate batch capture label",2);
  let input: unknown;
  try { input = asset ? asset.content : JSON.parse(readFileSync(resolve(params.cwd, params.file!), "utf8")); }
  catch { throw new CliError("Cannot read batch JSON file", 2); }
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) throw new CliError("Invalid batch field at " + parsed.error.issues[0]!.path.join("."), 2);
  const mappings = new Map<string,string>();
  const sources = new Set(parsed.data.map(s => s.role ?? params.role));
  for (const spec of params.mapRole ?? []) {
    const [from,to,...extra] = spec.split("=");
    if (!asset || !from || !to || extra.length || mappings.has(from) || !sources.has(from) ||
        !asset.meta.roles.includes(from) || !Object.hasOwn(loaded.config.browser.roles,to)) {
      throw new CliError("Expected --asset and unique --map-role fixtureRole=configuredRole for a declared step role",2);
    }
    mappings.set(from,to);
  }
  const effective = (role?: string) => role && (mappings.get(role) ?? role);
  if (mappings.size && new Set([...sources].map(effective)).size !== sources.size) {
    throw new CliError("Cannot merge distinct fixture roles",2);
  }
  const preview = parsed.data.map(item => {
    const source = item.role ?? params.role;
    const role = effective(source);
    if (source && mappings.has(source)) item.role = role;
    return { label:item.label, method:item.method, source, role, table:item.recordTable, ready:item.ready };
  });
  const values = new Map<string,unknown>(flowParams(params.params));
  for (const [key,type] of Object.entries(asset?.meta.params ?? {})) {
    if (!values.has(key)) throw new CliError("Missing parameter: "+key,2);
    if (type==="json") {
      try { values.set(key, parseJsonLosslessBigInt(String(values.get(key)))); }
      catch { throw new CliError("Expected JSON parameter: "+key,2); }
    }
  }
  const template = draft ? batchTemplate(parsed.data,params.role,run.records.map(r=>r.id)) : undefined;
  const labels = new Set<string>();
  const initial = loadRoundVars(loaded.workspaceRoot, run.runId, params.round);
  let known = { ...initial };
  const root = join(loaded.workspaceRoot, ".vars", run.runId + "-" + params.round + "-batch");
  const journalPath = (label: string) => join(root, label + ".json");
  const evidence = (label: string) => join(runDir, "evidence", params.round, label + ".json");
  const fingerprint = createHash("sha256").update(JSON.stringify([
    parsed.data, params.role, params.testCase, [...values].sort(), loaded.config.env.api_base_url,
  ])).digest("hex");
  type Journal = {
    fingerprint: string; states: string[]; entry?: number; done?: boolean;
    outputs?: Record<string, unknown>;
  };
  const refs = new Map<string, Set<string>>();
  const journals = new Map<string, Journal>();
  const outputs = new Map<string, unknown>();
  const lookup = (validate: boolean) => (type: string, key: string): unknown => {
    if (type === "param") return values.get(key);
    if (type === "var") return Object.hasOwn(known, key) ? known[key] : undefined;
    if (!validate) return outputs.get(key);
    const label = [...labels].filter(l => key.startsWith(l + ".")).sort((a,b) => b.length - a.length)[0];
    if (!label) throw new CliError("Undefined or forward step reference: " + key, 2);
    refs.get(label)!.add(key.slice(label.length + 1));
    return "placeholder";
  };
  const fields = (item: typeof parsed.data[number]) => ({
    path: item.path, body: item.body, recordParent: item.recordParent, recordMarker: item.recordMarker,
    expectJson: item.expectJson,
  });
  for (const item of parsed.data) {
    const role = item.role ?? params.role;
    if (!role || !Object.hasOwn(loaded.config.browser.roles, role)) throw new CliError("Invalid role: " + item.label, 2);
    resolveRoleAuth({ loaded, role, targetUrl: new URL(loaded.config.env.api_base_url) });
    const readOnly = item.method === "GET";
    if (item.ready && (!readOnly || !item.expectJson.some(expr => !/^(?:code|success|status)\s*[=!#]/i.test(expr)))) {
      throw new CliError("Readiness requires GET and a business data assertion: " + item.label, 2);
    }
    const writeFields = [item.body, item.recordTable, item.recordIdPath, item.recordParent, item.recordMarker];
    if (readOnly ? writeFields.some(v => v !== undefined) : !item.body || !item.recordTable || !item.recordIdPath) {
      throw new CliError("GET is read-only; writes require body, recordTable and recordIdPath: " + item.label, 2);
    }
    const path = journalPath(item.label);
    if (labels.has(item.label) || (existsSync(path) ? !params.resume : existsSync(evidence(item.label)))) {
      throw new CliError("Duplicate evidence label. Reconcile prior writes before --resume: " + item.label, 2);
    }
    if (existsSync(path)) {
      const saved: Journal = JSON.parse(readFileSync(path, "utf8"));
      if (saved.fingerprint !== fingerprint) throw new CliError("Batch plan or parameters changed; cannot resume.", 2);
      journals.set(item.label, saved);
    }
    const checked = expandFlow(fields(item), lookup(true)) as ReturnType<typeof fields>;
    evaluateAssertions({ httpStatus: 200, jsonBody: {}, expectJson: checked.expectJson });
    if (!isSafeBatchPath(checked.path)) throw new CliError("Invalid batch path: " + item.label, 2);
    for (const spec of parseCaptureSpecs(item.capture)) known[spec.name] = "placeholder";
    labels.add(item.label);
    refs.set(item.label, new Set());
  }
  if (params.dryRun) return { ok:true, dryRun:true, preview, results:[] };
  const writes = parsed.data.filter(item => item.recordTable);
  if (writes.length) assertReviewedScope(runDir, params.round, loaded.config, {
    roles: writes.map(item => item.role ?? params.role!),
    writeCases: writes.map(item => item.testCase ?? params.testCase ?? item.label),
  });
  known = initial;
  const { testCase: batchCase, label: _label, ...request } = params;
  const results = [];
  let stoppedAt: string | undefined;
  let missingRoute = false;
  for (const item of parsed.data) {
    const { label } = item;
    const saved = journals.get(label);
    const writing = item.method !== "GET";
    if (saved && (writing || (saved.done && !item.ready))) {
      const entry = run.unregistered.filter(u => u.round === params.round)[(saved.entry ?? 0) - 1];
      const id = entry?.write?.registeredId;
      if (writing && (!id || !entry?.resolution || entry.table !== item.recordTable ||
          entry.case !== (item.testCase || batchCase || label) ||
          !run.records.some(r => r.round === params.round && r.table === item.recordTable && r.id === id))) {
        results.push({ label, ok: false, status: "RECONCILE_REQUIRED", entry: saved.entry });
        stoppedAt = label;
        break;
      }
      // Manual reconciliation confirms only the registered primary key. Never
      // pass fields from a rejected response to a later write.
      const data = saved.done || saved.states.includes("registered") ? { ...saved.outputs } : {};
      if (id && item.recordIdPath && String(data[item.recordIdPath]) !== id) {
        data[item.recordIdPath] = id;
      }
      const vars: Record<string, string> = {};
      for (const {name, path} of parseCaptureSpecs(item.capture)) {
        const val = data[path];
        if (val == null) throw new CliError("Missing capture; reconcile " + label + " before resuming.", 2);
        vars[name] = typeof val === "string" ? val : JSON.stringify(val);
      }
      if (Object.keys(vars).length) saveRoundVars(loaded.workspaceRoot, run.runId, params.round, vars);
      Object.assign(known, vars);
      for (const [key,value] of Object.entries(data)) outputs.set(label + "." + key, value);
      results.push({ label, ok: true, status: "SKIPPED", id, evidencePath: existsSync(evidence(label)) ? evidence(label) : undefined });
      continue;
    }
    const paused = dbRecovery(readStepLog(runDir, params.round));
    if (paused && writing) throw new CliError(paused.message, 1);
    const expanded = expandFlow(fields(item), lookup(false)) as ReturnType<typeof fields>;
    if (typeof expanded.path !== "string" || !isSafeBatchPath(expanded.path) || expanded.path.includes("{{")) {
      throw new CliError("Unsafe resolved API path: " + label, 2);
    }
    const journal: Journal = { fingerprint, states: [] };
    const persist = () => atomicWriteFile(journalPath(label), JSON.stringify(journal), 0o600);
    const paths = [...refs.get(label)!, ...parseCaptureSpecs(item.capture).map(c => c.path)];
    const onBatchEvent: ApiRequestParams["onBatchEvent"] = (state, entry, body) => {
      journal.entry = entry;
      journal.states.push(state);
      if (state === "observed") {
        const clean = redactSensitiveData(body);
        journal.outputs = Object.fromEntries(paths.map(path => [path, getJsonPath(clean, path)]));
      }
      persist();
    };
    // Recheck current readiness on resume and retain the earlier evidence.
    const savePath = item.ready && existsSync(evidence(label)) ? evidence(label + "-" + randomUUID()) : undefined;
    let result;
    try {
      result = await apiRequestCommand({
        ...request, ...item, ...expanded, savePath, body: undefined, batchCase, role: item.role ?? params.role,
        runId: run.runId, phase: "prep", pathOrUrl: expanded.path, fixtureBody: expanded.body, onBatchEvent,
      });
    } catch (err) {
      if (!journal.entry) throw err;
      results.push({ label, ok: false, status: "RECONCILE_REQUIRED", entry: journal.entry });
      stoppedAt = label;
      break;
    }
    const ok = result.ok && result.capturedKeys.length === item.capture.length;
    journal.done = ok;
    persist();
    results.push({ label, ok, role:item.role ?? params.role, ready:item.ready, httpStatus: result.httpStatus, sessionExpired: result.sessionExpired,
      ledger: result.ledger, capturedKeys: result.capturedKeys, evidencePath: result.evidencePath,
      states: journal.states, entry: journal.entry,
      status: ok ? "OK" : writing && !result.ledger?.registered ? "RECONCILE_REQUIRED" : "STOP" });
    if (!ok) {
      // Resource-level 404 and business errors do not establish endpoint drift.
      const payload = result.responseBody;
      const business = payload && typeof payload === "object" && ("code" in payload || "success" in payload);
      missingRoute = !result.sessionExpired && !business && !item.path.includes("{{") &&
        (result.httpStatus===404 || result.httpStatus===405);
      stoppedAt = label;
      break;
    }
    for (const [key,value] of Object.entries(journal.outputs ?? {})) outputs.set(label + "." + key, value);
    Object.assign(known, loadRoundVars(loaded.workspaceRoot, run.runId, params.round));
  }
  const result = { ok: !stoppedAt, results, ...(stoppedAt ? { stoppedAt } : {}) };
  const proven = result.ok && results.every(r=>r.status==="OK" && r.evidencePath && existsSync(r.evidencePath));
  if (draft && template && proven) {
    const ids = Object.fromEntries(results.map(r=>[r.label,r.ledger?.id]));
    atomicWriteFile(draft,JSON.stringify({...template,ids}),0o600);
  }
  // A different identity cannot certify or invalidate the original fixed-role recipe.
  if (asset && !mappings.size && (proven || missingRoute)) {
    transition(loaded.workspaceRoot,runDir,params.round,asset,proven?"verified":"contract",results.at(-1)!.label+".json");
  }
  if (loaded.config.execution?.metrics?.detailed_timing) {
    appendStepLog(runDir, {
      ...stepContext(params, "data"), round: params.round, ts: new Date().toISOString(),
      kind: "cmd", phase: "prep", action: "api-batch", durationMs: Math.max(0,Date.now()-batchStart), ok: result.ok, retry: false,
      outputBytes: Buffer.byteLength(formatResult(result, formatBatchResult, !!params.json)),
    });
  }
  return result;
}

export function formatBatchResult(r: Awaited<ReturnType<typeof apiBatchCommand>>): string {
  if ("preview" in r) return r.preview.map(step =>
    ["DRY-RUN", step.label, step.method, step.source + " -> " + step.role, step.table, step.ready].filter(Boolean).join(" ")
  ).join("\n");
  return r.results.map(step =>
    [step.label, step.status, step.ready, step.entry ? "entry=" + step.entry : "", step.httpStatus, step.ledger?.id ?? step.ledger?.warning, step.evidencePath].join(" ")
  ).join("\n");
}

// Retain explicit step bindings. Never infer a dependency merely from equal values.
function batchTemplate(plan:z.infer<typeof planSchema>,fallback:string|undefined,registered:string[]) {
  const params:Record<string,string> = Object.create(null);
  const roles=new Set<string>();
  const steps=plan.map(({testCase, ...item})=>{
    const role=item.role??fallback;
    if (!role) throw new CliError("Expected capture role",2);
    roles.add(role);
    guardText(JSON.stringify(item));
    if (item.recordMarker && !item.recordMarker.includes("{{param:") ||
        item.recordParent && !item.recordParent.includes("{{") ||
        /\/\d+\b|\d{5}/.test(item.path) || /\d{5}/.test(item.label) || item.expectJson.some(x=>/id\s*[!=]+\s*["']?\d/i.test(x))) {
      throw new CliError("Parameterize historical identifiers, labels and markers before capture",2);
    }
    const body=item.body && Object.fromEntries(Object.entries(item.body).map(([key,value])=>{
      if (!/^[a-z_][\w-]*$/i.test(key)) throw new CliError("Expected a stable batch field name",2);
      if (typeof value==="string" && /^\{\{(?:param|step):[\w.-]+\}\}$/.test(value)) return [key,value];
      if (JSON.stringify(value).includes("{{")) throw new CliError("Use whole-field bindings for captured body parameters",2);
      if (/ids?$/i.test(key) && registered.includes(String(value))) throw new CliError("Historical primary key in capture",2);
      const name=item.label+"."+key;
      params[name]="json";
      return [key,"{{param:"+name+"}}"];
    }));
    return {...item,role,body};
  });
  const text=JSON.stringify(steps);
  if (text.includes("{{var:") || /[\u4e00-\u9fff]{2,}/.test(text)) throw new CliError("Remove private variables or literal names from batch",2);
  for (const m of text.matchAll(/\{\{param:([\w.-]+)\}\}/g)) params[m[1]!]??="string";
  return {steps,params,roles:[...roles],touches:steps.map(s=>s.method+" "+s.path)};
}
