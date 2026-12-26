import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { networkEvidence, networkReceipt, type BriefOptions } from "./receipt.js";
import { atomicWriteFile } from "../utils/fs.js";
import { runForwarded } from "../utils/child.js";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { type LoadedConfig, resolvePathFromRepo } from "./config.js";
import { CliError } from "../utils/output.js";

function isDynamicPathSegment(seg: string): boolean {
  if (!seg) return false;
  // Pure numeric IDs (e.g. 12, 10086, snowflake IDs)
  if (/^\d+$/.test(seg)) return true;
  // Standard UUIDs
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)) return true;
  // Long hex hashes / MongoDB ObjectIds (>= 16 hex chars)
  if (/^[0-9a-f]{16,}$/i.test(seg)) return true;
  // Long mixed alphanumeric IDs/tokens (>= 12 chars containing at least one digit)
  if (seg.length >= 12 && /\d/.test(seg) && /^[a-z0-9_-]+$/i.test(seg)) return true;
  // Overly long non-slug segments (> 30 chars)
  if (seg.length > 30) return true;
  return false;
}

// Only emit candidate routes observed on the configured service. Never print the network dump.
export function observedRoutes(baseUrl: string, requests: unknown[]) {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, "") + "/";
  const routes = new Set<string>();
  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    const { method, url, resourceType } = req as Record<string, unknown>;
    if (typeof url !== "string" || typeof method !== "string" || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) continue;
    if (resourceType && !/^(fetch|xhr)$/i.test(String(resourceType))) continue;
    let u: URL;
    try { u = new URL(url); } catch { continue; }
    if (u.origin !== base.origin || !u.pathname.startsWith(prefix)) continue;
    const parts = u.pathname.slice(prefix.length).split("/");
    const path = parts.map(p => isDynamicPathSegment(p) ? ":id" : p).join("/");
    routes.add(method + " /" + path);
  }
  return [...routes].sort();
}

function normalizeRoutePath(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  return trimmed || "/";
}

function normalizeHashPath(hash: string): string {
  const withoutQuery = hash.split("?")[0] ?? "";
  return withoutQuery.replace(/\/+$/, "");
}

export function isMatchingVerifyRoute(
  currentUrl: string,
  targetUrl: string,
  expiredIndicator?: string,
): { ok: boolean; reason?: string } {
  let current: URL;
  let target: URL;
  try {
    current = new URL(currentUrl);
    target = new URL(targetUrl);
  } catch {
    return { ok: false, reason: "invalid URL returned by browser" };
  }
  const safeCurrent = `${current.origin}${current.pathname}${normalizeHashPath(current.hash)}`;
  if (expiredIndicator && current.href.includes(expiredIndicator)) {
    return { ok: false, reason: `hit expired_indicator "${expiredIndicator}" at ${safeCurrent}` };
  }
  if (current.origin !== target.origin) {
    return { ok: false, reason: `unexpected origin ${current.origin} (expected ${target.origin})` };
  }
  const curPath = normalizeRoutePath(current.pathname);
  const tgtPath = normalizeRoutePath(target.pathname);
  const pathOk = curPath === tgtPath || (tgtPath !== "/" && curPath.startsWith(tgtPath + "/"));
  if (!pathOk) {
    return { ok: false, reason: `route mismatch: got ${curPath}, expected ${tgtPath}` };
  }
  if (target.hash) {
    const curHash = normalizeHashPath(current.hash);
    const tgtHash = normalizeHashPath(target.hash);
    const hashOk = curHash === tgtHash || curHash.startsWith(tgtHash + "/");
    if (!hashOk) {
      return { ok: false, reason: `hash route mismatch: got ${curHash || "(empty)"}, expected ${tgtHash}` };
    }
  }
  return { ok: true };
}

const FORBIDDEN_BATCH_ITEM_RE =
  /(?:^|\s)(?:--(?:session|session-name|state|restore|profile|cdp|auto-connect)(?:=|\s|$)|state\s+load(?:\s|$)|(?:close|quit|exit)\s+--all(?:\s|$))/i;

