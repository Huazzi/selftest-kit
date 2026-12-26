import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runPreflight } from "../src/commands/preflight.js";
import { runLogStepCommand, runResumeCommand } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";
import { runConflictWarning } from "../src/core/run-conflicts.js";
import { loadRunFile, saveRunFile, startRun } from "../src/core/run-store.js";
import { appendStepLog, readStepLog } from "../src/core/step-log.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "kit-conflict-"));
  dirs.push(cwd);
  const root = join(cwd, "selftest");
  mkdirSync(root);
  writeFileSync(join(root, "config.yaml"), `
project: { name: sample, repo_mode: none }
env: { frontend_base_url: https://test.invalid, api_base_url: https://api.invalid }
browser:
  roles:
    teacher: { state_file: ./private-auth, account_alias: private-alias }
    second: { state_file: separate-auth, account_alias: private-alias }
    substitute: { state_file: private-auth }
    student: { state_file: pupil-auth, data_scopes: [private-class] }
    classmate: { data_scopes: [private-class] }
    unused: { state_file: unused-auth }
    tutor: { ego_profile_id: private-profile }
    assistant: { ego_profile_id: private-profile }
`);
  return (slug: string, env = "test.invalid") => ({
    ...startRun({ runsDir: join(root, "runs"), slug, env, branch: "sample", commit: "sample" }),
    cwd, round: "R1",
  });
}

type Run = ReturnType<ReturnType<typeof setup>>;
function start(run: Run, roles?: string[]) {
  return runLogStepCommand({ ...run, phase: "exec", action: "start", activity: true, ok: true, durationMs: 0, roles });
}

function prepare(run: Run, action: string, kind: "ui" | "api" = "ui", ts = Date.now()) {
  appendStepLog(run.runDir, {
    round: run.round, ts: new Date(ts).toISOString(), phase: "prep", kind,
    action, durationMs: 100, ok: true, retry: false,
  });
}

it("warns at execution and follow-up about two live runs sharing actual UI/API roles, even before both start", () => {
  const run = setup();
  const list = run("list");
  const disband = run("disband");
  prepare(list, "agent-browser [student] verify");
  prepare(list, "agent-browser [teacher] snapshot");
  prepare(disband, "GET /api/profile [teacher]", "api");
  prepare(disband, "agent-browser [student] verify");
  const first = start(list);
  expect(first.warning).toContain(disband.runId + "/R1");
  expect(first.warning).toContain("账号");
  expect(first.warning).toContain("数据范围");
  expect(first.warning).toContain("错峰");
  expect(first.warning).not.toMatch(/private-|api\/profile/);
  expect(start(disband).warning).toContain(list.runId);
  expect(runResumeCommand(list).warning).toContain(disband.runId);
  expect(readStepLog(list.runDir, "R1").map(e => e.action)).toEqual([
    "agent-browser [student] verify", "agent-browser [teacher] snapshot", "start", "resume",
  ]);
});

it("lets declared roles warn on shared aliases, normalized state paths and data scopes without echoing them", async () => {
  const run = setup();
  const list = run("list");
  expect(start(list, ["teacher", "student"]).warning).toBeUndefined();
  const check = async (role: string) => (await runPreflight({
    cwd: list.cwd, capabilities: ["api"], roles: [role], skipHttp: true,
  })).checks.find(c => c.name === "workspace.run_conflict");

  for (const alias of ["second", "substitute", "classmate"]) {
    const item = await check(alias);
    expect(item).toMatchObject({ ok: true, warning: true });
    expect(item?.detail).toContain(alias === "classmate" ? "数据范围" : "账号");
    expect(item?.detail).not.toMatch(/private-|pupil-auth/);
  }
  expect(await check("unused")).toBeUndefined();
  const own = await runPreflight({
    cwd: list.cwd, capabilities: ["api"], roles: ["teacher"], runId: list.runId, skipHttp: true,
  });
  expect(own.checks.find(c => c.name === "workspace.run_conflict")).toBeUndefined();
  expect(start(run("isolated"), ["unused"]).warning).toBeUndefined();
  const unknown = run("unknown");
  expect(start(unknown).warning).toContain("角色信息不足");
  expect(() => start(unknown, ["not-configured"])).toThrow(/roles/);
  expect(readStepLog(unknown.runDir, "R1")).toHaveLength(1);
});

it("allows first preflight with no runs and only matches shared Ego profiles when in use", () => {
  const run = setup();
  const list = run("list");
  const loaded = loadConfig(list.cwd);
  expect(runConflictWarning({ ...loaded, workspaceRoot: join(list.cwd, "empty") }, { roles: ["tutor"] })).toBeUndefined();
  const file = loadRunFile(list.runDir);
  file.rounds[0]!.browserDriver = "ego-browser";
  saveRunFile(list.runDir, file);
  start(list, ["tutor"]);
  const options = { roles: ["assistant"] };
  expect(runConflictWarning(loaded, { ...options, driver: "agent-browser" })).toBeUndefined();
  const warning = runConflictWarning(loaded, { ...options, driver: "ego-browser" });
  expect(warning).toContain(list.runId);
  expect(warning).not.toContain("private-profile");
});

it("excludes other environments, stale and finished runs, and ignores non-role log text", () => {
  const run = setup();
  const list = run("list");
  const teacher = "agent-browser [teacher] verify";
  prepare(run("other", "other.invalid"), teacher);
  prepare(run("stale"), teacher, "ui", Date.now() - 121 * 60_000);
  const done = run("done");
  prepare(done, teacher);
  appendStepLog(done.runDir, {
    ts: new Date().toISOString(), phase: "evidence", kind: "cmd", action: "verify",
    durationMs: 1, ok: true, retry: false, round: "R1",
  });
  for (const status of ["closed", "cleaned"] as const) {
    const old = run(status);
    prepare(old, teacher);
    const file = loadRunFile(old.runDir);
    file.rounds[0]!.status = status;
    saveRunFile(old.runDir, file);
  }
  prepare(run("decoy"), "agent-browser [unused] get text [teacher]");
  expect(start(list, ["teacher"]).warning).toBeUndefined();
});

it("can use both current-round auth summary layouts and ignores stale or unconfigured identities", () => {
  const run = setup();
  const list = run("list");
  const disband = run("disband");
  function summary(r: Run, round: string, roles: unknown) {
    writeFileSync(join(r.runDir, "auth-preflight-summary.json"), JSON.stringify({ runId: r.runId, round, roles }));
  }
  summary(list, "R1", { student: { alias: "private-person" } });
  summary(disband, "R1", [{ role: "student", identityAlias: "private-person" }]);
  start(disband);
  expect(start(list).warning).toContain(disband.runId);
  summary(disband, "R2", [{ role: "student" }]);
  expect(runResumeCommand(list).warning).toContain("角色信息不足");
});
