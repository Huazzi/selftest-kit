import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { type LoadedConfig, resolvePathFromRepo } from "./config.js";

export interface StorageCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
}

export interface StorageOrigin {
  origin: string;
  localStorage?: Array<{ name: string; value: string }>;
}

export interface StorageStateFile {
  cookies?: StorageCookie[];
  origins?: StorageOrigin[];
}

export interface ResolvedAuth {
  headers: Record<string, string>;
  summary: {
    mode: "anonymous" | "cookie" | "cookie+token" | "bearer-env" | "token";
    role?: string;
    cookieCount?: number;
    tokenHeader?: string;
    expiredIndicator?: string;
  };
}

export interface AssertionResult {
  kind: "http" | "json";
  expression: string;
  passed: boolean;
  expected: string;
  actual: string;
}

const SENSITIVE_HEADER_NAMES = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "x-auth-token",
  "x-token",
  "x-access-token",
  "x-api-key",
  "api-key",
]);

const DEFAULT_NOISY_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "origin",
  "referer",
  "user-agent",
]);

const DIAGNOSTIC_RESPONSE_HEADERS = new Set([
  "content-type",
  "location",
  "x-trace-id",
  "trace-id",
  "x-request-id",
  "request-id",
  "traceparent",
  "x-b3-traceid",
  "x-correlation-id",
]);

// Precision credential key matcher: redacts genuine secrets/auth tokens
// while preserving business fields such as `versionToken`, `csrfToken`? (no, versionToken is preserved!)
const SENSITIVE_KEY_RE =
  /^(?:password|passwd|pwd|token|secret|client_?secret|access_?token|refresh_?token|id_?token|auth_?token|jwt|api_?key|private_?key|cookie|set[_-]?cookie|session_?id|authorization)$/i;

const PHONE_CONTEXT_KEY_RE =
  /^(?:phone|mobile|tel|telephone|username|user_name|account|login_name|loginName|contact)$/i;
const CN_MOBILE_EXACT_RE = /^1[3-9]\d{9}$/;

function maskCnMobile(raw: string): string {
  return `${raw.slice(0, 3)}****${raw.slice(7)}`;
}

const JWT_VALUE_RE =
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const BEARER_VALUE_RE = /^Bearer\s+[A-Za-z0-9._~+/=-]{16,}$/i;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Parses JSON while preserving 64-bit integers outside JS Number.MAX_SAFE_INTEGER
 * (e.g. Java Long / Snowflake primary keys) as exact strings instead of losing precision.
 * Lexically skips JSON strings so string contents are never altered.
 */
