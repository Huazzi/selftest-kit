import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { actSequence } from "../src/commands/act-seq.js";
import { apiRequestCommand } from "../src/commands/api.js";
import { apiBatchCommand } from "../src/commands/api-batch.js";
import { runExecCommand } from "../src/commands/exec.js";
import { runLogStepCommand, runResumeCommand } from "../src/commands/run.js";
import { charterReview, confirmCharter } from "../src/core/charter-review.js";
import { loadConfig } from "../src/core/config.js";
import { loadRunFile, saveRunFile, startRun } from "../src/core/run-store.js";
import { readStepLog } from "../src/core/step-log.js";

const task = "| SC-01 | REQ-01 | PRD 1 | 新建任务后显示 | 是 | G1 | 核心 | 已有班级 |";
const list = "| SC-02 | REQ-01 | PRD 1 | 刷新后 5 秒内显示 | 否 | G2 | 条件 | 已有任务 |";
const plan = [
  "# 学生任务", "- 等待超时：20 秒", "- 执行顺序：SC-01 → SC-02",
  "## 需求点", "| 需求点 | 内容 |", "| --- | --- |", "| REQ-01 | 查看任务 |",
  "## 场景清单", "| 用例 | 对应需求点 | 预期来源 | 期望结果 | 写操作 | 执行组 | 安排 | 前提或暂缓原因 |",
  "| --- | --- | --- | --- | --- | --- | --- | --- |", task, list,
  "## 轮次记录", "- R1 待执行",
].join("\n");

let cwd: string, runDir: string, root: string;
let p: { cwd: string; runId: string; round: string };
const charter = (text: string) => writeFileSync(join(runDir, "charter.md"), text);
const read = () => charterReview(runDir, "R1");
const approve = (revision = read().revision, by = "reviewer", note = "已核对测试范围") =>
  confirmCharter(runDir, "R1", loadConfig(cwd).config, { revision, by, note });
const start = () => runLogStepCommand({ ...p, phase: "exec", action: "start", activity: true, ok: true, durationMs: 0 });
const log = () => join(runDir, "charter-review-R1.json");

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "kit-charter-"));
  root = join(cwd, "selftest");
  mkdirSync(root);
  writeFileSync(join(root, "config.yaml"), [
    "project: { name: demo, repo_mode: none }",
    "env: { frontend_base_url: https://demo.invalid, api_base_url: https://api.invalid }",
    "browser: { roles: { teacher: { state_file: private.json, account_alias: private-alias, data_scopes: [private-group] } } }",
  ].join("\n"));
  writeFileSync(join(cwd, "private.json"), JSON.stringify({ cookies: [{ name: "session", value: "private", domain: "api.invalid", path: "/" }] }));
  const run = startRun({ runsDir: join(root, "runs"), slug: "tasks", env: "demo.invalid", branch: "main", commit: "v1" });
  runDir = run.runDir;
  p = { cwd, runId: run.runId, round: "R1" };
  charter(plan);
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it("leaves legacy rounds untouched and requires a linted, current preview and named reason", () => {
  rmSync(join(runDir, "charter.md"));
  const old = read();
  expect(old.status).toBe("unreviewed");
  expect(() => approve()).toThrow(/lint/);
  expect(() => start()).not.toThrow();
  charter(plan);
  expect(() => approve(old.revision)).toThrow(/重新预览/);
  expect(() => approve(undefined, " ")).toThrow(/审核人/);
  expect(() => approve(undefined, "reviewer", " ")).toThrow(/理由/);
  expect(() => approve(undefined, "password=private")).toThrow(/脱敏/);
  expect(() => approve(undefined, "reviewer", "Bearer abcdefgh12345678")).toThrow(/脱敏/);
  expect(existsSync(log())).toBe(false);
  const approved = approve();
  expect(read()).toMatchObject({ status: "current", revision: approved.revision, writes: ["SC-01"] });
  charter(plan.replace("已有班级", "另一班级"));
  expect(read().changes).toContain("必测范围与暂缓理由");
  approve(undefined, "owner", "已核对另一班级");
  expect(JSON.parse(readFileSync(log(), "utf8")).map((e: { by: string }) => e.by)).toEqual(["reviewer", "owner"]);
  expect(readFileSync(log(), "utf8")).not.toContain("private");
  writeFileSync(log(), "{");
  expect(read().status).toBe("stale");
  expect(() => approve()).toThrow(/损坏/);
  expect(() => start()).toThrow(/已过期/);
  expect(readFileSync(log(), "utf8")).toBe("{");
});

it("ignores schedule-only edits and live run progress, but catches required scope and acceptance changes", () => {
  const original = approve();
  charter(plan.replace(task + "\n" + list, list + "\n" + task).replace("20 秒", "30 秒")
    .replace("SC-01 → SC-02", "SC-02 → SC-01").replace("R1 待执行", "R1 已执行"));
  start();
  runResumeCommand(p);
  expect(read()).toEqual(original);
  for (const changed of [plan.replace("5 秒", "10 秒"), plan.replace("否", "是"), plan.replace(task + "\n", ""),
    plan.replace("核心", "暂缓"), plan + "\n## 新增写入范围\n允许新增班级"]) {
    charter(changed);
    expect(read().status).toBe("stale");
  }
  const run = loadRunFile(runDir);
  run.rounds[0]!.status = "closed";
  saveRunFile(runDir, run);
  const steps = readStepLog(runDir, "R1");
  expect(() => runResumeCommand(p)).toThrow(/已过期/);
  expect(loadRunFile(runDir).rounds[0]!.status).toBe("closed");
  expect(readStepLog(runDir, "R1")).toEqual(steps);
});

