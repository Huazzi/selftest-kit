import { briefBody, checkBrief, type BriefOptions } from "../core/receipt.js";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type AssertionResult,
  buildTargetUrl,
  compactJsonBody,
  detectBizFailureSignal,
  evaluateAssertions,
  extractDiagnosticResponseHeaders,
  filterRequestHeadersForEvidence,
  getJsonPath,
  interpolateVars,
  loadRoundVars,
  parseJsonLosslessBigInt,
  pickJsonFields,
  redactSensitiveData,
  resolveRoleAuth,
  saveRoundVars,
} from "../core/api-client.js";
import { loadConfig } from "../core/config.js";
import { assertReviewedScope } from "../core/charter-review.js";
import { addRecord, beginWrite, reconcileMessage, findRunDir, loadRunFile } from "../core/run-store.js";
import { stepContext, categoryOf, type StepContext } from "../core/timing.js";
import { type StepLogEntry, StepPhaseSchema } from "../core/schemas.js";
import {
  appendStepLog,
  buildPaceHint,
  computeRoundPace,
  detectImplicitRetry,
  type PaceHint,
  readStepLog,
} from "../core/step-log.js";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";
import { CliError, formatResult, formatCliError } from "../utils/output.js";

export interface ApiRequestParams extends StepContext, BriefOptions {
  json?: boolean;
  batchCase?: string;
  onBatchEvent?: (state: "intent" | "sent" | "observed" | "registered", entry?: number, body?: unknown) => void;
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId?: string;
  round?: string;
  phase?: string;
  label?: string;
  role?: string;
  bearerEnv?: string;
  method?: string;
  pathOrUrl: string;
  query?: string;
  headers?: string[];
  body?: string;
  /** Structured batch creation requires successful registration and all declared captures. */
  fixtureBody?: Record<string, unknown>;
  bodyFile?: string;
  form?: boolean;
  timeoutMs?: number;
  expectHttp?: number;
  expectJson?: string[];
  expectDenied?: boolean;
  noDefaultAssertions?: boolean;
  recordTable?: string;
  recordIdPath?: string;
  recordParent?: string;
  recordMarker?: string;
  capture?: string[];
  pick?: string[];
  where?: string[];
  filterRunId?: boolean;
  filterText?: string;
  maxItems?: number;
  savePath?: string;
  fetchImpl?: typeof fetch;
}

export interface ApiEvidenceFile {
  meta: {
    label?: string;
    case?: string;
    purpose?: "acceptance" | "explore";
    runId?: string;
    round?: string;
    timestamp: string;
    durationMs: number;
    auth: {
      mode: string;
      role?: string;
      cookieCount?: number;
      tokenHeader?: string;
    };
  };
  request: {
    method: string;
    url: string;
    headers?: Record<string, string>;
    body?: unknown;
  };
  response: {
    status: number;
    bodyStatus: "available" | "unavailable" | "non-json";
    sessionExpired?: boolean;
    headers?: Record<string, string>;
    body: unknown;
  };
  assertions?: AssertionResult[];
  ledger?: {
    registered: boolean;
    table: string;
    id?: string;
    warning?: string;
  };
  capturedKeys?: string[];
}

export interface ApiRequestCommandResult {
  ok: boolean;
  purpose?: "acceptance" | "explore";
  httpStatus: number;
  durationMs: number;
  sessionExpired: boolean;
  evidencePath: string | null;
  assertions: AssertionResult[];
  ledger?: {
    registered: boolean;
    table: string;
    id?: string;
    warning?: string;
  };
  capturedKeys: string[];
  brief?: boolean;
  requestSummary?: Record<string, unknown>;
  responseBody: unknown;
  warnings?: string[];
  pace?: PaceHint;
}

// A successful #exists check can otherwise echo the entire array despite --rows.
// The complete redacted assertion stays in the evidence file.
function briefAssertion(assertion: AssertionResult): AssertionResult {
  if (!assertion.passed || assertion.kind !== "json" || !assertion.actual) return assertion;
  const bytes = Buffer.byteLength(assertion.actual);
  return bytes <= 256 ? assertion : { ...assertion, actual: `[omitted ${bytes} bytes, see evidence]` };
}

