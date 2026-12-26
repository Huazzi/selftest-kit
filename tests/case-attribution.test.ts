import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runBugCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { runStartCommand } from "../src/commands/run.js";
import { loadCaseResultsFile } from "../src/core/case-store.js";

let runDir: string;
let p: { cwd: string; runId: string; round: string; id: string };
const shared = { reason: "任务未发布", next: "发布后核对排序" };
const account = { reason: "缺账号", next: "补账号后复测" };

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-attribution-"));
  runInit({ cwd, blackbox: true });
  const started = runStartCommand({ cwd, slug: "tasks" });
  runDir = started.runDir;
  p = { cwd, runId: started.runId, round: "R1", id: "SC-01" };
});

afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

const saved = () => loadCaseResultsFile(runDir, p.round).cases[0]!;

it("round-trips reason and next alone and preserves existing four-field follow-ups", () => {
  const legacy = { ...account, owner: "测试", done: "可登录" };
  runRecordCaseCommand({ ...p, status: "阻塞", ...legacy });
  runRecordCaseCommand({ ...p, id: "SC-02", status: "阻塞", ...shared });
  expect(loadCaseResultsFile(runDir, p.round).cases.map(c => c.followUp)).toEqual([legacy, shared]);
});

it("keeps an assertion follow-up on its stable ID across a rename without replacing the shared reason", () => {
  runRecordCaseCommand({ ...p, checks: ["排序=blocked", "详情=blocked"], ...shared });
  runRecordCaseCommand({ ...p, forCheck: "@A02", ...account, done: "详情可打开" });
  runRecordCaseCommand({ ...p, renameCheck: "@A02=任务详情" });
  const item = saved();
  expect(item.followUp).toEqual(shared);
  expect(item.checks?.[0]?.followUp).toBeUndefined();
  expect(item.checks?.[1]).toMatchObject({
    id: "A02", text: "任务详情", followUp: { ...account, done: "详情可打开" },
  });
});

it("replaces an independent reason with an active defect and back on the same blocked assertion", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  runRecordCaseCommand({ ...p, plan: "详情;排序" });
  const target = { ...p, forCheck: "@A01" };
  runRecordCaseCommand({ ...target, ...account });
  runRecordCaseCommand({ ...target, checks: ["@A01=blocked"], blockedBy: "bug-01" });
  const blocked = saved().checks![0]!;
  expect(blocked).toMatchObject({ id: "A01", status: "blocked", blockedBy: "BUG-01" });
  expect(blocked.followUp).toBeUndefined();
  runRecordCaseCommand({ ...target, ...shared });
  const updated = saved().checks![0]!;
  expect(updated.followUp).toEqual(shared);
  expect(updated.blockedBy).toBeUndefined();
});

it("previews a changed cause even when the assertion status stays blocked", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  runRecordCaseCommand({ ...p, checks: ["任务详情=blocked"] });
  const target = { ...p, forCheck: "@A01" };
  runRecordCaseCommand({ ...target, blockedBy: "BUG-01" });
  const preview = runRecordCaseCommand({ ...target, ...account, dryRun: true });
  expect(preview.changes).toMatchObject([{ id: "A01", followUp: account }]);
  expect(saved().checks?.[0]?.blockedBy).toBe("BUG-01");
});

it("rejects ambiguous, incomplete or incompatible attribution before saving any assertion changes", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  const { filePath } = runRecordCaseCommand({ ...p, checks: ["详情=blocked", "排序=pending", "筛选=pass"] });
  const before = readFileSync(filePath, "utf8");
  const link = { forCheck: "@A01", blockedBy: "BUG-01" };
  for (const invalid of [
    { reason: "缺账号" }, { next: "补账号" }, { owner: "测试" }, { ...account, next: " " },
    { ...link, ...account }, { blockedBy: "BUG-01" }, { ...link, forCheck: "详情" },
    { ...link, forCheck: "A01" }, { ...link, forCheck: "@A99" }, { ...link, forCheck: "@A02" },
    { ...link, checks: ["@A01=pass"] }, { ...account, forCheck: "@A03" },
    { ...link, checks: ["@A02=blocked"] }, { ...link, checks: ["@A01=blocked", "@A02=fail"] },
    { ...account, forCheck: "@A01", checks: ["新断言=blocked"] },
  ]) {
    expect(() => runRecordCaseCommand({ ...p, ...invalid }), JSON.stringify(invalid)).toThrow();
    expect(readFileSync(filePath, "utf8")).toBe(before);
  }
});