it("binds environment, declared role identity, target build, local EXP and recorded PRD fingerprints", () => {
  const auth = (account: string, checkedAt: string, round = "R1") => writeFileSync(join(runDir, "auth-preflight-summary.json"),
    JSON.stringify({ runId: p.runId, round, roles: { teacher: { account, checkedAt } } }));
  auth("private-id", "yesterday");
  mkdirSync(join(root, "expectations"));
  const exp = (expect: string, other = "v1") => writeFileSync(join(root, "expectations/tasks.yaml"), JSON.stringify(
    ["EXP-tasks-1", "EXP-tasks-2"].map((id, i) => ({ id, title: "task", status: "confirmed", source: "PRD",
      scope: { layers: ["ui"] }, precondition: "view", assertions: [{ layer: "ui", expect: i ? other : expect }] }))));
  exp("v1");
  charter(plan.replace("PRD 1", "EXP-tasks-1"));
  approve();
  expect(readFileSync(log(), "utf8")).not.toContain("private");
  auth("private-id", "today");
  exp("v1", "v2");
  expect(read().status).toBe("current");
  exp("v2");
  expect(read().changes).toContain("PRD 与 EXP 依据");
  exp("v1");
  const { config } = loadConfig(cwd);
  config.browser.roles.teacher!.account_alias = "different";
  config.env.api_base_url = "https://other.invalid";
  expect(charterReview(runDir, "R1", config).changes).toEqual(expect.arrayContaining(["目标环境", "角色与权限"]));
  auth("private-2", "today");
  expect(read().changes).toEqual(["角色预检"]);
  auth("new-account", "today", "R2");
  expect(read().status).toBe("current");
  const run = loadRunFile(runDir);
  run.rounds[0]!.deployedVersion = "v2";
  run.rounds[0]!.prdFingerprints = [{ path: "/outside/no-access", sha256: "v2" }];
  saveRunFile(runDir, run);
  expect(read().changes).toEqual(expect.arrayContaining(["目标版本", "PRD 与 EXP 依据"]));
});

it("restricts start, resume and tracked writes to aliases explicitly approved in the charter", async () => {
  const file = join(root, "config.yaml");
  writeFileSync(file, readFileSync(file, "utf8").replace("teacher: {", "student: {}, teacher: {"));
  charter("- 角色：teacher\n" + plan);
  expect(approve().roles).toEqual(["teacher"]);
  const role = "student";
  const roles = [role];
  expect(() => runLogStepCommand({ ...p, phase: "exec", action: "start", activity: true, ok: true, durationMs: 0, roles })).toThrow(/超出/);
  expect(() => runResumeCommand({ ...p, roles })).toThrow(/超出/);
  const fetchImpl = vi.fn(async () => Response.json({ id: "1" }));
  const request = { ...p, pathOrUrl: "/tasks", method: "POST", testCase: "SC-01", recordTable: "tasks", recordIdPath: "id", fetchImpl };
  await expect(apiRequestCommand({ ...request, role })).rejects.toThrow(/超出/);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect((await apiRequestCommand({ ...request, role: "teacher" })).ledger?.registered).toBe(true);
  expect(read().status).toBe("current");
});

it("blocks stale starts and writes before dispatch or ledger mutation while keeping GET available", async () => {
  approve();
  const fetchImpl = vi.fn(async () => Response.json({ ok: true }));
  const api = { ...p, pathOrUrl: "/tasks", method: "POST", recordTable: "tasks", recordIdPath: "id", fetchImpl };
  await expect(apiRequestCommand({ ...api, testCase: "SC-02" })).rejects.toThrow(/授权写入/);
  charter(plan.replace("写操作", "备注"));
  expect(approve().writes).toEqual([]);
  await expect(apiRequestCommand({ ...api, testCase: "SC-01" })).rejects.toThrow(/授权写入/);
  charter(plan.replace("否", "是"));
  expect(() => start()).toThrow(/已过期/);
  await expect(apiRequestCommand({ ...api, testCase: "SC-01" })).rejects.toThrow(/已过期/);
  await expect(apiRequestCommand({ ...p, pathOrUrl: "https://other.invalid/tasks", method: "POST", fetchImpl }))
    .rejects.toThrow(/已过期/);
  const op = { ...p, testCase: "SC-01", role: "teacher" };
  await expect(runExecCommand({ ...op, writeTable: "tasks", commandArgs: ["agent-browser", "act", "click", "#save"] }))
    .rejects.toThrow(/已过期/);
  const file = join(cwd, "draft.json");
  writeFileSync(file, JSON.stringify([{ action: "click", target: "#save", writeTable: "tasks", waitApi: "/tasks" }]));
  await expect(actSequence({ ...op, file, screenshotDir: "proof" })).rejects.toThrow(/已过期/);
  expect(existsSync(join(runDir, "evidence/R1/proof"))).toBe(false);
  writeFileSync(file, JSON.stringify([{ label: "create", path: "/tasks", method: "POST", body: {},
    recordTable: "tasks", recordIdPath: "id", expectHttp: 200, expectJson: ["ok=true"] }]));
  expect((await apiBatchCommand({ ...op, file, fetchImpl, dryRun: true })).ok).toBe(true);
  await expect(apiBatchCommand({ ...op, file, fetchImpl })).rejects.toThrow(/已过期/);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(loadRunFile(runDir).unregistered).toEqual([]);
  await apiRequestCommand({ ...p, pathOrUrl: "/tasks", fetchImpl });
  expect(fetchImpl).toHaveBeenCalledOnce();
});
