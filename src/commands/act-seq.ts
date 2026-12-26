import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { loadConfig } from "../core/config.js";
import { assertReviewedScope } from "../core/charter-review.js";
import { expandFlow, flowParams } from "../core/flow-params.js";
import { parseActArgs, parseWaitReadyArgs, type SequenceGuard } from "../core/role-browser.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import { appendStepLog } from "../core/step-log.js";
import { stepContext, type StepContext } from "../core/timing.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError, formatResult } from "../utils/output.js";
import { recipe, transition } from "../core/assets.js";
import { flowHash } from "./assets.js";
import { runExecCommand } from "./exec.js";

const arg = z.string().trim().min(1).max(512).refine(s => !s.startsWith("--"));
const step = z.object({
  action: z.enum(["open", "click", "fill", "press", "select", "wait", "expectText", "expectVisible", "screenshot"]),
  target: arg.optional(), value: z.string().optional(), text: arg.optional(),
  waitApi: arg.optional(), allowHttpError: z.boolean().optional(),
  expectHttp: z.number().int().min(100).max(599).optional(),
  timeoutMs: z.number().int().min(500).max(30000).optional(),
  write: z.boolean().optional(), writeTable: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_$.]*$/).optional(),
}).strict();

export async function actSequence(params: StepContext & {
  cwd: string; workspaceRoot?: string; configPath?: string; runId: string; round: string;
  saveNetwork?: boolean; file?: string; asset?: string; role: string; params?: string[]; screenshotDir?: string; json?: boolean;
}) {
  const batchStart = Date.now();
  const loaded = loadConfig(params.cwd, params);
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const run = loadRunFile(runDir);
  if (!run.rounds.some(r => r.round === params.round && r.status === "open") ||
      !params.role || !loaded.config.env.frontend_base_url) throw new CliError("Expected open round, --role and frontend URL", 2);
  const origin = new URL(loaded.config.env.frontend_base_url);
  const values = flowParams(params.params);
  if (!!params.file === !!params.asset) throw new CliError("Expected --file or --asset",2);
  const asset = params.asset ? recipe(loaded,"flow",params.asset) : undefined;
  if (asset && !asset.meta.roles.includes(params.role)) throw new CliError("Unexpected role for flow",2);
  const raw = asset ? asset.content : JSON.parse(readFileSync(resolve(params.cwd, params.file!), "utf8"));
  const capture = loaded.config.execution?.assets;
  const provenance = asset || capture?.enabled && capture.capture ? {inputHash:flowHash(raw), role:params.role} : {};
  const plan = z.array(step).min(1).safeParse(expandFlow(raw, (kind, key) => kind === "param" ? values.get(key) : undefined));
  if (!plan.success) throw new CliError("Invalid act-seq field: " + plan.error.issues[0]!.path.join("."), 2);
  const root = join(runDir, "evidence", params.round);
  const folder = params.screenshotDir ?? "seq-" + randomUUID();
  if (!/^[\w-]{1,64}$/.test(folder) || existsSync(join(root, folder))) {
    throw new CliError("--screenshot-dir must be a new simple folder name inside round evidence.", 2);
  }
  const dir = join(root, folder);
  const proof = join(dir, "steps.json");
  let writeSeen = false;
  const prepared = plan.data.map((s, i) => {
    const fail = (msg: string): never => { throw new CliError("Step " + (i + 1) + ": " + msg, 2); };
    const interactive = ["click","press","fill","select"].includes(s.action);
    const act = interactive || s.action === "open";
    if (interactive && !s.writeTable && s.write !== false) fail("declare write:false or writeTable + waitApi");
    if (s.write || s.writeTable) {
      if (!interactive || !s.writeTable || s.write === false || !s.waitApi || s.waitApi.includes(",") || !params.testCase) {
        fail("write requires --case, writeTable and one waitApi");
      }
    }
    if (writeSeen && act) fail("register the preceding write before another interaction");
    if (s.writeTable) writeSeen = true;
    if ((s.expectHttp || s.allowHttpError) && !s.waitApi) fail("expected waitApi");
    if (s.action === "expectText" && !s.text) fail("expected text");
    if (s.action === "expectVisible" && s.target?.startsWith("@")) fail("expected a stable readiness selector");
    if ((act || s.action === "expectVisible") !== !!s.target || (["fill","select"].includes(s.action) !== (s.value !== undefined))) fail("invalid target/value");
    if (interactive && s.action !== "press" && /^@/.test(s.target!)) {
      fail("act-seq needs a unique visible CSS selector. Use standalone act for a fresh @ref.");
    }
    const args = act ? ["act", s.action, s.target!] : ["wait-ready"];
    if (s.action === "open") {
      const url = new URL(s.target!, origin);
      if (url.origin !== origin.origin || url.username || url.password) fail("outside configured frontend");
      args[2] = url.href;
    }
    if (s.value !== undefined) args.push(s.value);
    if (s.waitApi) args.push("--wait-api", s.waitApi);
    if (s.timeoutMs) args.push("--timeout-ms", String(s.timeoutMs));
    if (s.expectHttp && act) args.push("--expect-http", String(s.expectHttp));
    if (s.allowHttpError) args.push("--allow-http-error");
    if (s.text) args.push("--text", s.text);
    if (act) {
      args.push("--no-snapshot");
      parseActArgs(args);
    } else parseWaitReadyArgs(args);
    const guard: SequenceGuard = { operation: s.action, readySelector: s.action === "expectVisible" ? s.target : undefined, expectedHttp: s.expectHttp,
      ...(s.action === "screenshot" ? { screenshot: join(dir, (i+1) + ".png") } : {}) };
    return { s, guard, args };
  });

  if (writeSeen) assertReviewedScope(runDir, params.round, loaded.config, {
    roles: [params.role], writeCases: [params.testCase!],
  });
  mkdirSync(dir, { recursive: true });
  const steps = [];
  const statuses: number[] = [];
  let write;
  let failure;
  for (const [index, { s, args, guard }] of prepared.entries()) {
    const result = await runExecCommand({ ...params, runId: run.runId, guard, saveNetwork: !!params.saveNetwork && !!s.waitApi, writeTable: s.writeTable,
      sequenceStep: index + 1, commandArgs: ["agent-browser", ...args] });
    // All identifiers stay in the ledger. Bound the inline receipt even on noisy pages.
    if (result.write) write = { ...result.write, requestIds: result.write.requestIds.slice(-4) };
    if (guard.status) statuses.push(guard.status);
    const detail = {
      step: index + 1, action: s.action, ok: result.entry.ok, durationMs: result.entry.durationMs,
      archive: result.entry.archive, network: result.network, http: guard.status, expectedHttp: s.expectHttp, candidates: guard.candidates,
      screenshot: guard.screenshot && relative(runDir, guard.screenshot),
      snapshot: guard.snapshot, write: result.write ? write : undefined,
    };
    steps.push(detail);
    if (!result.entry.ok) {
      const message = result.output ?? "";
      const reason = /Blank page|Unexpected origin or login page|Expected exactly one matching element|Element is not visible|timed out|No network baseline|RECONCILE_REQUIRED|new API request failed|business API returned error status/.exec(message)?.[0];
      failure = { ...detail, expected: guard.candidates !== undefined && guard.candidates !== 1
        ? "exactly one matching element" : reason === "Element is not visible"
          ? "visible element" : s.expectHttp ?? (s.action === "expectVisible" ? "unique visible marker" : s.text ? "visible text" : "ready page"),
        actual: reason ?? "browser command failed" };
    }
    atomicWriteFile(proof, JSON.stringify({ ...provenance, steps, failure }, null, 2), 0o600);
    if (failure) break;
  }
  const result = { ok: !failure, completed: steps.length - Number(!!failure), total: prepared.length,
    http: statuses.slice(-12), evidence: relative(runDir, proof), write, failure };
  if (asset && (result.ok && !write || failure?.candidates === 0)) {
    transition(loaded.workspaceRoot,runDir,params.round,asset,result.ok?"verified":"contract",relative(root,proof));
  }
  if (loaded.config.execution?.metrics?.detailed_timing) {
    appendStepLog(runDir, { ...stepContext(params, "ui"), ts: new Date().toISOString(), round: params.round,
      kind: "cmd", phase: "exec", action: "act-seq", ok: result.ok, retry: false, durationMs: Math.max(0,Date.now()-batchStart),
      outputBytes: Buffer.byteLength(formatResult(result, v => JSON.stringify(v), !!params.json)) });
  }
  return result;
}
