import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { deriveEnvLabel, type LoadedConfig, resolvePathFromRepo } from "./config.js";
import { loadRunFile } from "./run-store.js";
import type { BrowserDriver, StepLogEntry } from "./schemas.js";
import { readStepLog } from "./step-log.js";
import { CliError } from "../utils/output.js";

// Abandoned rounds can remain open. Use the longest supported execution budget
// as a recency hint, never as a lease or proof of isolation.
const activeWindowMs = 120 * 60_000;

export function declaredRoles(loaded: LoadedConfig, roles?: string[]) {
  if (!roles) return undefined;
  if (!roles.length || roles.some(role => !Object.hasOwn(loaded.config.browser.roles, role))) {
    throw new CliError("Expected --roles to list configured browser.roles aliases", 2);
  }
  return [...new Set(roles)];
}

type RoundContext = { runDir: string; runId: string; round: string; steps: StepLogEntry[] };

function usedRoles({ runDir, runId, round, steps }: RoundContext) {
  const roles = new Set<string>();
  for (const step of steps) {
    if (step.round !== round) continue;
    for (const role of step.roles ?? []) roles.add(role);
    // Old logs only label roles in the command prefix (UI) or suffix (API).
    const role = step.archive?.role ?? step.pageCapture?.role ?? (step.kind === "api"
      ? step.action.match(/ \[([^\]]+)\]$/)?.[1]
      : step.action.match(/^agent-browser \[([^\]]+)\](?: |$)/)?.[1]);
    if (role && role !== "anon") roles.add(role);
  }
  const path = join(runDir, "auth-preflight-summary.json");
  if (existsSync(path)) {
    try {
      const auth = JSON.parse(readFileSync(path, "utf8"));
      if (auth.runId === runId && auth.round === round && auth.roles && typeof auth.roles === "object") {
        const names = Array.isArray(auth.roles)
          ? auth.roles.map((item: { role?: unknown } | null) => item?.role)
          : Object.keys(auth.roles);
        for (const name of names) if (typeof name === "string") roles.add(name);
      }
    } catch { /* Optional, agent-written summary. Never expose identity fields or errors. */ }
  }
  return roles;
}

function resources(loaded: LoadedConfig, roles: Iterable<string>, driver?: BrowserDriver, profile?: string) {
  const accounts = new Set<string>();
  const scopes = new Set<string>();
  const browser = loaded.config.browser;
  for (const role of roles) {
    if (!Object.hasOwn(browser.roles, role)) continue;
    const cfg = browser.roles[role]!;
    accounts.add("role:" + role);
    if (cfg.account_alias) accounts.add("alias:" + cfg.account_alias);
    if (cfg.state_file) accounts.add("state:" + resolvePathFromRepo(loaded.repoRoot, cfg.state_file));
    if ((driver ?? browser.driver) === "ego-browser") {
      const id = cfg.ego_profile_id?.trim() || (profile ?? browser.ego.profile_id).trim();
      if (id) accounts.add("ego:" + id);
    }
    for (const key of cfg.data_scopes ?? []) scopes.add(key);
  }
  return { accounts, scopes };
}

/** Read-only, advisory scan. No account, auth path, data scope or command text in the output. */
export function runConflictWarning(loaded: LoadedConfig, options: {
  roles?: string[];
  current?: RoundContext;
  driver?: BrowserDriver;
  profile?: string;
  excludeRunId?: string;
}): string | undefined {
  const { current } = options;
  if (!current && !options.roles?.length) return;
  const mine = resources(loaded, current ? usedRoles(current) : options.roles!, options.driver, options.profile);
  const env = deriveEnvLabel(loaded.config.env);
  const runs = join(loaded.workspaceRoot, "runs");
  if (!existsSync(runs)) return;
  const now = Date.now();
  const warnings: string[] = [];
  let entries;
  try {
    entries = readdirSync(runs, { withFileTypes: true });
  } catch {
    return "无法读取轮次目录，请核对并发账号和数据范围。";
  }
  for (const dir of entries) {
    if (!dir.isDirectory() || !/^\d{6}[a-z]{4}(?:-|$)/.test(dir.name)) continue;
    const runDir = join(runs, dir.name);
    try {
      const run = loadRunFile(runDir);
      if (run.env !== env || run.runId === options.excludeRunId) continue;
      for (const { status, round, browserDriver } of run.rounds) {
        if (status !== "open" || (run.runId === current?.runId && round === current.round)) continue;
        const steps = readStepLog(runDir, round).filter(s => s.round === round);
        if (!steps.some(s => Date.parse(s.ts) >= now - activeWindowMs && Date.parse(s.ts) <= now)) continue;
        const marker = steps.slice().reverse().find(s => s.kind === "cmd" &&
          (s.action === "start" || s.action === "resume" || (s.action === "verify" && s.ok)));
        if (marker?.action === "verify") continue;
        const other = resources(loaded, usedRoles({ runDir, runId: run.runId, round, steps }), browserDriver);
        if (!other.accounts.size && !marker) continue;
        const reasons: string[] = [];
        if (!mine.accounts.size || !other.accounts.size) reasons.push("角色信息不足，请核对 --roles");
        if ([...other.accounts].some(key => mine.accounts.has(key))) reasons.push("账号");
        if ([...other.scopes].some(key => mine.scopes.has(key))) reasons.push("数据范围");
        if (reasons.length) warnings.push(run.runId + "/" + round + "（" + reasons.join("、") + "）");
      }
    } catch { /* An unrelated, incomplete run must not block local tests. */ }
  }
  if (warnings.length) {
    return "同环境近期活动轮次可能互扰 " + warnings.sort().join("、") +
      "。操作前请核对，错峰执行或隔离账号和数据范围。";
  }
}