export function parseJsonLosslessBigInt(rawText: string): unknown {
  let out = "";
  let i = 0;
  const n = rawText.length;

  while (i < n) {
    const ch = rawText[i]!;
    if (ch === '"') {
      const start = i;
      i += 1;
      while (i < n) {
        const c = rawText[i]!;
        if (c === "\\") {
          i += 2;
        } else if (c === '"') {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      out += rawText.slice(start, i);
      continue;
    }

    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      const start = i;
      if (ch === "-") i += 1;
      while (i < n && rawText[i]! >= "0" && rawText[i]! <= "9") i += 1;
      let isFloat = false;
      if (i < n && rawText[i] === ".") {
        isFloat = true;
        i += 1;
        while (i < n && rawText[i]! >= "0" && rawText[i]! <= "9") i += 1;
      }
      if (i < n && (rawText[i] === "e" || rawText[i] === "E")) {
        isFloat = true;
        i += 1;
        if (i < n && (rawText[i] === "+" || rawText[i] === "-")) i += 1;
        while (i < n && rawText[i]! >= "0" && rawText[i]! <= "9") i += 1;
      }
      const token = rawText.slice(start, i);
      const digitLen = token.startsWith("-") ? token.length - 1 : token.length;
      if (!isFloat && digitLen >= 16) {
        try {
          const bi = BigInt(token);
          if (bi > MAX_SAFE_BIGINT || bi < MIN_SAFE_BIGINT) {
            out += `"${token}"`;
            continue;
          }
        } catch {
          // fall through to JSON.parse for normal error handling
        }
      }
      out += token;
      continue;
    }

    out += ch;
    i += 1;
  }

  return JSON.parse(out);
}

/**
 * Detects obvious business-level rejection signals inside an HTTP 2xx JSON body
 * when the caller omitted explicit --expect-json assertions.
 */
export function detectBizFailureSignal(jsonBody: unknown): string | null {
  if (!jsonBody || typeof jsonBody !== "object" || Array.isArray(jsonBody)) {
    return null;
  }
  const obj = jsonBody as Record<string, unknown>;
  const signals: string[] = [];
  if (obj.success === false) signals.push("success=false");
  if (obj.ok === false) signals.push("ok=false");
  if (obj.code !== undefined && obj.code !== null) {
    const codeStr = String(obj.code).trim();
    if (
      codeStr !== "" &&
      !/^(?:0|200|201|204|ok|success)$/i.test(codeStr)
    ) {
      signals.push(`code=${codeStr}`);
    }
  }
  return signals.length > 0 ? signals.join(", ") : null;
}

export function buildTargetUrl(params: {
  apiBaseUrl?: string;
  pathOrUrl: string;
  query?: string;
}): URL {
  const raw = params.pathOrUrl.trim();
  let url: URL;

  if (/^https?:\/\//i.test(raw)) {
    url = new URL(raw);
  } else {
    if (!params.apiBaseUrl) {
      throw new CliError(
        "env.api_base_url is not configured in selftest/config.yaml; configure it or pass a full URL.",
        2,
      );
    }
    const base = params.apiBaseUrl.replace(/\/+$/, "");
    const rel = raw.startsWith("/") ? raw : `/${raw}`;
    url = new URL(`${base}${rel}`);
  }

  if (params.query) {
    const extra = new URLSearchParams(params.query.replace(/^\?/, ""));
    for (const [k, v] of extra.entries()) {
      url.searchParams.append(k, v);
    }
  }

  return url;
}

export function cookieMatchesUrl(
  cookie: StorageCookie,
  targetUrl: URL,
  nowMs = Date.now(),
): boolean {
  if (!cookie.name) return false;

  // Expiration check: -1 or 0 means session cookie (valid)
  if (
    typeof cookie.expires === "number" &&
    cookie.expires > 0 &&
    cookie.expires * 1000 <= nowMs
  ) {
    return false;
  }

  // Secure check
  if (cookie.secure && targetUrl.protocol !== "https:") {
    return false;
  }

  // Domain check (RFC 6265)
  const host = targetUrl.hostname.toLowerCase();
  const rawDomain = (cookie.domain || "").trim().toLowerCase();
  if (!rawDomain) return false;

  if (rawDomain.startsWith(".")) {
    const suffix = rawDomain.slice(1);
    if (host !== suffix && !host.endsWith(`.${suffix}`)) {
      return false;
    }
  } else if (host !== rawDomain) {
    return false;
  }

  // Path check
  const cookiePath = cookie.path || "/";
  const reqPath = targetUrl.pathname || "/";
  if (cookiePath !== "/") {
    const normalizedCookiePath = cookiePath.endsWith("/")
      ? cookiePath.slice(0, -1)
      : cookiePath;
    if (
      reqPath !== normalizedCookiePath &&
      !reqPath.startsWith(`${normalizedCookiePath}/`)
    ) {
      return false;
    }
  }

  return true;
}

export function resolveRoleAuth(params: {
  loaded: LoadedConfig;
  targetUrl: URL;
  role?: string;
  bearerEnv?: string;
  nowMs?: number;
}): ResolvedAuth {
  const headers: Record<string, string> = {};

  if (params.bearerEnv) {
    const tokenVal = process.env[params.bearerEnv]?.trim();
    if (!tokenVal) {
      throw new CliError(
        `Environment variable "${params.bearerEnv}" is not set or empty.`,
        1,
      );
    }
    headers.Authorization = tokenVal.startsWith("Bearer ")
      ? tokenVal
      : `Bearer ${tokenVal}`;
    return {
      headers,
      summary: {
        mode: "bearer-env",
        ...(params.role ? { role: params.role } : {}),
        tokenHeader: "Authorization",
      },
    };
  }

  if (!params.role) {
    return { headers, summary: { mode: "anonymous" } };
  }

  const roleCfg = params.loaded.config.browser.roles[params.role];
  const statePath = roleCfg?.state_file
    ? resolvePathFromRepo(params.loaded.repoRoot, roleCfg.state_file)
    : join(params.loaded.workspaceRoot, "auth", `${params.role}.json`);

  if (!existsSync(statePath)) {
    throw new CliError(
      `Auth state file not found for role "${params.role}" at ${statePath}. Save login state first or omit --role for an anonymous request.`,
      1,
    );
  }

  let state: StorageStateFile;
  try {
    state = JSON.parse(readFileSync(statePath, "utf8")) as StorageStateFile;
  } catch (err) {
    throw new CliError(
      `Failed to parse auth state JSON at ${statePath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      2,
    );
  }

  const matchedCookies = (state.cookies ?? []).filter((c) =>
    cookieMatchesUrl(c, params.targetUrl, params.nowMs),
  );

  // Deduplicate by cookie name (more specific path wins if ordered later)
  const cookieMap = new Map<string, string>();
  for (const c of matchedCookies) {
    cookieMap.set(c.name, c.value);
  }

  if (cookieMap.size > 0) {
    headers.Cookie = Array.from(cookieMap.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  let tokenHeader: string | undefined;
  if (roleCfg?.token_storage_key) {
    const candidateOrigins = new Set<string>([params.targetUrl.origin]);
    if (params.loaded.config.env.frontend_base_url) {
      try {
        candidateOrigins.add(
          new URL(params.loaded.config.env.frontend_base_url).origin,
        );
      } catch {
        // ignore invalid optional URL
      }
    }

    for (const originEntry of state.origins ?? []) {
      if (
        candidateOrigins.size > 0 &&
        !candidateOrigins.has(originEntry.origin)
      ) {
        continue;
      }
      const found = (originEntry.localStorage ?? []).find(
        (item) => item.name === roleCfg.token_storage_key,
      );
      if (found?.value) {
        const hdrName = roleCfg.token_header ?? "Authorization";
        const prefix =
          roleCfg.token_prefix !== undefined
            ? roleCfg.token_prefix
            : hdrName.toLowerCase() === "authorization"
              ? "Bearer "
              : "";
        headers[hdrName] = `${prefix}${found.value}`;
        tokenHeader = hdrName;
        break;
      }
    }
  }

  const mode =
    cookieMap.size > 0 && tokenHeader
      ? "cookie+token"
      : cookieMap.size > 0
        ? "cookie"
        : tokenHeader
          ? "token"
          : "anonymous";

  return {
    headers,
    summary: {
      mode,
      role: params.role,
      ...(cookieMap.size > 0 ? { cookieCount: cookieMap.size } : {}),
      ...(tokenHeader ? { tokenHeader } : {}),
      ...(roleCfg?.expired_indicator
        ? { expiredIndicator: roleCfg.expired_indicator }
        : {}),
    },
  };
}

// --- Private local variable store (<workspaceRoot>/.vars/<runId>-<round>.json) ---

export function varsFilePath(
  workspaceRoot: string,
  runId: string,
  round: string,
): string {
  return join(workspaceRoot, ".vars", `${runId}-${round}.json`);
}

export function loadRoundVars(
  workspaceRoot: string,
  runId: string,
  round: string,
): Record<string, string> {
  const file = varsFilePath(workspaceRoot, runId, round);
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
  } catch {
    return {};
  }
}

export function saveRoundVars(
  workspaceRoot: string,
  runId: string,
  round: string,
  updates: Record<string, string>,
): string {
  const file = varsFilePath(workspaceRoot, runId, round);
  ensureDir(join(workspaceRoot, ".vars"));
  const current = loadRoundVars(workspaceRoot, runId, round);
  const merged = { ...current, ...updates };
  atomicWriteFile(file, `${JSON.stringify(merged, null, 2)}\n`, 0o600);
  return file;
}

export function interpolateVars(
  input: string,
  vars: Record<string, string>,
): string {
  return input.replace(/\{\{var:([A-Za-z0-9_.-]+)\}\}/g, (_m, name: string) => {
    if (!(name in vars)) {
      throw new CliError(
        `Undefined variable "{{var:${name}}}". Capture it in a prior request with --capture ${name}=<jsonPath>.`,
        2,
      );
    }
    return vars[name]!;
  });
}

// --- JSON path & assertions ---

export function getJsonPath(root: unknown, dotPath: string): unknown {
  if (root === null || root === undefined) return undefined;
  const parts = dotPath
    .split(".")
    .map((p) => p.trim())
    .filter(Boolean);

  let current: unknown = root;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const idx = Number.parseInt(part, 10);
      if (Number.isNaN(idx)) return undefined;
      current = current[idx];
    } else if (typeof current === "object") {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

function parseExpectedLiteral(raw: string): unknown {
  if (raw === "null") return null;
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+(?:\.\d+)?$/.test(raw)) return Number(raw);
  return raw;
}

function formatAssertionValue(path: string, value: unknown): string {
  // A projection beneath a secret object must stay masked just like the entire object.
  const keys = path.split(".").map(key => key.trim()).filter(Boolean);
  const key = keys.find(k => SENSITIVE_KEY_RE.test(k)) ?? keys.at(-1);
  const v = redactSensitiveData(value, key);
  if (v === undefined) return "undefined";
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

export function evaluateAssertions(params: {
  httpStatus: number;
  jsonBody: unknown;
  expectHttp?: number;
  expectJson?: string[];
}): AssertionResult[] {
  const results: AssertionResult[] = [];

  if (params.expectHttp !== undefined) {
    results.push({
      kind: "http",
      expression: `http_status=${params.expectHttp}`,
      passed: params.httpStatus === params.expectHttp,
      expected: String(params.expectHttp),
      actual: String(params.httpStatus),
    });
  }

  for (const rawExpr of params.expectJson ?? []) {
    const expr = rawExpr.trim();
    if (!expr) continue;

    // Special suffix assertions:
    //   path#exists | path#absent | path#empty | path#len(=|!=|>=|<=|>|<)N
    const unaryMatch = expr.match(/^(.+?)#(exists|absent|empty)$/i);
    if (unaryMatch?.[1] && unaryMatch[2]) {
      const pathStr = unaryMatch[1].trim();
      const pred = unaryMatch[2].toLowerCase();
      const actualVal = getJsonPath(params.jsonBody, pathStr);
      const isEmpty =
        actualVal === undefined ||
        actualVal === null ||
        actualVal === "" ||
        (Array.isArray(actualVal) && actualVal.length === 0) ||
        (typeof actualVal === "object" &&
          !Array.isArray(actualVal) &&
          Object.keys(actualVal as Record<string, unknown>).length === 0);
      const passed =
        pred === "exists"
          ? actualVal !== undefined && actualVal !== null
          : pred === "absent"
            ? actualVal === undefined || actualVal === null
            : isEmpty;
      results.push({
        kind: "json",
        expression: expr,
        passed,
        expected: `#${pred}`,
        actual: formatAssertionValue(pathStr, actualVal),
      });
      continue;
    }

    const lenMatch = expr.match(/^(.+?)#len\s*(>=|<=|!=|=|>|<)\s*(\d+)$/i);
    if (lenMatch?.[1] && lenMatch[2] && lenMatch[3]) {
      const pathStr = lenMatch[1].trim();
      const cmp = lenMatch[2];
      const expectedLen = Number.parseInt(lenMatch[3], 10);
      const actualVal = getJsonPath(params.jsonBody, pathStr);
      const actualLen =
        Array.isArray(actualVal) || typeof actualVal === "string"
          ? actualVal.length
          : actualVal && typeof actualVal === "object"
            ? Object.keys(actualVal as Record<string, unknown>).length
            : -1;
      const passed =
        actualLen >= 0 &&
        (cmp === "="
          ? actualLen === expectedLen
          : cmp === "!="
            ? actualLen !== expectedLen
            : cmp === ">="
              ? actualLen >= expectedLen
              : cmp === "<="
                ? actualLen <= expectedLen
                : cmp === ">"
                  ? actualLen > expectedLen
                  : actualLen < expectedLen);
      results.push({
        kind: "json",
        expression: expr,
        passed,
        expected: `len ${cmp} ${expectedLen}`,
        actual: formatAssertionValue(pathStr, actualLen >= 0 ? actualLen : actualVal),
      });
      continue;
    }

    let op: "!=" | "~" | "=";
    let sepIdx = expr.indexOf("!=");
    if (sepIdx > 0) {
      op = "!=";
    } else {
      const eqIdx = expr.indexOf("=");
      const tildeIdx = expr.indexOf("~");
      if (eqIdx > 0 && (tildeIdx < 0 || eqIdx < tildeIdx)) {
        op = "=";
        sepIdx = eqIdx;
      } else if (tildeIdx > 0) {
        op = "~";
        sepIdx = tildeIdx;
      } else {
        throw new CliError(
          `Invalid --expect-json expression "${expr}". Use path=value, path!=value, or path~substring.`,
          2,
        );
      }
    }

    const pathStr = expr.slice(0, sepIdx).trim();
    const expectedRaw = expr.slice(sepIdx + op.length).trim();
    const actualVal = getJsonPath(params.jsonBody, pathStr);

    let passed = false;
    if (op === "~") {
      passed =
        actualVal !== undefined &&
        actualVal !== null &&
        String(actualVal).includes(expectedRaw);
    } else {
      const expectedParsed = parseExpectedLiteral(expectedRaw);
      const isEqual =
        actualVal === expectedParsed ||
        (actualVal !== undefined &&
          actualVal !== null &&
          String(actualVal) === expectedRaw);
      passed = op === "=" ? isEqual : !isEqual;
    }

    const expected = formatAssertionValue(pathStr, expectedRaw);
    results.push({
      kind: "json",
      expression: expected === expectedRaw ? expr : `${pathStr}${op}${expected}`,
      passed,
      expected: `${op === "=" ? "" : op}${expected}`,
      actual: formatAssertionValue(pathStr, actualVal),
    });
  }

  return results;
}

