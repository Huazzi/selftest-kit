import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { atomicWriteFile, readTextIfExists } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { lintCharterMarkdown } from "./charter-linter.js";
import { loadConfig } from "./config.js";
import { loadAllExpectations } from "./expectation-store.js";
import { loadRunFile } from "./run-store.js";
import { containsSecret } from "./sanitizer.js";
import type { SelftestConfig } from "./schemas.js";

const receipt = z.object({
  revision: z.string().min(1), by: z.string().trim().min(1), at: z.string().datetime(), note: z.string().trim().min(1),
  parts: z.record(z.string()), roles: z.array(z.string()), writes: z.array(z.string()),
});

type Receipt = z.infer<typeof receipt>;
export interface CharterReview {
  revision: string;
  status: "unreviewed" | "current" | "stale";
  changes: string[];
  last?: Pick<Receipt, "revision" | "by" | "at" | "note">;
  roles: string[];
  writes: string[];
}

function digest(value: unknown) {
  const stable = JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash("sha256").update(stable).digest("hex");
}

function reviewPath(runDir: string, round: string) {
  if (!/^R[1-9]\d*$/.test(round)) throw new CliError("无效轮次", 2);
  return join(runDir, "charter-review-" + round + ".json");
}

function readHistory(path: string): Receipt[] | null {
  const raw = readTextIfExists(path);
  if (raw === null) return [];
  try {
    const history = receipt.array().min(1).parse(JSON.parse(raw));
    return history.every(item => item.revision === digest(item.parts) && !containsSecret(item.by) && !containsSecret(item.note)) ? history : null;
  } catch { return null; }
}

const cells = (line: string) => line.replace(/^\||\|$/g, "").split("|").map(cell => cell.trim());

// Only treat lists of actual configured aliases as structured role declarations.
function scopeRoles(markdown: string, configured: SelftestConfig["browser"]["roles"]) {
  const names = new Set<string>();
  for (const line of markdown.split(/\r?\n/)) {
    const list = line.match(/(?:^\s*[-*]?\s*|[（(])(?:本轮|测试|允许)?角色\s*[:：]\s*([^）)]+)(?:[）)]|$)/)?.[1];
    if (!list) continue;
    const roles = list.split(/[\s,，、/]+/).filter(Boolean);
    for (const role of roles) if (Object.hasOwn(configured, role)) names.add(role);
  }
  return (names.size ? [...names] : Object.keys(configured)).sort();
}