export function normalizeRoleBatchArgs(args: string[]): {
  normalizedArgs: string[];
  stepCount: number;
} {
  const rest = args.slice(1);
  let hasBail = false;
  let stepCount = 0;

  for (const token of rest) {
    if (token === "--bail") {
      hasBail = true;
      continue;
    }
    if (FORBIDDEN_BATCH_ITEM_RE.test(token)) {
      throw new CliError(
        "Batch item must not override role session/state or close all sessions.",
        2,
      );
    }
    if (token === "--json" || token === "--omit-command") continue;
    stepCount += 1;
  }

  return {
    normalizedArgs: hasBail ? ["batch", ...rest] : ["batch", "--bail", ...rest],
    stepCount,
  };
}

export function buildWaitReadyMaskFn(selectors: string[]): string {
  const serialized = JSON.stringify(selectors);
  return `(() => ${serialized}.every((s) => Array.from(document.querySelectorAll(s)).every((el) => { const st = window.getComputedStyle(el); const r = el.getBoundingClientRect(); return st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0 || (r.width === 0 && r.height === 0); })))()`;
}

export interface WaitReadyOptions {
  textMarker?: string;
  waitApis: string[];
  timeoutMs: number;
  sinceCount?: number;
  afterId?: string;
  requestId?: string;
  allowHttpError?: boolean;
}

export function parseWaitReadyArgs(args: string[]): WaitReadyOptions {
  let textMarker: string | undefined;
  const waitApis: string[] = [];
  let timeoutMs = 12000;
  let sinceCount: number | undefined;
  let afterId: string | undefined;
  let requestId: string | undefined;
  let allowHttpError = false;

  for (let i = 1; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--text" && args[i + 1]) {
      textMarker = args[i + 1]!.trim();
      i += 1;
    } else if (token === "--wait-api" && args[i + 1]) {
      const parts = args[i + 1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      waitApis.push(...parts);
      i += 1;
    } else if (token === "--timeout-ms" && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1]!, 10);
      if (!Number.isInteger(parsed) || parsed < 500 || parsed > 30000) {
        throw new CliError("wait-ready --timeout-ms must be an integer between 500 and 30000", 2);
      }
      timeoutMs = parsed;
      i += 1;
    } else if (token === "--since-count" && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1]!, 10);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new CliError("wait-ready --since-count must be a non-negative integer", 2);
      }
      sinceCount = parsed;
      i += 1;
    } else if (token === "--request-id" && args[i + 1]) {
      requestId = args[++i]!.trim();
    } else if (token === "--after-id" && args[i + 1]) {
      afterId = args[i + 1]!.trim();
      i += 1;
    } else if (token === "--allow-http-error") {
      allowHttpError = true;
    } else {
      throw new CliError(
        "Usage: agent-browser wait-ready [--text <visible text>] [--wait-api <pathSubstring>] [--since-count <n> | --after-id <reqId> | --request-id <reqId>] [--allow-http-error] [--timeout-ms <500..30000>]",
        2,
      );
    }
  }
  if (requestId !== undefined && (!requestId || waitApis.length !== 1 || sinceCount !== undefined || afterId !== undefined)) {
    throw new CliError("--request-id requires exactly one --wait-api and no other baseline.", 2);
  }
  return { textMarker, waitApis, timeoutMs, sinceCount, afterId, allowHttpError, requestId };
}

export interface WaitApiEvaluation {
  missing: string[];
  pending?: Array<{ pattern: string; id?: string }>;
  httpErrors: Array<{ pattern: string; status: number; url: string; id?: string }>;
  matched: Array<{ pattern: string; status: number; url: string; id?: string }>;
}

export function extractRequestId(req: unknown): string | undefined {
  if (!req || typeof req !== "object") return undefined;
  const r = req as Record<string, unknown>;
  const raw = r.id ?? r.requestId;
  return raw !== undefined && raw !== null && String(raw).trim() !== ""
    ? String(raw).trim()
    : undefined;
}

export function sliceRequestsSince(
  requests: unknown[],
  options?: { sinceCount?: number; afterId?: string; seenIds?: Set<string> },
): unknown[] {
  if (options?.seenIds && options.seenIds.size > 0) {
    return requests.filter((req, idx) => {
      const id = extractRequestId(req);
      if (id) return !options.seenIds!.has(id);
      return options.sinceCount !== undefined ? idx >= options.sinceCount : true;
    });
  }
  if (options?.afterId) {
    const idx = requests.findIndex((req) => extractRequestId(req) === options.afterId);
    return idx >= 0 ? requests.slice(idx + 1) : [];
  }
  if (options?.sinceCount !== undefined) {
    return requests.slice(Math.min(options.sinceCount, requests.length));
  }
  return requests;
}

