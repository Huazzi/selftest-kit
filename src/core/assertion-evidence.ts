import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import type { CoverageAssertionItem, CoverageMatrixRow } from "../ui-server/report-parser.js";
import { CaseAssertionSchema } from "./case-store.js";
import { readStepLog } from "./step-log-file.js";
import type { StepLogEntry } from "./schemas.js";

function resolveFile(root: string, target: string, round?: string) {
  try {
    const path = decodeURIComponent(target.split(/[?#]/)[0]!);
    if (!path.trim()) return "证据路径为空";
    if (isAbsolute(path) || (round && path.split(/[\\/]/).includes(".."))) return "证据路径越界";
    const source = join(root, path);
    const declared = relative(root, source);
    if (isAbsolute(declared) || declared === ".." || declared.startsWith(".." + sep)) return "证据路径越界";
    const file = realpathSync(source);
    const rel = relative(root, file);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep)) return "证据真实路径越界";
    // Historical runs also have loose files at the run root. A reference into
    // the evidence tree must stay in the same round after resolving symlinks.
    if (round) {
      const prefix = join("evidence", round) + sep;
      if (declared.startsWith(prefix) && !rel.startsWith(prefix)) return "证据真实路径超出本轮目录";
      for (const name of [declared, rel]) {
        if (name.startsWith("evidence" + sep) && !name.startsWith(prefix)) return "证据目录与本轮不符";
        if (/^(?:run\.json|charter\.md|(?:delivery|charter-review)-R\d+\.json)$/i.test(name)) return "运行记录、清单或回执不能作为实测证据";
        const owner = /^(?:report|details|step-log|case-results|defects|cleanup)-(R\d+)[.-]/i.exec(name)?.[1];
        if (owner && owner !== round) return "证据轮次不符";
      }
    }
    const info = statSync(file, { bigint: true });
    if (!info.isFile()) return "证据路径不是普通文件";
    if (info.size === 0n) return "证据文件为空";
    if (!(info.mode & 0o444n)) return "证据文件不可读";
    accessSync(file, constants.R_OK);
    // A hard link and its source are one observation even with distinct names.
    return { file, key: info.ino ? `${info.dev}:${info.ino}` : file };
  } catch { return "证据路径无效、文件缺失或不可读"; }
}

export function localEvidenceFile(root: string, target: string, round?: string): string | undefined {
  const ref = resolveFile(root, target, round);
  if (typeof ref !== "string") return ref.file;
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
  invalidReference?: true;
}

interface ResponseProof {
  target: string;
  runId?: unknown;
  requestId?: string;
  round?: unknown;
  role?: unknown;
  path?: unknown;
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
    let path: string | undefined;
    if (typeof raw.request.url === "string") {
      try { path = new URL(raw.request.url).pathname; } catch { /* Unknown origin. */ }
    }
    // Earlier API archives have no marker and may contain plain text in body.
    return { target, runId: raw.meta.runId, round: raw.meta.round, status, body,
      path, role: object(raw.meta.auth) && raw.meta.auth.mode !== "anonymous" ? raw.meta.auth.role : undefined,
      bodyStatus: bodyStatus ?? (object(body) && !body._contentType || Array.isArray(body) ? "available" : undefined) };
  }
  if ("bodyStatus" in raw || ("path" in raw && "status" in raw)) {
    const id = String(raw.id ?? "");
    return {
      target, requestId: /^[\w.:-]{1,128}$/.test(id) ? id : undefined,
      runId: raw.runId, round: raw.round, role: raw.role, path: raw.path, status: raw.status, bodyStatus: raw.bodyStatus, body: raw.response,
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
function inspectResponse(proof: ResponseProof, rule: string): Finding {
  const { target, requestId, status, bodyStatus, body } = proof;
  const result = (outcome: Finding["outcome"], message: string): Finding => ({
    target, requestId, outcome, reason: requestId ? `请求 ${requestId} ${message}` : message,
  });
  if (rule.startsWith("role:") || rule.startsWith("path:") || rule.startsWith("request:")) {
    const [key, value] = rule.startsWith("role:") ? ["角色", proof.role] :
      rule.startsWith("path:") ? ["请求路径", proof.path] : ["请求编号", requestId];
    if (!value) return result("missing", "无法核实" + key);
    return value === rule.slice(rule.indexOf(":") + 1) ? result("ok", key + "匹配") : result("review", key + "不符");
  }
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

interface Material {
  file: string;
  key: string;
  kind?: "page" | "db";
  responses?: ResponseProof[];
}

function readMaterial(root: string, round: string, target: string): Material | string {
  const ref = resolveFile(root, target, round);
  if (typeof ref === "string") return ref + " " + (target || "（空路径）");
  const { file } = ref;
  let data: Buffer;
  try { data = readFileSync(file); }
  catch { return "证据不可读 " + target; }
  const inRound = relative(root, file).startsWith(join("evidence", round) + sep);
  if (screenshot(file, data)) return inRound ? { ...ref, kind: "page" } : ref;
  const json = /\.json$/i.test(file);
  if (!json && data.includes(0)) return ref;
  const content = data.toString("utf8").trim();
  if (!content) return "证据内容为空 " + target;
  // API --save accepts arbitrary filenames. Check provenance before filtering
  // by type, even for an extra response alongside a perfectly good page.
  let raw: unknown;
  if (json || content.startsWith("{") || content.startsWith("[")) {
    try { raw = JSON.parse(content); }
    catch { if (json) return "无法解析 JSON 证据 " + target; }
  }
  const responses: ResponseProof[] = [];
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    const proof = asResponse(entry, target);
    if (!proof) continue;
    if (proof.round !== undefined && proof.round !== round) return "响应归档的轮次不符 " + target;
    // findRunDir accepts the run ID or the full <runId>-<slug> directory name.
    if (proof.runId !== undefined && proof.runId !== basename(root) && proof.runId !== basename(root).split("-")[0]) {
      return "响应归档的 runId 与本轮不符 " + target;
    }
    responses.push(proof);
  }
  if (responses.length) return { ...ref, responses };
  if (inRound && raw === undefined && /\.(?:txt|html?|md)$/i.test(file)) return { ...ref, kind: "page" };
  if (inRound && json && (object(raw) || Array.isArray(raw))) return { ...ref, kind: "db" };
  return ref;
}

export function invalidEvidenceReference(root: string, round: string, target: string): string | undefined {
  const material = readMaterial(root, round, target);
  if (typeof material === "string") return material;
}

export function evidenceSteps(root: string, round: string) {
  let steps: StepLogEntry[] | undefined;
  return () => {
    if (!steps) {
      try { steps = readStepLog(root, round).filter(s => s.round === round); }
      catch { steps = []; } // An unreadable log cannot establish provenance.
    }
    return steps;
  };
}

export function checkEvidence(root: string, round: string, row: CoverageMatrixRow, check: CoverageAssertionItem,
  steps = evidenceSteps(root, round)): EvidenceObservation[] {
  const identity = { caseId: row.caseId.split(/\s+/)[0]!, assertionId: check.id, text: check.text, recordedStatus: check.status };
  if (!check.requirements && !check.evidence?.length && check.status === "pending") return [];
  const legacy = !check.id && !check.requirements;
  const refs = legacy ? [...check.evidence ?? [], ...row.evidenceLinks] : check.evidence ?? [];
  const files: (Material & { target: string; label: string })[] = [];
  const invalid: EvidenceObservation[] = [];
  for (const { target, label } of refs) {
    const material = readMaterial(root, round, target);
    if (typeof material === "string") {
      invalid.push({ ...identity, target, requirement: "引用", outcome: "missing", invalidReference: true, reason: material });
    } else files.push({ target, label, ...material });
  }
  if (invalid.length) return invalid;
  const parsed = CaseAssertionSchema.shape.requirements.safeParse(check.requirements);
  if (!parsed.success) return [{ ...identity, requirement: "unknown", outcome: "review", reason: "证据要求格式错误" }];
  // Blocker evidence explains why the target action could not be taken. Keep
  // checking its references, but defer the target's contract until unblocked.
  if (check.status === "blocked") {
    return [{ ...identity, requirement: "前置条件", outcome: "blocked", reason: "前置条件未满足，尚未核查目标断言" }];
  }

  const responses = files.flatMap(ref => ref.responses ?? []);
  const relativeFile = (file: string) => relative(join(root, "evidence", round), file).split(sep).join("/");
  const selected = new Set<string>();
  const action = parsed.data?.find(rule => rule.startsWith("action:"))?.slice(7);
  const actions = action ? steps().filter(s => s.archive?.actionId === action) : [];
  function inspectMaterial(rule: string): Finding {
    const [kind, selector] = rule.split(":");
    const [label, role] = selector?.split("@") ?? [];
    const page = kind === "page";
    const name = page ? "页面" : "数据库对账";
    const matches = files.filter(ref => ref.label === label);
    if (matches.length > 1) {
      return { outcome: "review", reason: name + "标签重复，请按唯一标签指定所需材料" };
    }
    const match = matches[0];
    if (!match || match.kind !== kind) return { outcome: "missing", reason: page ? "缺少页面截图或 DOM 快照" : "缺少本轮独立的对账 JSON" };
    if (selected.has(match.key)) {
      return { outcome: "review", reason: "不同观察位置引用同一文件，请分别绑定" + name + "材料" };
    }
    selected.add(match.key);
    const ordered = action && (label === "before" || label === "after");
    if (page && (role || ordered)) {
      const file = relativeFile(match.file);
      const captures = steps().filter(s => s.ok && s.pageCapture?.file === file);
      const shot = captures[0];
      if (!shot) return { outcome: "missing", reason: "缺少本轮截图步骤", target: match.target };
      if (captures.length > 1 || (role && shot.pageCapture?.role !== role)) {
        return { outcome: "review", reason: "截图步骤重复或角色不符", target: match.target };
      }
      if (ordered && actions.length === 1) {
        // act takes its screenshot after the request, within the same step.
        const earlier = steps().indexOf(shot) < steps().indexOf(actions[0]!);
        if (earlier !== (label === "before")) {
          return { outcome: "review", reason: "截图步骤与动作先后不符", target: match.target };
        }
      }
    }
    return { outcome: "ok", reason: "已绑定" + name + "材料", target: match.target };
  }

  function inspect(rule: string): Finding {
    if (legacy && files.length) return { outcome: "legacy", reason: "旧断言证据要求未知，未精确绑定" };
    if (rule.startsWith("page:") || rule.startsWith("db:")) return inspectMaterial(rule);
    if (rule === "file" && files.length && !responses.length) {
      return { outcome: "ok", reason: "已绑定本地文件", target: files[0]!.target };
    }
    if (!files.length) return { outcome: "missing", reason: "缺少有效本地证据" };
    if (!responses.length) return { outcome: "missing", reason: "缺少响应归档" };
    if (responses.length !== 1) return { outcome: "review", reason: "有多条响应，请精确绑定单次请求" };
    const proof = responses[0]!;
    if (rule.startsWith("action:")) {
      const archive = actions[0]?.archive;
      if (!archive) return { outcome: "missing", reason: "找不到对应动作的网络归档记录" };
      const file = relativeFile(files.find(f => f.target === proof.target)!.file);
      const matched = actions.length === 1 && archive.actionId === rule.slice(7) && archive.scope === "new" &&
        archive.role === proof.role && proof.round === round && proof.requestId &&
        archive.proofs.some(p => p.id === proof.requestId && p.file === file && p.bodyStatus === proof.bodyStatus);
      return { target: proof.target, requestId: proof.requestId, outcome: matched ? "ok" : "review",
        reason: matched ? "本次动作的新请求已匹配" : "动作、角色或新请求归档不符" };
    }
    return inspectResponse(proof, rule);
  }

  // Exact selectors reserve their observations first. A bare page accepts all
  // remaining page captures, regardless of rule order or attachment order.
  const rules = parsed.data ?? ["file"];
  const observations: EvidenceObservation[] = rules.filter(rule => rule !== "page").map(requirement => ({
    ...identity, requirement, ...inspect(requirement),
  }));
  if (rules.includes("page")) {
    const pages = files.filter(ref => ref.kind === "page" && !selected.has(ref.key));
    if (!pages.length) observations.push({ ...identity, requirement: "page", outcome: "missing",
      reason: "缺少未被指定标签占用的本轮页面截图或 DOM 快照" });
    for (const { target } of pages) {
      observations.push({ ...identity, requirement: "page", outcome: "ok", reason: "已绑定页面材料", target });
    }
  }
  return observations;
}