export function formatApiResult(r: ApiRequestCommandResult) {
  return [
    `API ${r.ok ? "PASS" : "FAIL"}: HTTP ${r.httpStatus} (${r.durationMs}ms)${
      r.purpose === "explore" ? " [explore]" : ""
    }${
      r.sessionExpired ? " [SESSION EXPIRED]" : ""
    }`,
    ...r.assertions.map(
      (a) =>
        `  [${a.passed ? "OK" : "FAIL"}] ${a.expression} (expected=${a.expected}, actual=${a.actual})`,
    ),
    ...(r.ledger
      ? [
          r.ledger.registered
            ? `  [LEDGER] Registered ${r.ledger.table}:${r.ledger.id}`
            : `  [WARN] Ledger: ${r.ledger.warning}`,
        ]
      : []),
    ...(r.requestSummary ? [JSON.stringify(r.requestSummary)] : []),
    ...(r.brief ? [JSON.stringify(r.responseBody)] : []),
    ...(r.capturedKeys.length > 0
      ? [`  [VARS] Captured: ${r.capturedKeys.join(", ")}`]
      : []),
    ...(r.evidencePath ? [`  [EVIDENCE] ${r.evidencePath}`] : []),
    ...(r.warnings?.map((w) => `  [WARN] ${w}`) ?? []),
    ...(r.pace
      ? [
          `  [PACE] ${r.pace.elapsedMin}/${r.pace.targetMin}min -> ${r.pace.action} (remaining ${r.pace.remainingMin}min${
            r.pace.externalWaitMin > 0
              ? `, excluded external wait ${r.pace.externalWaitMin}min`
              : ""
          })`,
          ...(r.pace.dbRecovery ? [`  [DB] ${r.pace.dbRecovery.message}`] : []),
          ...(r.pace.coreWarning ? [`  [WARN] ${r.pace.coreWarning}`] : []),
        ]
      : []),
  ].join("\n");
}

function parseHeaderPairs(rawHeaders: string[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of rawHeaders) {
    const idx = h.indexOf(":");
    if (idx <= 0) {
      throw new CliError(
        `Invalid --header "${h}". Expected format "Header-Name: value".`,
        2,
      );
    }
    const name = h.slice(0, idx).trim();
    const val = h.slice(idx + 1).trim();
    out[name] = val;
  }
  return out;
}

export function parseCaptureSpecs(
  specs: string[] = [],
): Array<{ name: string; path: string }> {
  return specs.map((s) => {
    const idx = s.indexOf("=");
    if (idx <= 0 || idx === s.length - 1) {
      throw new CliError(
        `Invalid --capture "${s}". Expected format "varName=json.path".`,
        2,
      );
    }
    const name = s.slice(0, idx).trim();
    const path = s.slice(idx + 1).trim();
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) {
      throw new CliError(`Invalid capture variable name "${name}".`, 2);
    }
    return { name, path };
  });
}