/**
 * Evaluates completed fetch/xhr business API requests against expected patterns.
 * - Requests missing a valid numeric HTTP status (> 0) are treated as IN-FLIGHT (not matched).
 * - HTTP 4xx/5xx responses are reported in `httpErrors` unless `allowHttpError` is set.
 * - Uses the latest matching request per pattern so a stale historical 200 does not mask a new failure.
 */
export function evaluateWaitApiRequests(
  requests: unknown[],
  patterns: string[],
  options?: {
    sinceCount?: number;
    afterId?: string;
    requestId?: string;
    seenIds?: Set<string>;
    allowHttpError?: boolean;
    expectHttp?: number;
  },
): WaitApiEvaluation {
  if (patterns.length === 0) return { missing: [], httpErrors: [], matched: [] };
  const scoped = options?.requestId
    ? requests.filter(req => extractRequestId(req) === options.requestId)
    : sliceRequestsSince(requests, options);

  const candidates: Array<{ url: string; lowerUrl: string; status: number; id?: string }> = [];
  for (const req of scoped) {
    if (!req || typeof req !== "object") continue;
    const { url, resourceType, status } = req as Record<string, unknown>;
    if (typeof url !== "string" || !url) continue;
    if (resourceType && !/^(fetch|xhr)$/i.test(String(resourceType))) continue;
    // A later in-flight request must not be masked by an earlier completed one.
    const numStatus = Number(status);
    candidates.push({
      url,
      lowerUrl: url.toLowerCase(),
      status: numStatus,
      id: extractRequestId(req),
    });
  }

  const missing: string[] = [];
  const pending: NonNullable<WaitApiEvaluation["pending"]> = [];
  const httpErrors: WaitApiEvaluation["httpErrors"] = [];
  const matched: Array<{ pattern: string; status: number; url: string; id?: string }> = [];

  for (const pat of patterns) {
    const lowerPat = pat.toLowerCase();
    // Pick the latest matching request in scope
    let latest: (typeof candidates)[number] | undefined;
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      if (candidates[i]!.lowerUrl.includes(lowerPat)) {
        latest = candidates[i]!;
        break;
      }
    }
    if (!latest || !Number.isFinite(latest.status) || latest.status <= 0) {
      if (latest) pending.push({ pattern: pat, id: latest.id });
      missing.push(pat);
      continue;
    }
    const statusFail =
      options?.expectHttp !== undefined
        ? latest.status !== options.expectHttp
        : !options?.allowHttpError && latest.status >= 400;
    if (statusFail) {
      httpErrors.push({ pattern: pat, status: latest.status, url: latest.url, id: latest.id });
    } else {
      matched.push({ pattern: pat, status: latest.status, url: latest.url, id: latest.id });
    }
  }

  return { missing, httpErrors, matched, ...(pending.length ? { pending } : {}) };
}

export function findMissingApiPatterns(
  requests: unknown[],
  patterns: string[],
  options?: { sinceCount?: number; afterId?: string; allowHttpError?: boolean },
): string[] {
  return evaluateWaitApiRequests(requests, patterns, options).missing;
}

export interface ActOptions {
  verb: "click" | "fill" | "press" | "open" | "select";
  target: string;
  value?: string;
  waitApis: string[];
  expectHttp?: number;
  allowHttpError: boolean;
  textMarker?: string;
  screenshotPath?: string;
  includeSnapshot: boolean;
  timeoutMs: number;
}

