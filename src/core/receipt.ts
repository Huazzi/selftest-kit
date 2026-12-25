import { getJsonPath, parseJsonLosslessBigInt, pickJsonFields, redactSensitiveData } from "./api-client.js";
import { CliError } from "../utils/output.js";

export interface BriefOptions {
  brief?: boolean;
  rows?: string;
  fields?: string[];
  pick?: string[];
  requestPick?: string[];
  maxItems?: number;
}

export function checkBrief(opts: BriefOptions, hasEvidence: boolean) {
  if (!opts.brief && opts.rows === undefined && opts.fields === undefined && !opts.requestPick) return;
  if (!opts.brief || !hasEvidence) throw new CliError("--brief requires an evidence destination (--run, --round, --label or --save).", 2);
  const projectRows = opts.rows !== undefined || opts.fields !== undefined;
  if ((projectRows && (!opts.rows?.trim() || !opts.fields?.length)) || (opts.maxItems ?? 20) < 1) {
    throw new CliError("Use --rows <array.path> with --fields <a,b> and positive --max-items.", 2);
  }
}

// Input is already redacted. Row order is significant for pagination and ties.
export function briefBody(body: unknown, opts: BriefOptions) {
  const data: Record<string, unknown> = opts.pick?.length ? pickJsonFields(body, opts.pick) : {};
  if (opts.rows && opts.fields) {
    const rows = getJsonPath(body, opts.rows);
    if (!Array.isArray(rows)) return { data, missingArray: opts.rows };
    const missing = new Map<string, number[]>();
    const items = rows.slice(0, opts.maxItems ?? 20).map((row, index) =>
      opts.fields!.map(key => {
        const value = getJsonPath(row, key);
        if (value === undefined) {
          if (!missing.has(key)) missing.set(key, []);
          missing.get(key)!.push(index);
        }
        return value ?? null;
      }));
    return { data, path: opts.rows, count: rows.length, shown: items.length, fields: opts.fields, items,
      ...(missing.size ? { missingFields: Object.fromEntries(missing) } : {}) };
  }
  if (opts.pick?.length) return data;
  return Array.isArray(body) ? { count: body.length } :
    body && typeof body === "object" ? { keys: Object.keys(body).slice(0, 20) } : { type: typeof body };
}

function jsonOnly(raw: unknown) {
  if (typeof raw !== "string") return redactSensitiveData(raw);
  try { return redactSensitiveData(parseJsonLosslessBigInt(raw)); }
  catch { return { omitted: "non-JSON", bytes: Buffer.byteLength(raw) }; }
}

export function networkEvidence(raw: unknown) {
  const req = raw as Record<string, unknown>;
  if (typeof req?.url !== "string") throw new CliError("Missing network request URL", 1);
  const path = new URL(req.url).pathname;
  const response = jsonOnly(req.responseBody);
  const bodyStatus = req.responseBody == null || req.responseBody === "" ? "unavailable" :
    typeof req.responseBody === "string" && (response as {omitted?:string} | null)?.omitted === "non-JSON" ? "non-json" : "available";
  return {
    bodyStatus, id: req.requestId ?? req.id, method: req.method, path, status: req.status,
    timestamp: req.timestamp, resourceType: req.resourceType,
    request: jsonOnly(req.postData), response,
  };
}

export function networkReceipt(raw: unknown, opts: BriefOptions) {
  const data = raw as { requests?: unknown[] };
  if (Array.isArray(data.requests)) {
    const evidence = data.requests.map(networkEvidence);
    return { evidence, summary: { count: evidence.length, latest: evidence.slice(-(opts.maxItems ?? 10))
      .map(({ id, method, path, status }) => ({ id, method, path, status })) } };
  }
  const evidence = networkEvidence(data);
  const { id, method, path, status, response } = evidence;
  const request = opts.requestPick?.length ? pickJsonFields(evidence.request, opts.requestPick) : undefined;
  return { evidence, summary: { id, method, path, status, request, bodyStatus: evidence.bodyStatus, body: evidence.bodyStatus === "available" ? briefBody(response, opts) : undefined } };
}
