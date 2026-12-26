import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { parseJsonLosslessBigInt } from "./api-client.js";
import { localEvidenceFile } from "./assertion-evidence.js";
import type { DefectEvidenceKind } from "./defect-store.js";
import { containsSecret, detectLocalAbsolutePaths, isForbiddenExportRelPath } from "./sanitizer.js";

type ExportMaterial = { bytes: Buffer; mime: string } | { error: string };
type Fields = Record<string, unknown>;
const object = (v: unknown): v is Fields => !!v && typeof v === "object" && !Array.isArray(v);

function imageMime(ext: string, data: Buffer) {
  if (ext === ".png" && data.length > 32 && data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" &&
      data.toString("ascii", 12, 16) === "IHDR" && data.subarray(-8).toString("hex") === "49454e44ae426082") return "image/png";
  if (/^\.jpe?g$/.test(ext) && data.subarray(0, 3).toString("hex") === "ffd8ff" &&
      data.subarray(-2).toString("hex") === "ffd9") return "image/jpeg";
  if (ext === ".webp" && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP" &&
      data.readUInt32LE(4) + 8 === data.length) return "image/webp";
  if (ext === ".gif" && /^GIF8[79]a$/.test(data.toString("ascii", 0, 6)) && data.at(-1) === 0x3b) return "image/gif";
}

const internalText = /\b(?:delete\s+from|select\b[^;]*?\bfrom|insert\s+into|update\b[^;]*?\bset|(?:drop|alter|create|truncate)\s+table|cleanup|selftest-kit|step-log|charter-review|case-results|dbhub|strict-v\d+)\b|\.sql\b|内部备注|清理脚本|未核销|审阅人|工具诊断/i;

function restricted(text: string) {
  return containsSecret(text) || internalText.test(text) || detectLocalAbsolutePaths(text).length > 0 ||
    /file:\/\/|\/(?:private\/)?(?:tmp|var|opt)\/|[a-z]:\\[^\\]/i.test(text);
}

function privateValue(value: unknown): boolean {
  if (typeof value === "string") return restricted(value);
  if (Array.isArray(value)) return value.some(privateValue);
  if (!object(value)) return false;
  if (("by" in value && "note" in value) || ("phase" in value && "action" in value) ||
      ("round" in value && ("cases" in value || "defects" in value || "records" in value))) return true;
  return Object.entries(value).some(([key, val]) =>
    /^(?:sql|cleanup|unregistered|verification|reviews|factsRevision|reportRevision|stepLog|requirementHistory|bindingHistory|codeHints|reviewer|diagnostics|ledger)$/i.test(key) ||
    (/^(?:password|passwd|secret|api[_-]?key|authorization|cookie|token|access[_-]?token|refresh[_-]?token)$/i.test(key) &&
      val !== null && !/^(?:\*+|\[?REDACTED\]?|)$/i.test(String(val))) || privateValue(val));
}

// DBHub wraps its rows together with statements and local connection details.
// Keep readback rows only. Never convert a write script into a result snapshot.
function readbackRows(raw: Fields) {
  if (!Array.isArray(raw.content)) return;
  const results: Fields[] = [];
  for (const item of raw.content) {
    if (!object(item) || item.type !== "text" || typeof item.text !== "string") return;
    const response = parseJsonLosslessBigInt(item.text);
    if (!object(response) || response.success !== true || !object(response.data) || !Array.isArray(response.data.statements)) return;
    for (const statement of response.data.statements) {
      if (!object(statement) || !Array.isArray(statement.rows) || typeof statement.sql !== "string" ||
          !/^\s*select\b/i.test(statement.sql) || /;\s*\S|\b(?:delete|insert|update|drop|truncate|alter)\b/i.test(statement.sql)) return;
      results.push({ rows: statement.rows, count: statement.rows.length });
    }
  }
  if (results.length) return { results };
}

function shareableJson(raw: unknown, round: string, runDir: string, loose: boolean): unknown {
  if (Array.isArray(raw)) {
    if (loose) return;
    const items = raw.map(entry => object(entry) ? shareableJson(entry, round, runDir, false) : entry);
    return items.includes(undefined) ? undefined : items;
  }
  if (!object(raw)) return;
  const meta = object(raw.meta) ? raw.meta : raw;
  if (meta.round !== undefined && meta.round !== round) return;
  if (meta.runId !== undefined && ![basename(runDir), basename(runDir).split("-")[0]].includes(String(meta.runId))) return;
  if (object(raw.meta) && object(raw.request) && object(raw.response)) {
    if (loose && meta.round !== round) return;
    const { method, url, body } = raw.request;
    const { status, bodyStatus } = raw.response;
    if (typeof method !== "string" || typeof url !== "string" || typeof status !== "number") return;
    const role = object(meta.auth) ? meta.auth.role : undefined;
    const endpoint = new URL(url);
    if (!["https:", "http:"].includes(endpoint.protocol)) return;
    return {
      meta: { auth: { role } },
      request: { method, url: endpoint.origin + endpoint.pathname, body },
      response: { status, bodyStatus, body: raw.response.body },
    };
  }
  if (loose) return;
  if (Array.isArray(raw.content) && raw.content.some(i => object(i) && i.type === "text")) return readbackRows(raw);
  if ("status" in raw && "path" in raw && "response" in raw) {
    const { id, method, path, request, status, bodyStatus, response, role } = raw;
    return { id, method, path, request, status, bodyStatus, response, role };
  }
  return raw;
}

/** Return the actual bytes to embed, so previews and downloads never reopen an unchecked target. */
export function validatedEvidence(runDir: string, round: string, path: string, kind: DefectEvidenceKind): ExportMaterial {
  const name = basename(path);
  const denied = { error: "受限文件或证据类型不符：" + (containsSecret(name) ? "（已隐藏）" : name) };
  try {
    const root = realpathSync(runDir);
    const target = localEvidenceFile(root, path, round);
    const clean = decodeURIComponent(path).replace(/^\.\//, "");
    if (!target || isForbiddenExportRelPath(clean) || target !== join(root, clean) || statSync(target).nlink !== 1 ||
        /[\\?#\x00-\x1f]/.test(clean) || restricted(name) || /^(?:run\.json|charter\.md|(?:delivery|defects|report|details|baseline-seal)-R\d+[.-])/i.test(name)) return denied;
    const loose = dirname(clean) === ".";
    if (!loose && !clean.startsWith("evidence/" + round + "/")) return denied;
    const bytes = readFileSync(target);
    const ext = extname(clean).toLowerCase();
    if (kind === "screenshot") {
      const mime = imageMime(ext, bytes);
      return mime && !loose ? { bytes, mime } : denied;
    }
    if (![".json", ".txt", ".log", ".jsonl"].includes(ext)) return denied;
    const text = bytes.toString("utf8");
    if (!text.trim() || text.includes("\0") || !Buffer.from(text).equals(bytes) || containsSecret(text)) return denied;
    if (ext === ".json") {
      const projection = shareableJson(parseJsonLosslessBigInt(text), round, root, loose);
      if (projection === undefined || privateValue(projection)) return denied;
      return { bytes: Buffer.from(JSON.stringify(projection, null, 2)), mime: "application/json" };
    }
    if (loose || restricted(text) || kind === "api" || kind === "db") return denied;
    if (ext === ".jsonl" && text.trim().split(/\r?\n/).some(line => privateValue(JSON.parse(line)))) return denied;
    if (/^\s*\{/.test(text) && ext !== ".jsonl" && privateValue(JSON.parse(text))) return denied;
    return { bytes, mime: "text/plain" };
  } catch {
    return denied;
  }
}
