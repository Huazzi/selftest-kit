import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import type { CoverageAssertionItem, CoverageMatrixRow } from "../ui-server/report-parser.js";
import { CaseAssertionSchema } from "./case-store.js";

export function localEvidenceFile(root: string, target: string, round?: string): string | undefined {
  try {
    const path = decodeURIComponent(target.split(/[?#]/)[0]!);
    if (isAbsolute(path)) return;
    const file = realpathSync(join(root, path));
    const rel = relative(root, file);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return;
    const [folder, owner] = rel.split(sep);
    if (round && folder === "evidence" && owner && /^R\d+$/i.test(owner) && owner !== round) return;
    const info = statSync(file);
    if (info.isFile() && info.size > 0) return file;
  } catch { /* Missing, malformed or unreadable local reference. */ }
}

export interface EvidenceAction {
  caseId: string;
  assertionId?: string;
  text: string;
  reason: string;
  next: string;
  recordedStatus: CoverageAssertionItem["status"];
}

export function describeEvidenceAction(action: EvidenceAction) {
  return [action.caseId, action.assertionId, action.text, action.reason, action.next].filter(Boolean).join(" · ");
}

export interface EvidenceObservation extends Omit<EvidenceAction, "next"> {
  requirement: string;
  outcome: "ok" | "empty" | "missing" | "review" | "legacy" | "blocked";
  target?: string;
  requestId?: string;
}

interface ResponseProof {
  target: string;
  requestId?: string;
  round?: unknown;
  status: unknown;
  bodyStatus: unknown;
  body: unknown;
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asResponse(raw: unknown, target: string): ResponseProof | undefined {
  if (!object(raw)) return;
  if (object(raw.meta) && object(raw.request) && object(raw.response)) {
    const { status, body, bodyStatus } = raw.response;
    // Earlier API archives have no marker and may contain plain text in body.
    return { target, round: raw.meta.round, status, body,
      bodyStatus: bodyStatus ?? (object(body) && !body._contentType || Array.isArray(body) ? "available" : undefined) };
  }
  if ("bodyStatus" in raw || ("path" in raw && "status" in raw)) {
    const id = String(raw.id ?? "");
    return {
      target, requestId: /^[\w.:-]{1,128}$/.test(id) ? id : undefined,
      round: raw.round, status: raw.status, bodyStatus: raw.bodyStatus, body: raw.response,
    };
  }
}

function field(body: unknown, path: string) {
  if (path === "$") return body;
  let value = body;
  for (const key of path.split(".")) {
    if (!object(value) && !Array.isArray(value)) return;
    if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key)) return;
    if (!Object.hasOwn(value, key)) return;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

type Finding = Pick<EvidenceObservation, "outcome" | "reason" | "requestId" | "target">;
function inspectResponse(proof: ResponseProof, rule: string, round: string): Finding {
  const { target, requestId, status, bodyStatus, body } = proof;
  const result = (outcome: Finding["outcome"], message: string): Finding => ({
    target, requestId, outcome, reason: requestId ? `请求 ${requestId} ${message}` : message,
  });
  if (proof.round !== undefined && proof.round !== round) return result("missing", "证据轮次不符");
  if (rule === "http") {
    return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
      ? result("ok", "HTTP " + status) : result("missing", "未取得有效的 HTTP 状态码");
  }
  if (bodyStatus !== "available" || body === undefined || (object(body) && body.omitted === "non-JSON")) {
    return result("missing", bodyStatus === "non-json" ? "正文不是 JSON" :
      bodyStatus === undefined ? "正文状态未知" : "未取到可解析的响应正文");
  }
  if (rule === "file") return result("ok", "已取得响应正文");
  const path = rule.slice(rule.indexOf(":") + 1);
  const value = field(body, path);
  if (value === undefined) return result("review", "响应中找不到字段 " + path);
  if (rule.startsWith("array:") && !Array.isArray(value)) return result("review", path + " 不是数组");
  if (Array.isArray(value)) return value.length
    ? result("ok", path + " 为数组，共 " + value.length + " 项") : result("empty", path + " 为空数组");
  return result("ok", "字段存在 " + path);
}

function screenshot(file: string, data: Buffer): boolean {
  if (/\.png$/i.test(file)) return data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
  if (/\.jpe?g$/i.test(file)) return data.subarray(0, 3).toString("hex") === "ffd8ff";
  return /\.webp$/i.test(file) && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP";
}

export function checkEvidence(root: string, round: string, row: CoverageMatrixRow, check: CoverageAssertionItem): EvidenceObservation[] {
  const identity = { caseId: row.caseId.split(/\s+/)[0]!, assertionId: check.id, text: check.text, recordedStatus: check.status };
  if (!check.requirements && !check.evidence?.length && check.status === "pending") return [];
  const parsed = CaseAssertionSchema.shape.requirements.safeParse(check.requirements);
  if (!parsed.success) return [{ ...identity, requirement: "unknown", outcome: "review", reason: "证据要求格式错误" }];
  const legacy = !check.id && !check.requirements;
  const refs = legacy ? [...check.evidence ?? [], ...row.evidenceLinks] : check.evidence ?? [];
  const files = refs.flatMap(({ target, label }) => {
    const file = localEvidenceFile(root, target, legacy ? undefined : round);
    return file ? [{ target, label, file }] : [];
  });
  // Blocker evidence explains why the target action could not be taken. Keep
  // checking its references, but defer the target's contract until unblocked.
  if (check.status === "blocked") {
    const broken = files.length !== refs.length;
    return [{ ...identity, requirement: "前置条件", outcome: broken ? "missing" : "blocked",
      reason: broken ? "阻塞材料存在失效引用" : "前置条件未满足，尚未核查目标断言" }];
  }
  const responses: ResponseProof[] = [];
  const pages = new Set<string>();
  const readbacks = new Set<string>();
  let invalidJson = false;
  for (const { file, target } of files) {
    if (legacy) continue;
    try {
      // API --save accepts arbitrary filenames. Recognize the envelope even in .txt.
      const data = readFileSync(file);
      const inRound = relative(root, file).startsWith(join("evidence", round) + sep);
      if (screenshot(file, data)) {
        if (inRound) pages.add(file);
        continue;
      }
      if (data.includes(0)) continue;
      const content = data.toString("utf8").trim();
      const json = /\.json$/i.test(file);
      if (!content && !json) continue;
      let raw: unknown;
      if (json || content.startsWith("{") || content.startsWith("[")) {
        try { raw = JSON.parse(content); }
        catch { if (json) invalidJson = true; }
      }
      if (inRound && raw === undefined && /\.(?:txt|html?|md)$/i.test(file)) pages.add(file);
      const previousCount = responses.length;
      for (const entry of Array.isArray(raw) ? raw : [raw]) {
        const proof = asResponse(entry, target);
        if (proof) responses.push(proof);
      }
      if (inRound && json && (object(raw) || Array.isArray(raw)) && previousCount === responses.length) {
        readbacks.add(file);
      }
    } catch { invalidJson = true; }
  }

  const selected = new Set<string>();
  function inspectMaterial(rule: string): Finding {
    const [kind, label] = rule.split(":");
    const page = kind === "page";
    const candidates = page ? pages : readbacks;
    const name = page ? "页面" : "数据库对账";
    const matches = files.filter(ref => candidates.has(ref.file) && (!label || ref.label === label));
    const match = matches[0];
    if (!match) return { outcome: "missing", reason: page ? "缺少页面截图或 DOM 快照" : "缺少本轮独立的对账 JSON" };
    if (matches.length !== 1 || (label && refs.filter(ref => ref.label === label).length !== 1)) {
      return { outcome: "review", reason: "多份" + name + "材料或标签重复，请按唯一标签指定所需材料" };
    }
    if (selected.has(match.file)) {
      return { outcome: "review", reason: "不同观察位置引用同一文件，请分别绑定" + name + "材料" };
    }
    selected.add(match.file);
    return { outcome: "ok", reason: "已绑定" + name + "材料", target: match.target };
  }

  function inspect(rule: string): Finding {
    if (legacy && files.length) return { outcome: "legacy", reason: "旧断言证据要求未知，未精确绑定" };
    if (rule === "page" || rule.startsWith("page:") || rule.startsWith("db:")) return inspectMaterial(rule);
    if (rule === "file" && files.length && !responses.length && !invalidJson) {
      return { outcome: "ok", reason: "已绑定本地文件", target: files[0]!.target };
    }
    if (!files.length) return { outcome: "missing", reason: "缺少有效本地证据" };
    if (invalidJson) return { outcome: "missing", reason: "无法解析 JSON 证据" };
    if (!responses.length) return { outcome: "missing", reason: "缺少响应归档" };
    if (responses.length !== 1) return { outcome: "review", reason: "有多条响应，请精确绑定单次请求" };
    return inspectResponse(responses[0]!, rule, round);
  }
  return (parsed.data ?? ["file"]).map(requirement => ({
    ...identity, requirement, ...inspect(requirement),
  }));
}