export function parseActArgs(args: string[]): ActOptions {
  const verbRaw = args[1]?.trim().toLowerCase();
  if (verbRaw !== "click" && verbRaw !== "fill" && verbRaw !== "press" && verbRaw !== "open" && verbRaw !== "select") {
    throw new CliError(
      "Usage: agent-browser act <click|fill|press|open|select> <target> [value] [--wait-api <pat>] [--expect-http <code>] [--allow-http-error] [--text <visible>] [--screenshot <path>] [--no-snapshot] [--timeout-ms <500..30000>]",
      2,
    );
  }
  const target = args[2]?.trim();
  if (!target || target.startsWith("--")) {
    throw new CliError(`act ${verbRaw} requires a target argument (e.g. @e12 or URL).`, 2);
  }
  let idx = 3;
  let value: string | undefined;
  if (verbRaw === "fill" || verbRaw === "select") {
    const val = args[3];
    if (val === undefined || val.startsWith("--")) {
      throw new CliError("act fill/select requires <target> <value>.", 2);
    }
    value = val;
    idx = 4;
  }

  const waitApis: string[] = [];
  let expectHttp: number | undefined;
  let allowHttpError = false;
  let textMarker: string | undefined;
  let screenshotPath: string | undefined;
  let includeSnapshot = true;
  let timeoutMs = 12000;

  for (let i = idx; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--wait-api" && args[i + 1]) {
      waitApis.push(
        ...args[i + 1]!
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      i += 1;
    } else if (token === "--expect-http" && args[i + 1]) {
      const code = Number.parseInt(args[i + 1]!, 10);
      if (!Number.isInteger(code) || code < 100 || code > 599) {
        throw new CliError("act --expect-http must be an HTTP status code (100-599)", 2);
      }
      expectHttp = code;
      i += 1;
    } else if (token === "--allow-http-error") {
      allowHttpError = true;
    } else if (token === "--text" && args[i + 1]) {
      textMarker = args[i + 1]!.trim();
      i += 1;
    } else if (token === "--screenshot" && args[i + 1]) {
      screenshotPath = args[i + 1]!.trim();
      i += 1;
    } else if (token === "--no-snapshot") {
      includeSnapshot = false;
    } else if (token === "--timeout-ms" && args[i + 1]) {
      const parsed = Number.parseInt(args[i + 1]!, 10);
      if (!Number.isInteger(parsed) || parsed < 500 || parsed > 30000) {
        throw new CliError("act --timeout-ms must be an integer between 500 and 30000", 2);
      }
      timeoutMs = parsed;
      i += 1;
    } else {
      throw new CliError(`Unknown act option "${token}".`, 2);
    }
  }

  return {
    verb: verbRaw,
    target,
    value,
    waitApis,
    expectHttp,
    allowHttpError,
    textMarker,
    screenshotPath,
    includeSnapshot,
    timeoutMs,
  };
}

function sleepSyncMs(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, ms);
}

export type NetworkProof = { id: string; bodyStatus: string; file?: string };
export interface SequenceGuard {
  operation: string;
  readySelector?: string;
  screenshot?: string;
  expectedHttp?: number;
  candidates?: number;
  status?: number;
  snapshot?: string[];
}