// --- Precision redaction & lean evidence compaction ---

export function redactSensitiveData(value: unknown, key = ""): unknown {
  if (key && SENSITIVE_KEY_RE.test(key)) {
    return value === null || value === undefined ? value : "[REDACTED]";
  }
  if (typeof value === "string") {
    if (JWT_VALUE_RE.test(value) || BEARER_VALUE_RE.test(value)) {
      return "[REDACTED]";
    }
    if (key && PHONE_CONTEXT_KEY_RE.test(key) && CN_MOBILE_EXACT_RE.test(value.trim())) {
      return maskCnMobile(value.trim());
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveData(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactSensitiveData(v, k);
    }
    return out;
  }
  return value;
}

function itemMatchesFilter(item: unknown, filterText: string): boolean {
  if (item === null || item === undefined) return false;
  if (typeof item === "string") return item.includes(filterText);
  try {
    return JSON.stringify(item).includes(filterText);
  } catch {
    return false;
  }
}

export function compactJsonBody(
  value: unknown,
  options: { maxArrayItems: number; filterText?: string },
): unknown {
  if (Array.isArray(value)) {
    const totalCount = value.length;
    let working = value;
    let filtered = false;

    if (
      options.filterText &&
      totalCount > 0 &&
      typeof value[0] === "object" &&
      value[0] !== null
    ) {
      const matched = value.filter((item) =>
        itemMatchesFilter(item, options.filterText!),
      );
      working = matched;
      filtered = true;
    }

    const truncated = working.length > options.maxArrayItems;
    const sliced = truncated
      ? working.slice(0, options.maxArrayItems)
      : working;
    const compactedItems = sliced.map((item) => compactJsonBody(item, options));

    if (filtered || truncated) {
      return {
        _totalCount: totalCount,
        ...(filtered ? { _matchedCount: working.length } : {}),
        _shownCount: compactedItems.length,
        ...(truncated ? { _truncated: true } : {}),
        items: compactedItems,
      };
    }
    return compactedItems;
  }

  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = compactJsonBody(v, options);
    }
    return out;
  }

  return value;
}

export function pickJsonFields(
  jsonBody: unknown,
  pickPaths: string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const p of pickPaths) {
    picked[p] = getJsonPath(jsonBody, p);
  }
  return picked;
}

export function filterRequestHeadersForEvidence(
  headers: Record<string, string>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (SENSITIVE_HEADER_NAMES.has(lower)) {
      out[k] = "[REDACTED]";
      continue;
    }
    if (DEFAULT_NOISY_REQUEST_HEADERS.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function extractDiagnosticResponseHeaders(
  headers: Headers,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (DIAGNOSTIC_RESPONSE_HEADERS.has(lower)) {
      out[lower] = value;
    }
  });
  return Object.keys(out).length > 0 ? out : undefined;
}