// Only scheduling metadata is disposable. A wait in the expected outcome can be a product requirement.
function charterScope(markdown: string) {
  const lines = markdown.split(/\r?\n/).map(line => line.trim());
  const content: unknown[] = [];
  const permissions: string[] = [];
  const writes: string[] = [];
  let inHistory = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^##\s/.test(line)) inHistory = /^##\s+轮次记录$/.test(line);
    if (!line || inHistory && /^(?:##\s+轮次记录$|[-*]\s*R\d+\b)/.test(line)) continue;
    if (/^(?:[-*]\s*)?(?:等待(?:时间|超时)?|重试间隔)\s*[:：]\s*[\d.]+\s*(?:毫秒|秒|分钟|ms|s)[。.]?$/i.test(line)) continue;
    if (/^(?:[-*]\s*)?(?:执行顺序|执行次序|调度顺序)\s*[:：]\s*(?:SC-\d+|G\d+)(?:[\s,，、→>\-]+(?:SC-\d+|G\d+))*[。.]?$/i.test(line)) {
      content.push(line.match(/SC-\d+|G\d+/gi)!.sort());
      continue;
    }
    if (!line.startsWith("|") || !/^\|[\s:|-]+\|$/.test(lines[i + 1] ?? "")) {
      content.push(line);
      continue;
    }
    const headers = cells(line);
    const id = Math.max(0, headers.findIndex(h => /用例|编号/.test(h)));
    const write = headers.indexOf("写操作");
    const scope = headers.indexOf("安排");
    const rows: string[] = [];
    i++;
    while (lines[i + 1]?.startsWith("|")) {
      const row = cells(lines[++i]!);
      if (write >= 0 && headers.some(h => /预期来源|依据/.test(h))) {
        const key = row[id]?.replaceAll("**", "").trim().split(/\s+/)[0] ?? "";
        const value = row[write] ?? "";
        const allowed = /^(?:是|允许|yes|true)(?:$|[\s（(:：])/i.test(value) && !/^(?:暂缓|待确认)$/.test(row[scope] ?? "");
        permissions.push(JSON.stringify([key, value, allowed]));
        if (allowed && key) writes.push(key);
      }
      rows.push(JSON.stringify(row.map((v, index) =>
        /^(?:预计耗时|等待时间|等待超时|重试间隔|执行顺序|序号)$/.test(headers[index] ?? "") ? "" : v)));
    }
    content.push([headers, rows.sort()]);
  }
  return { content, permissions: permissions.sort(), writes: writes.sort() };
}

function referencedExpectations(root: string, markdown: string) {
  const refs = new Set(markdown.match(/\bEXP-[\w.-]*[\w-]/g));
  if (!refs.size) return [];
  const dir = join(root, "expectations");
  if (!existsSync(dir)) return [];
  if (!lstatSync(dir).isDirectory() || readdirSync(dir, { withFileTypes: true })
    .some(file => /\.ya?ml$/.test(file.name) && !file.isFile())) throw new Error("Invalid expectation path");
  return loadAllExpectations(dir).filter(({ item }) => refs.has(item.id))
    .map(({ item: { last_verified, ...spec } }) => digest(spec)).sort();
}

function inspect(runDir: string, round: string, config?: SelftestConfig) {
  const path = reviewPath(runDir, round);
  const history = readHistory(path);
  const last = history?.at(-1);
  const run = loadRunFile(runDir);
  const target = run.rounds.find(r => r.round === round);
  if (!target) throw new CliError("轮次不存在", 2);
  const root = resolve(runDir, "../..");
  if (!config && existsSync(join(root, "config.yaml"))) config = loadConfig(root, { workspaceRoot: root }).config;
  const markdown = readTextIfExists(join(runDir, "charter.md")) ?? "";
  const { content, permissions, writes } = charterScope(markdown);
  const roles = scopeRoles(markdown, config?.browser.roles ?? {});
  const configured = roles.map(role => {
    const info = config!.browser.roles[role]!;
    return { role, ...info, data_scopes: info.data_scopes?.slice().sort() };
  });
  const plan = lintCharterMarkdown(markdown);
  const issues: string[] = [];
  if (!history) issues.push("审核记录损坏");
  let exp;
  let preflight = digest(null);
  try { exp = referencedExpectations(root, JSON.stringify(content)); }
  catch { issues.push("EXP 预期库无法核对"); }
  try {
    const raw = readTextIfExists(join(runDir, "auth-preflight-summary.json"));
    if (raw) {
      const auth = JSON.parse(raw, (k, v) => /^(?:ts|checkedAt|verifiedAt|durationMs|timestamp)$/.test(k) ? undefined : v);
      if (!auth.runId || auth.runId === run.runId) {
        // The preflight file is shared by all rounds. A later round can replace it.
        preflight = auth.round && auth.round !== round
          ? last?.parts["角色预检"] ?? preflight
          : digest(Array.isArray(auth.roles) ? auth.roles.map(digest).sort() : auth.roles ?? null);
      }
    }
  } catch { issues.push("角色预检摘要无法核对"); }

  const { commit, repoCommits, targetRef, deployedVersion, browserDriver, prdFingerprints } = target;
  const parts: Record<string, string> = {
    "清单与验收条件": digest(content),
    "必测范围与暂缓理由": digest(plan.plan?.allCases.map(({ id, scope, condition }) => JSON.stringify([id, scope, condition])).sort() ?? []),
    "写入范围": digest(permissions),
    "目标版本": digest({ runId: run.runId, round, branch: run.branch, commit, repoCommits, targetRef, deployedVersion }),
    "目标环境": digest({ env: run.env, urls: config?.env, db: config?.database.source_id, dbEnabled: config?.database.enabled,
      browserDriver: browserDriver ?? config?.browser.driver }),
    "角色与权限": digest({ configured, profile: config?.browser.ego.profile_id, state: config?.browser.playwright_mcp.storage_state }),
    "角色预检": preflight,
    "PRD 与 EXP 依据": digest({ prd: prdFingerprints?.map(digest).sort(), exp }),
  };
  const revision = digest(parts);
  const changes = last ? Object.keys(parts).filter(k => parts[k] !== last.parts[k]) : [];
  const review: CharterReview = {
    revision, roles, writes,
    status: !history ? "stale" : !last ? "unreviewed" : revision === last.revision && !issues.length ? "current" : "stale",
    changes: [...issues, ...changes],
    last: last && { revision: last.revision, by: last.by, at: last.at, note: last.note },
  };
  return { review, history, path, parts, plan, issues };
}

export function charterReview(runDir: string, round: string, config?: SelftestConfig): CharterReview {
  return inspect(runDir, round, config).review;
}

export function confirmCharter(runDir: string, round: string, config: SelftestConfig,
  input: { revision: string; by: string; note: string }): CharterReview {
  const by = input.by.trim(), note = input.note.trim();
  if (!by || !note) throw new CliError("请填写审核人与确认理由", 2);
  if (containsSecret(by) || containsSecret(note)) throw new CliError("审核人或确认理由包含敏感信息，请先脱敏", 2);
  const { review, history, path, parts, plan, issues } = inspect(runDir, round, config);
  if (!history || issues.length) throw new CliError(issues.join("、"), 2);
  if (review.revision !== input.revision) throw new CliError("清单版本已变化，请重新预览后确认", 2);
  if (!plan.ok || !plan.totalCases) throw new CliError("清单未通过 charter lint，请修正后再确认", 2);
  const last = { revision: review.revision, by, at: new Date().toISOString(), note };
  atomicWriteFile(path, JSON.stringify([...history, { ...last, parts, roles: review.roles, writes: review.writes }], null, 2) + "\n", 0o600);
  return { ...review, last, changes: [], status: "current" };
}

// Older rounds have no receipt. Once reviewed, check immediately before resuming or dispatching a write.
export function assertReviewedScope(runDir: string, round: string, config: SelftestConfig,
  intent: { roles?: string[]; writeCases?: string[] } = {}) {
  if (!existsSync(reviewPath(runDir, round))) return;
  const review = charterReview(runDir, round, config);
  if (review.status !== "current") throw new CliError("清单审核已过期，请重新确认。本轮变化：" + review.changes.join("、"), 2);
  if (intent.roles?.some(role => !review.roles.includes(role))) {
    throw new CliError("所选角色超出清单审核范围，请核对角色后重新确认", 2);
  }
  if (intent.writeCases?.some(id => !review.writes.includes(id))) {
    throw new CliError("该用例未经清单授权写入，请核对写操作和执行安排后重新确认", 2);
  }
}