export async function apiRequestCommand(
  params: ApiRequestParams,
): Promise<ApiRequestCommandResult> {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });

  const runsDir = join(loaded.workspaceRoot, "runs");
  const hasRunContext = Boolean(params.runId && params.round);
  let runDir: string | null = null;
  let vars: Record<string, string> = {};

  if (hasRunContext) {
    runDir = findRunDir(runsDir, params.runId!);
    const runFile = loadRunFile(runDir);
    if (!runFile.rounds.some((r) => r.round === params.round)) {
      throw new CliError(
        `Round "${params.round}" not found in run ${params.runId}.`,
        2,
      );
    }
    vars = loadRoundVars(loaded.workspaceRoot, params.runId!, params.round!);
  }

  const interp = (s?: string): string | undefined =>
    s !== undefined && !params.onBatchEvent ? interpolateVars(s, vars) : s;

  const method = (params.method ?? "GET").trim().toUpperCase();
  const writeCase = params.testCase || params.batchCase || params.label || "API";
  if (runDir && params.round && (params.recordTable || !["GET", "HEAD", "OPTIONS"].includes(method))) {
    assertReviewedScope(runDir, params.round, loaded.config, {
      roles: params.role ? [params.role] : [], writeCases: params.recordTable ? [writeCase] : [],
    });
  }
  checkBrief(params, !!params.savePath || !!(runDir && params.label));
  if (params.brief && (params.where?.length || params.filterText || params.filterRunId)) {
    throw new CliError("Use --brief with projections, without evidence filters.", 2);
  }
  if (params.brief && !params.savePath && runDir && params.round && params.label &&
      existsSync(join(runDir, "evidence", params.round, params.label.replace(/[^A-Za-z0-9_.-]+/g, "_") + ".json"))) {
    throw new CliError("Duplicate API evidence label. Use a new label for each request.", 2);
  }
  const where = params.where ?? [];
  if (where.length && (params.pick?.length !== 1 || params.capture?.length || params.filterRunId || params.filterText ||
      where.some(expr => !/^[\w.-]+(?:!=|=|~).+$/.test(expr)) || (params.maxItems ?? 20) < 1)) {
    throw new CliError("--where field=value, field!=value or field~text requires one --pick array, positive --max-items and no capture or other filter", 2);
  }
  const pathOrUrl = interp(params.pathOrUrl)!;
  const query = interp(params.query);
  const targetUrl = buildTargetUrl({
    apiBaseUrl: loaded.config.env.api_base_url,
    pathOrUrl,
    query,
  });

  const auth = resolveRoleAuth({
    loaded,
    targetUrl,
    role: params.role,
    bearerEnv: params.bearerEnv,
  });

  // Load and interpolate request body
  let rawBodyText: string | undefined;
  if (params.fixtureBody) {
    rawBodyText = JSON.stringify(params.fixtureBody, (_, v) => typeof v === "string" ? interp(v) : v);
  } else if (params.bodyFile) {
    const bodyFilePath = resolve(params.cwd, params.bodyFile);
    if (!existsSync(bodyFilePath)) {
      throw new CliError(`Body file not found: ${bodyFilePath}`, 2);
    }
    rawBodyText = interp(readFileSync(bodyFilePath, "utf8"));
  } else if (params.body !== undefined) {
    rawBodyText = interp(params.body);
  }

  let parsedReqBody: unknown = rawBodyText;
  let bodyPayload: string | undefined = rawBodyText;
  const requestHeaders: Record<string, string> = {
    Accept: "application/json",
  };

  // Auto-fill Origin / Referer from frontend_base_url or target origin to satisfy gateway/CSRF checks
  const originSource =
    loaded.config.env.frontend_base_url || targetUrl.origin;
  try {
    const originUrl = new URL(originSource);
    requestHeaders.Origin = originUrl.origin;
    requestHeaders.Referer = `${originUrl.origin}/`;
  } catch {
    // ignore
  }

  if (rawBodyText !== undefined && method !== "GET" && method !== "HEAD") {
    if (params.form) {
      requestHeaders["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      try {
        parsedReqBody = JSON.parse(rawBodyText);
        requestHeaders["Content-Type"] = "application/json";
      } catch {
        requestHeaders["Content-Type"] = "text/plain; charset=utf-8";
      }
    }
  }

  // Merge in-memory auth headers + explicit custom headers (custom headers can override defaults)
  Object.assign(requestHeaders, auth.headers);
  const customHeaders = parseHeaderPairs(
    (params.headers ?? []).map((h) => interp(h)!),
  );
  Object.assign(requestHeaders, customHeaders);

  const detailed = loaded.config.execution?.metrics?.detailed_timing;
  const context = detailed && runDir ? stepContext(
    { ...params, testCase: params.testCase ?? params.batchCase },
    params.fixtureBody ? "data" : categoryOf({ kind: "api", phase: StepPhaseSchema.parse(params.phase ?? "exec"), action: method }),
  ) : undefined;
  if (params.recordTable !== undefined || params.recordIdPath !== undefined) {
    if (!runDir || !params.recordTable || !params.recordIdPath?.trim()) {
      throw new CliError("Tracking requires --run, --round, --record-table and --record-id-path.", 2);
    }
  }
  const captureSpecs = parseCaptureSpecs(params.capture);
  const writeEntry = params.recordTable
    ? beginWrite(runDir!, params.round!, params.recordTable, writeCase, `api:${method} ${targetUrl.pathname}`)
    : undefined;
  params.onBatchEvent?.("intent", writeEntry);
  const timeoutMs = params.timeoutMs ?? 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const fetchFn = params.fetchImpl ?? fetch;

  const startedAt = new Date().toISOString();
  const startMs = Date.now();
  let res: Response;
  let rawResponseText: string;
  try {
    params.onBatchEvent?.("sent", writeEntry);
    res = await fetchFn(targetUrl.toString(), {
      method,
      headers: requestHeaders,
      ...(bodyPayload !== undefined && method !== "GET" && method !== "HEAD"
        ? { body: bodyPayload }
        : {}),
      redirect: "manual",
      signal: controller.signal,
    });
    rawResponseText = await res.text();
  } catch (err) {
    const durationMs = Math.max(0, Date.now() - startMs);
    const failure = new CliError(
      writeEntry ? reconcileMessage(writeEntry) : `API request failed (${method} ${targetUrl.toString()}): ${
        err instanceof Error ? err.message : String(err)
      }`,
      1,
    );
    if (runDir && params.round) {
      appendStepLog(runDir, {
        ...context,
        ...(detailed ? { outputBytes: Buffer.byteLength(formatCliError(failure, !!params.json)) } : {}),
        ts: startedAt,
        round: params.round,
        phase: StepPhaseSchema.parse(params.phase ?? "exec"),
        kind: "api",
        action: `${method} ${targetUrl.pathname}`,
        ok: false,
        durationMs,
        retry: false,
        note: writeEntry ? reconcileMessage(writeEntry) : `network error: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
    throw failure;
  } finally {
    clearTimeout(timer);
  }

  const durationMs = Math.max(0, Date.now() - startMs);
  let rawJsonBody: unknown = undefined;
  let isJson = false;
  if (rawResponseText.trim().length > 0) {
    try {
      rawJsonBody = parseJsonLosslessBigInt(rawResponseText);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  params.onBatchEvent?.("observed", writeEntry, rawJsonBody);

  // Session expiration detection (401 or 3xx redirect to login / expired_indicator)
  const locationHeader = res.headers.get("location") ?? "";
  const expiredIndicator = auth.summary.expiredIndicator;
  const isRedirectToLogin =
    res.status >= 300 &&
    res.status < 400 &&
    (Boolean(expiredIndicator && locationHeader.includes(expiredIndicator)) ||
      /login|signin|sso|auth/i.test(locationHeader));
  const sessionExpired =
    Boolean(params.role) && (res.status === 401 || isRedirectToLogin);

  // Combine --expect-denied template (when set) + explicit --expect-json, else fall back to backend.api_success_assertions
  const deniedDefaults = params.expectDenied
    ? loaded.config.backend.api_denied_assertions
    : [];
  const explicitJson = params.expectJson ?? [];
  const effectiveExpectJson =
    params.expectDenied || explicitJson.length > 0
      ? [...deniedDefaults, ...explicitJson]
      : !params.noDefaultAssertions &&
          loaded.config.backend.api_success_assertions.length > 0
        ? loaded.config.backend.api_success_assertions
        : [];

  // Evaluate assertions against raw parsed JSON BEFORE redaction/compaction
  const assertions = evaluateAssertions({
    httpStatus: res.status,
    jsonBody: rawJsonBody,
    expectHttp: params.expectHttp,
    expectJson: effectiveExpectJson,
  });
  const warnings: string[] = [];
  if (
    isJson &&
    res.status >= 200 &&
    res.status < 300 &&
    effectiveExpectJson.length === 0
  ) {
    const bizSignal = detectBizFailureSignal(rawJsonBody);
    if (bizSignal) {
      warnings.push(
        `HTTP ${res.status} 但响应体含疑似业务失败信号（${bizSignal}）。请补充 --expect-json（或在 config.yaml 配置 backend.api_success_assertions）明确预期业务成功或拒绝。`,
      );
    }
  }
  if (where.length && !Array.isArray(getJsonPath(rawJsonBody, params.pick![0]!))) {
    assertions.push({ kind: "json", expression: params.pick![0] + " is an array", passed: false, expected: "array", actual: "missing or non-array" });
  }
  const assertionsPassed = assertions.every((a) => a.passed);

  // Optional automatic write-operation ledger registration
  let ledger: ApiRequestCommandResult["ledger"];
  if (params.recordTable && params.recordIdPath) {
    if (!params.runId || !params.round) {
      throw new CliError(
        "--record-table requires --run <runId> and --round <round>.",
        2,
      );
    }
    const extractedId = isJson
      ? getJsonPath(rawJsonBody, params.recordIdPath)
      : undefined;
    if (
      !sessionExpired && res.status >= 200 && res.status < 300 && assertionsPassed && !detectBizFailureSignal(rawJsonBody) &&
      (typeof extractedId === "string" || typeof extractedId === "number") &&
      String(extractedId).trim() !== ""
    ) {
      const recordId = String(extractedId);
      addRecord(runsDir, params.runId, {
        round: params.round,
        table: params.recordTable,
        id: recordId,
        case: writeCase,
        createdBy: `api:${method} ${targetUrl.pathname}`,
        parent: interp(params.recordParent) ?? null,
        marker: interp(params.recordMarker) ?? null,
      }, writeEntry);
      params.onBatchEvent?.("registered", writeEntry);
      ledger = {
        registered: true,
        table: params.recordTable,
        id: recordId,
      };
    } else {
      ledger = {
        registered: false,
        table: params.recordTable,
        warning: reconcileMessage(writeEntry!),
      };
    }
  }

  // Variable capture (against raw JSON BEFORE redaction/compaction; stored in private <workspaceRoot>/.vars/)
  const capturedUpdates: Record<string, string> = {};
  const capturedKeys: string[] = [];
  if (captureSpecs.length > 0 && isJson && !sessionExpired && assertionsPassed && ledger?.registered !== false) {
    for (const spec of captureSpecs) {
      const val = getJsonPath(rawJsonBody, spec.path);
      if (val !== undefined && val !== null) {
        capturedUpdates[spec.name] =
          typeof val === "string" ? val : JSON.stringify(val);
        capturedKeys.push(spec.name);
      }
    }
    if (Object.keys(capturedUpdates).length > 0 && params.runId && params.round) {
      saveRoundVars(
        loaded.workspaceRoot,
        params.runId,
        params.round,
        capturedUpdates,
      );
    }
  }

  // Precision redaction + lean compaction for evidence & agent output
  const isFailureResponse = !assertionsPassed || res.status >= 400 || sessionExpired;
  const maxArrayItems = params.maxItems ?? 20;
  const effectiveFilter =
    params.filterText ?? (params.filterRunId ? params.runId : undefined);

  let evidenceBody: unknown;
  if (isJson) {
    const redacted = redactSensitiveData(rawJsonBody);
    if (params.brief) evidenceBody = redacted;
    else if (!isFailureResponse && where.length) {
      const path = params.pick![0]!;
      const rawList = getJsonPath(rawJsonBody, path);
      const matched = Array.isArray(rawList) ? rawList.filter(jsonBody =>
        evaluateAssertions({ jsonBody, httpStatus: res.status, expectJson: where }).every(r => r.passed)) : [];
      const redactedMatched = redactSensitiveData(matched.slice(0, maxArrayItems));
      evidenceBody = { [path]: {
        _totalCount: Array.isArray(rawList) ? rawList.length : null, _matchedCount: matched.length,
        _shownCount: Math.min(matched.length, maxArrayItems), items: compactJsonBody(redactedMatched, { maxArrayItems }),
      } };
    } else if (!isFailureResponse && params.pick && params.pick.length > 0) {
      const picked = pickJsonFields(redacted, params.pick);
      evidenceBody = effectiveFilter ? compactJsonBody(picked, { maxArrayItems, filterText: effectiveFilter }) : picked;
    } else if (isFailureResponse) {
      // Preserve full error payload on failure (still cap runaway arrays at 50)
      evidenceBody = compactJsonBody(redacted, { maxArrayItems: 50 });
    } else {
      evidenceBody = compactJsonBody(redacted, {
        maxArrayItems,
        filterText: effectiveFilter,
      });
    }
  } else if (rawResponseText.length > 1500) {
    evidenceBody = {
      _contentType: res.headers.get("content-type") ?? "text/plain",
      _totalLength: rawResponseText.length,
      _truncated: true,
      preview: rawResponseText.slice(0, 1500),
    };
  } else {
    evidenceBody = rawResponseText;
  }

  const redactedReqBody =
    parsedReqBody !== undefined ? redactSensitiveData(parsedReqBody) : undefined;
  const evidenceReqHeaders = filterRequestHeadersForEvidence(requestHeaders);
  const diagnosticResHeaders = extractDiagnosticResponseHeaders(res.headers);

  const purpose: "acceptance" | "explore" | undefined =
    params.testCase?.trim()
      ? "acceptance"
      : runDir && params.round
        ? "explore"
        : undefined;

  const evidenceObj: ApiEvidenceFile = {
    meta: {
      ...(params.label ? { label: params.label } : {}),
      ...(params.testCase ? { case: params.testCase } : {}),
      ...(purpose ? { purpose } : {}),
      ...(params.runId ? { runId: params.runId } : {}),
      ...(params.round ? { round: params.round } : {}),
      timestamp: startedAt,
      durationMs,
      auth: {
        mode: auth.summary.mode,
        ...(auth.summary.role ? { role: auth.summary.role } : {}),
        ...(auth.summary.cookieCount !== undefined
          ? { cookieCount: auth.summary.cookieCount }
          : {}),
        ...(auth.summary.tokenHeader
          ? { tokenHeader: auth.summary.tokenHeader }
          : {}),
      },
    },
    request: {
      method,
      url: params.brief ? targetUrl.origin + targetUrl.pathname : targetUrl.toString(),
      ...(evidenceReqHeaders ? { headers: evidenceReqHeaders } : {}),
      ...(redactedReqBody !== undefined ? { body: redactedReqBody } : {}),
    },
    response: {
      status: res.status,
      bodyStatus: isJson ? "available" : rawResponseText.trim() ? "non-json" : "unavailable",
      ...(sessionExpired ? { sessionExpired: true } : {}),
      ...(diagnosticResHeaders ? { headers: diagnosticResHeaders } : {}),
      body: evidenceBody,
    },
    ...(assertions.length > 0 ? { assertions } : {}),
    ...(ledger ? { ledger } : {}),
    ...(capturedKeys.length > 0 ? { capturedKeys } : {}),
  };

  // Write lean evidence JSON if --save or (--run + --round + --label) provided
  let evidencePath: string | null = null;
  if (params.savePath) {
    evidencePath = resolve(params.cwd, params.savePath);
    atomicWriteFile(evidencePath, `${JSON.stringify(evidenceObj, null, 2)}\n`);
  } else if (runDir && params.round && params.label) {
    const safeLabel = params.label.replace(/[^A-Za-z0-9_.-]+/g, "_");
    const evDir = join(runDir, "evidence", params.round);
    ensureDir(evDir);
    evidencePath = join(evDir, `${safeLabel}.json`);
    atomicWriteFile(evidencePath, `${JSON.stringify(evidenceObj, null, 2)}\n`);
  }

  const ok = !sessionExpired && assertionsPassed && ledger?.registered !== false &&
    (!params.fixtureBody || (ledger?.registered === true && capturedKeys.length === captureSpecs.length));

  // Record in step-log with kind="api" (does not pollute UI step counts!)
  let pace: PaceHint | undefined;
  let entry: StepLogEntry | undefined;
  if (runDir && params.round) {
    const apiAction = `${method} ${targetUrl.pathname}${
      params.role ? ` [${params.role}]` : " [anon]"
    }`;
    let implicitRetry = false;
    try {
      const prior = readStepLog(runDir, params.round);
      implicitRetry = detectImplicitRetry(prior, apiAction, Date.parse(startedAt));
    } catch {
      // ignore read errors on first log
    }
    entry = {
      ...context,
      ts: startedAt,
      round: params.round,
      phase: StepPhaseSchema.parse(params.phase ?? "exec"),
      kind: "api",
      action: apiAction,
      ok,
      exitCode: ok ? 0 : 1,
      durationMs,
      retry: implicitRetry,
      ...(sessionExpired ? { note: "session expired" } : {}),
    };
    try {
      const rf = loadRunFile(runDir);
      const roundObj = rf.rounds.find((r) => r.round === params.round);
      const entries = [...readStepLog(runDir, params.round), entry];
      const computed = computeRoundPace(entries, {
        live: roundObj ? roundObj.status === "open" : true,
      });
      if (computed) pace = buildPaceHint(computed, runDir, params.round);
    } catch {
      // Non-fatal pace hint
    }
  }

  const result: ApiRequestCommandResult = {
    ok,
    ...(purpose ? { purpose } : {}),
    httpStatus: res.status,
    durationMs,
    sessionExpired,
    evidencePath,
    assertions: params.brief ? assertions.map(briefAssertion) : assertions,
    ...(ledger ? { ledger } : {}),
    capturedKeys,
    ...(params.brief ? { brief: true } : {}),
    ...(params.requestPick?.length ? { requestSummary: pickJsonFields(redactedReqBody, params.requestPick) } : {}),
    responseBody: params.brief ? briefBody(evidenceBody, params) : evidenceBody,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(pace ? { pace } : {}),
  };
  if (entry && runDir) {
    if (detailed && !params.onBatchEvent && !params.fixtureBody) {
      entry.outputBytes = Buffer.byteLength(formatResult(result, formatApiResult, !!params.json));
    }
    appendStepLog(runDir, entry);
  }
  return result;
}