export async function runRoleBrowser(loaded: LoadedConfig, cwd: string, runId: string, round: string, role: string, args: string[],
  beforeWrite?: () => void, brief?: BriefOptions & { file: string }, guard?: SequenceGuard, archive?: {dir:string; proofs:NetworkProof[]; missing:number; pendingIds:string[]}) {
  const cfg = loaded.config.browser.roles[role];
  if (!/^[\p{L}\p{N}_-]+$/u.test(role) || !cfg?.state_file) throw new CliError("Expected a configured role with state_file", 2);
  const state = resolvePathFromRepo(loaded.repoRoot, cfg.state_file);
  if (!existsSync(state)) throw new CliError("Role state file missing. Save authorized state before restoring.", 2);
  if (!args[0] || args.some(s => /^--(?:session|session-name|state|restore|profile|cdp|auto-connect)(=|$)/.test(s)) ||
      (args[0] === "state" && args[1] === "load")) {
    throw new CliError("Use the role session and state from config. To reload, close this session and verify again.", 2);
  }
  const measure = !!loaded.config.execution?.metrics?.detailed_timing;
  const prefix = ["--session", ["selftest", runId, round, role].join("-"), "--state", state];
  const capture = (...command: string[]) => {
    const child = spawnSync("agent-browser", [...prefix, ...command], {
      cwd, encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    });
    if (child.status !== 0) throw new Error("agent-browser " + command[0] + " failed or timed out");
    return child.stdout.trim();
  };
  function saveNetworkEvidence(file: string, evidence: ReturnType<typeof networkReceipt>["evidence"]) {
    const capturedAt = new Date().toISOString();
    const stamp = (item: ReturnType<typeof networkEvidence>) => ({ ...item, runId, round, role, capturedAt });
    const record = Array.isArray(evidence) ? evidence.map(stamp) : stamp(evidence);
    atomicWriteFile(file, JSON.stringify(record, null, 2) + "\n", 0o600);
  }
  // Save completed matches before another navigation can evict their bodies.
  // Never turn a capture error into a retry of a dispatched write.
  function archiveMatches(result: WaitApiEvaluation) {
    if (!archive) return;
    archive.missing = result.missing.length;
    archive.pendingIds = [...new Set((result.pending ?? []).flatMap(p =>
      p.id && /^[\w.:-]{1,128}$/.test(p.id) ? [p.id] : []))];
    for (const {id,url} of [...result.matched,...result.httpErrors]) {
      if (!id || !/^[\w.:-]{1,128}$/.test(id)) {
        archive.proofs.push({id:"",bodyStatus:"capture-failed"});
        continue;
      }
      if (archive.proofs.some(p=>p.id===id)) continue;
      const proof: NetworkProof = {id,bodyStatus:"capture-failed"};
      archive.proofs.push(proof);
      try {
        const origin = new URL(url).origin;
        if (![loaded.config.env.api_base_url,loaded.config.env.frontend_base_url].some(base=>base && new URL(base).origin===origin)) continue;
        // Browser status can precede loadingFinished. Poll only this request's metadata.
        let evidence: ReturnType<typeof networkEvidence> | undefined;
        for (let attempt=0; attempt<5; attempt++) {
          if (attempt) sleepSyncMs(150);
          const raw = JSON.parse(capture("--json","network","request",id));
          if (!raw.success || raw.data?.url!==url || extractRequestId(raw.data)!==id) break;
          evidence = networkEvidence(raw.data);
          if (evidence.bodyStatus!=="unavailable" || raw.data.status===204) break;
        }
        if (!evidence) continue;
        const file = "network/"+randomUUID()+".json";
        saveNetworkEvidence(join(archive.dir, file), evidence);
        proof.file=file;
        proof.bodyStatus=evidence.bodyStatus;
      } catch { /* preserve capture-failed in the receipt */ }
    }
  }
  function checkPage() {
    if (!guard) return;
    const url = new URL(capture("get", "url"));
    if (url.origin !== new URL(loaded.config.env.frontend_base_url!).origin ||
        (cfg?.expired_indicator && url.href.includes(cfg.expired_indicator)) ||
        /(?:^|\/)(login|signin|sso)(?:[/?#]|$)/i.test(url.pathname + url.hash)) {
      throw new Error("Unexpected origin or login page");
    }
    if (!capture("get", "text", "body").trim()) throw new Error("Blank page");
  }
  function failureSnapshot() {
    if (!guard) return;
    try {
      // Structural snapshot only: omit input values, visible names and user text.
      guard.snapshot = capture("snapshot", "-i").split("\n").flatMap(line => {
        const ref = line.match(/\[ref=(e\d+)\]/);
        const role = line.match(/^\s*- ([a-z]+)\b/);
        return role && ref ? [(role[1] + " @" + ref[1]).slice(0, 64)] : [];
      }).slice(0, 24);
    } catch { guard.snapshot = []; }
  }
  if (brief) {
    const command = args.filter(s => s !== "--json");
    if (command.length === 1 && (command[0] === "errors" || command[0] === "console")) {
      if (brief.rows || brief.pick?.length || brief.requestPick?.length || brief.maxItems !== undefined) {
        throw new CliError("Browser health counts do not support projections.", 2);
      }
      const raw = capture("--json", command[0]);
      const result = JSON.parse(raw);
      const rows = result?.data?.[command[0] === "errors" ? "errors" : "messages"];
      if (result?.success !== true || !Array.isArray(rows)) throw new CliError("Browser health query failed.", 1);
      // Free-form console text can contain credentials. Only attest the count.
      const evidence = { command: "agent-browser " + command[0], role, timestamp: new Date().toISOString(),
        exitCode: 0, jsonBytes: Buffer.byteLength(raw), count: rows.length };
      atomicWriteFile(brief.file, JSON.stringify(evidence, null, 2) + "\n", 0o600);
      return { exitCode: 0, output: JSON.stringify({ ...evidence, evidencePath: brief.file }) };
    }
    if (command[0] !== "network" || !(
        (command[1] === "request" && command.length === 3 && /^[\w.:]+[\w.:-]*$/.test(command[2]!)) ||
        (command[1] === "requests" && command.slice(2).length % 2 === 0 &&
          command.slice(2).every((v, i) => i % 2 ? !v.startsWith("--") : ["--filter","--method","--status","--type"].includes(v))))) {
      throw new CliError("--brief supports errors, console, network request <id> or network requests with read filters.", 2);
    }
    const result = JSON.parse(capture("--json", ...command));
    if (!result.success) throw new CliError("Network capture failed.", 1);
    const { evidence, summary } = networkReceipt(result.data, brief);
    saveNetworkEvidence(brief.file, evidence);
    return { exitCode: 0, output: JSON.stringify({ ...summary, evidencePath: brief.file }) };
  }
  if (args[0] === "verify") {
    const base = loaded.config.env.frontend_base_url;
    const ready = args[1]?.trim();
    if (!base || !cfg.verify_url || !ready || args.length !== 2) {
      throw new CliError("Set frontend_base_url, role.verify_url and supply verify <visible role-specific text>", 2);
    }
    const target = new URL(cfg.verify_url, base);
    if (target.origin !== new URL(base).origin || target.pathname === "/" && !target.hash.startsWith("#/")) {
      throw new CliError("verify_url must be a concrete frontend route on the configured origin", 2);
    }
    const checkRoute = () => {
      const currentHref = capture("get", "url");
      const check = isMatchingVerifyRoute(currentHref, target.href, cfg.expired_indicator);
      if (!check.ok) throw new Error(check.reason ?? "Unexpected route or expired login");
    };
    let stage="navigation";
    try {
      capture("open", target.href);
      stage="route";
      checkRoute();
      stage="visible marker";
      capture("wait", "--text", ready);
      stage="final route";
      checkRoute();
      return { exitCode: 0, note: "Verified route and visible page marker. Confirm account and organization." };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        note: `Role page check failed at ${stage} (${detail}). Check the current route and loading state before retrying. Login expiry is not inferred from a timeout.`,
      };
    }
  }
  if (args[0] === "discover") {
    const base = loaded.config.env.api_base_url;
    if (!base || args.length !== 1) throw new CliError("discover requires env.api_base_url and no additional arguments", 2);
    try {
      const data = JSON.parse(capture("--json", "network", "requests"));
      if (!data.success || !Array.isArray(data.data?.requests)) throw new Error();
      return { exitCode: 0, routes: observedRoutes(base, data.data.requests) };
    } catch {
      return { exitCode: 1, note: "Unable to read agent-browser network requests" };
    }
  }
  if (args[0] === "wait-ready") {
    const { textMarker, waitApis, timeoutMs, sinceCount, afterId, allowHttpError, requestId } =
      parseWaitReadyArgs(args);
    try {
      // Best-effort networkidle (pages with SSE/polling may time out; do not hard-fail)
      spawnSync("agent-browser", [...prefix, "wait", "--load", "networkidle"], {
        cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
      });
      let matchedApiSummary = "";
      if (waitApis.length > 0) {
        const deadline = Date.now() + timeoutMs;
        let evalRes: WaitApiEvaluation = { missing: [...waitApis], httpErrors: [], matched: [] };
        while (Date.now() <= deadline) {
          try {
            const raw = capture("--json", "network", "requests");
            const data = JSON.parse(raw) as { success?: boolean; data?: { requests?: unknown[] } };
            if (data.success && Array.isArray(data.data?.requests)) {
              evalRes = evaluateWaitApiRequests(data.data.requests, waitApis, {
                sinceCount,
                afterId,
                requestId,
                expectHttp: guard?.expectedHttp,
                allowHttpError,
              });
              if (evalRes.missing.length === 0) break;
            }
          } catch {
            // retry until deadline
          }
          if (Date.now() + 300 > deadline) break;
          sleepSyncMs(300);
        }
        archiveMatches(evalRes);
        if (evalRes.missing.length > 0) {
          throw new Error(
            `timed out (${timeoutMs}ms) waiting for completed business API response: ${evalRes.missing.join(", ")}`,
          );
        }
        if (guard) guard.status = evalRes.httpErrors[0]?.status ?? evalRes.matched[0]?.status;
        if (evalRes.httpErrors.length > 0) {
          const errSummary = evalRes.httpErrors
            .map((e) => `${e.pattern} -> HTTP ${e.status}`)
            .join("; ");
          throw new Error(`business API returned error status (${errSummary})`);
        }
        matchedApiSummary = evalRes.matched
          .map((m) => `${m.pattern}(${m.status})`)
          .join(", ");
      }
      const maskSelectors = loaded.config.browser.loading_mask_selectors ?? [];
      if (maskSelectors.length > 0) {
        capture("wait", "--fn", buildWaitReadyMaskFn(maskSelectors));
      }
      if (textMarker) {
        capture("wait", "--text", textMarker);
      }
      const currentHref = capture("get", "url");
      if (!guard && cfg.expired_indicator && currentHref.includes(cfg.expired_indicator)) {
        throw new Error(`hit expired_indicator "${cfg.expired_indicator}"`);
      }
      checkPage();
      if (guard?.readySelector) {
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const count = Number(capture("get", "count", guard.readySelector));
          if (count > 1) throw new Error("Expected exactly one matching element");
          if (count === 1 && capture("is", "visible", guard.readySelector) === "true") break;
          if (Date.now() + 150 > deadline) throw new Error("timed out waiting for visible marker");
          sleepSyncMs(150);
        }
        checkPage();
      }
      if (guard?.screenshot) capture("screenshot", guard.screenshot);
      const details = [
        matchedApiSummary ? `matched API [${matchedApiSummary}]` : "",
        maskSelectors.length > 0 ? `${maskSelectors.length} mask selector(s) cleared` : "",
        textMarker ? `matched "${textMarker}"` : "",
      ].filter(Boolean);
      return {
        exitCode: 0,
        screenshot: guard?.screenshot,
        note: `Page ready${details.length > 0 ? ` (${details.join("; ")})` : ""}`,
      };
    } catch (err) {
      failureSnapshot();
      const detail = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        note: `wait-ready failed (${detail}). Re-snapshot before interacting.`,
      };
    }
  }
  if (args[0] === "act") {
    const opts = parseActArgs(args);
    if (beforeWrite && opts.waitApis.length !== 1) {
      throw new CliError("Tracked act requires exactly one --wait-api for the write endpoint.", 2);
    }
    const requestIds = new Set<string>();
    try {
      if (guard && opts.verb !== "open") {
        checkPage();
        const masks = loaded.config.browser.loading_mask_selectors ?? [];
        if (masks.length) capture("wait", "--fn", buildWaitReadyMaskFn(masks));
        if (opts.verb !== "press") {
          guard.candidates = Number(capture("get", "count", opts.target));
          if (guard.candidates !== 1) throw new Error("Expected exactly one matching element");
          if (capture("is", "visible", opts.target) !== "true") throw new Error("Element is not visible");
        }
      }
      // 1. Capture network baseline before action (never clears history so `discover` stays intact)
      const beforeIds = new Set<string>();
      let beforeCount = 0;
      let baselineReady = false;
      if (opts.waitApis.length > 0) {
        try {
          const preRaw = capture("--json", "network", "requests");
          const preData = JSON.parse(preRaw) as {
            success?: boolean;
            data?: { requests?: unknown[] };
          };
          if (preData.success && Array.isArray(preData.data?.requests)) {
            baselineReady = true;
            beforeCount = preData.data.requests.length;
            for (const req of preData.data.requests) {
              const id = extractRequestId(req);
              if (id) beforeIds.add(id);
            }
          }
        } catch {
          // Proceed with empty baseline if network log isn't initialized yet
        }
      }

      if ((beforeWrite || archive || (guard && opts.waitApis.length)) && !baselineReady) throw new Error("No network baseline; write not dispatched");
      beforeWrite?.();
      // 2. Execute the user action
      if (opts.verb === "fill" || opts.verb === "select") {
        capture(opts.verb, opts.target, opts.value!);
      } else {
        capture(opts.verb, opts.target);
      }

      // 3. Wait for NEW matching completed requests only
      let matchedApiSummary = "";
      if (opts.waitApis.length > 0) {
        const deadline = Date.now() + opts.timeoutMs;
        let evalRes: WaitApiEvaluation = {
          missing: [...opts.waitApis],
          httpErrors: [],
          matched: [],
        };
        while (Date.now() <= deadline) {
          try {
            const raw = capture("--json", "network", "requests");
            const data = JSON.parse(raw) as {
              success?: boolean;
              data?: { requests?: unknown[] };
            };
            if (data.success && Array.isArray(data.data?.requests)) {
              evalRes = evaluateWaitApiRequests(data.data.requests, opts.waitApis, {
                seenIds: beforeIds,
                sinceCount: beforeCount,
                expectHttp: opts.expectHttp,
                allowHttpError: opts.allowHttpError,
              });
              for (const req of [...evalRes.matched, ...evalRes.httpErrors, ...(evalRes.pending ?? [])]) {
                if (req.id && /^[\w.:-]{1,128}$/.test(req.id)) requestIds.add(req.id);
              }
              if (evalRes.missing.length === 0) break;
            }
          } catch {
            // retry until deadline
          }
          if (Date.now() + 300 > deadline) break;
          sleepSyncMs(300);
        }
        archiveMatches(evalRes);
        if (evalRes.missing.length > 0) {
          throw new Error(
            `timed out (${opts.timeoutMs}ms) waiting for NEW completed API response: ${evalRes.missing.join(", ")}`,
          );
        }
        if (evalRes.httpErrors.length > 0) {
          const errSummary = evalRes.httpErrors
            .map((e) => `${e.pattern} -> HTTP ${e.status}`)
            .join("; ");
          if (guard) guard.status = evalRes.httpErrors[0]?.status;
          throw new Error(`new API request failed (${errSummary})`);
        }
        if (guard) guard.status = evalRes.matched[0]?.status;
        matchedApiSummary = evalRes.matched
          .map((m) => `${m.pattern}(${m.status})`)
          .join(", ");
      } else {
        spawnSync("agent-browser", [...prefix, "wait", "--load", "networkidle"], {
          cwd,
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "ignore"],
        });
      }

      // 4. Wait for loading masks to clear, optional visible text, and check session expiration
      const maskSelectors = loaded.config.browser.loading_mask_selectors ?? [];
      if (maskSelectors.length > 0) {
        capture("wait", "--fn", buildWaitReadyMaskFn(maskSelectors));
      }
      if (opts.textMarker) {
        capture("wait", "--text", opts.textMarker);
      }
      const currentHref = capture("get", "url");
      if (!guard && cfg.expired_indicator && currentHref.includes(cfg.expired_indicator)) {
        throw new Error(`hit expired_indicator "${cfg.expired_indicator}"`);
      }

      checkPage();
      // 5. Optional screenshot + default interactive snapshot
      if (opts.screenshotPath) {
        capture("screenshot", opts.screenshotPath);
      }
      const snapshot = opts.includeSnapshot ? capture("snapshot", "-i") : undefined;

      const details = [
        `${opts.verb} ${opts.target}`,
        matchedApiSummary ? `new API [${matchedApiSummary}]` : "",
        maskSelectors.length > 0 ? `${maskSelectors.length} mask(s) cleared` : "",
        opts.textMarker ? `text "${opts.textMarker}"` : "",
        opts.screenshotPath ? `shot ${opts.screenshotPath}` : "",
      ].filter(Boolean);
      return {
        exitCode: 0,
        screenshot: opts.screenshotPath,
        requestIds: [...requestIds],
        note: `Act ready (${details.join("; ")})`,
        ...(snapshot !== undefined ? { output: snapshot } : {}),
      };
    } catch (err) {
      failureSnapshot();
      const detail = err instanceof Error ? err.message : String(err);
      return {
        exitCode: 1,
        requestIds: [...requestIds],
        note: `act ${opts.verb} failed (${detail}).` + (beforeWrite ? "" : " Re-snapshot before interacting."),
      };
    }
  }
  if (args[0] === "batch") {
    const { normalizedArgs, stepCount } = normalizeRoleBatchArgs(args);
    const child = await runForwarded("agent-browser", [...prefix, ...normalizedArgs], cwd, measure);
    const note = child.error
      ? child.error.message
      : stepCount > 0
        ? `batch (${stepCount} step(s), --bail)`
        : "batch (stdin, --bail)";
    return { exitCode: child.status ?? 1, note, bytes: child.bytes };
  }
  const child = await runForwarded("agent-browser", [...prefix, ...args], cwd, measure);
  return { exitCode: child.status ?? 1, note: child.error?.message, bytes: child.bytes,
    screenshot: args[0] === "screenshot" && !args[1]?.startsWith("-") ? args[1] : undefined };
}