it("only accepts an active structured defect from this round, even if the report still lists it", () => {
  const { filePath } = runRecordCaseCommand({ ...p, plan: "详情" });
  const link = { ...p, checks: ["@A01=blocked"], forCheck: "@A01", blockedBy: "BUG-01" };
  const defect = { ...p, id: "BUG-01", title: "任务无法打开" };
  const before = readFileSync(filePath, "utf8");
  writeFileSync(join(runDir, "report-R1.md"), "## 2. 缺陷\n### [BUG-01] 任务无法打开\n");
  expect(() => runRecordCaseCommand(link)).toThrow(/blocked-by/);
  for (const status of ["fixed", "wontfix"]) {
    runBugCommand({ ...defect, status });
    expect(() => runRecordCaseCommand(link)).toThrow(/blocked-by/);
  }
  const path = join(runDir, "defects-R1.json");
  const otherRound = { round: "R2", updatedAt: "2026-12-25", defects: [{ id: "BUG-01", title: defect.title }] };
  writeFileSync(path, JSON.stringify(otherRound));
  expect(() => runRecordCaseCommand(link)).toThrow(/blocked-by/);
  expect(readFileSync(filePath, "utf8")).toBe(before);
  for (const status of ["open", "reopened", "not_retested"]) {
    runBugCommand({ ...defect, status });
    runRecordCaseCommand(link);
    expect(saved().checks![0]?.blockedBy).toBe("BUG-01");
  }
});

it("R16 clears resolved attribution on the selected branch and keeps its sibling intact", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  runRecordCaseCommand({ ...p, checks: ["打开=fail", "下载=blocked", "排序=blocked"] });
  runRecordCaseCommand({ ...p, forCheck: "@A02", blockedBy: "BUG-01" });
  runRecordCaseCommand({ ...p, forCheck: "@A03", ...account });
  const before = saved();
  runRecordCaseCommand({ ...p, checks: ["@A03=pass"] });
  const after = saved();
  expect(after.checks!.slice(0, 2)).toEqual(before.checks!.slice(0, 2));
  expect(after.checks![2]?.followUp).toBeUndefined();
  runRecordCaseCommand({ ...p, checks: ["@A02=fail"] });
  expect(saved().checks![1]?.blockedBy).toBeUndefined();
});

it("returning to pending drops the defect link but preserves a pending branch's independent reason", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  runRecordCaseCommand({ ...p, checks: ["详情=blocked", "排序=blocked"] });
  runRecordCaseCommand({ ...p, forCheck: "@A01", blockedBy: "BUG-01" });
  runRecordCaseCommand({ ...p, forCheck: "@A02", ...account });
  runRecordCaseCommand({ ...p, checks: ["@A01=pending", "@A02=pending"] });
  const checks = saved().checks!;
  expect(checks[0]?.blockedBy).toBeUndefined();
  expect(checks[1]?.followUp).toEqual(account);
});

it("retires a shared follow-up when its last applicable branch closes, even with other blockers", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "任务无法打开" });
  runRecordCaseCommand({ ...p, checks: ["排序=blocked", "筛选=pending", "详情=blocked", "下载=blocked"], ...shared });
  runRecordCaseCommand({ ...p, forCheck: "@A03", ...account });
  runRecordCaseCommand({ ...p, forCheck: "@A04", blockedBy: "BUG-01" });
  runRecordCaseCommand({ ...p, checks: ["@A01=pass"] });
  expect(saved().followUp).toEqual(shared);
  runRecordCaseCommand({ ...p, checks: ["@A02=fail"] });
  const item = saved();
  expect(item.followUp).toBeUndefined();
  expect(item.checks![2]?.followUp).toEqual(account);
  expect(item.checks![3]?.blockedBy).toBe("BUG-01");
});

it("rejects a defect ID with conflicting active and closed records in either order", () => {
  const { filePath } = runRecordCaseCommand({ ...p, checks: ["详情=blocked"] });
  const before = readFileSync(filePath, "utf8");
  const active = { id: "BUG-01", title: "任务无法打开", status: "open" };
  const closed = { ...active, id: "bug-01", status: "fixed" };
  for (const defects of [[active, closed], [closed, active]]) {
    writeFileSync(join(runDir, "defects-R1.json"), JSON.stringify({ round: "R1", updatedAt: "2026-12-25", defects }));
    expect(() => runRecordCaseCommand({ ...p, forCheck: "@A01", blockedBy: "BUG-01" })).toThrow(/blocked-by/);
    expect(readFileSync(filePath, "utf8")).toBe(before);
  }
});
