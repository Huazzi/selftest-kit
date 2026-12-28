import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runStartCommand } from "../src/commands/run.js";
import { caseResultsFilePath } from "../src/core/case-store.js";

let dir: string;
let p: { cwd: string; runId: string; round: string; id: string };
const record = (options: Partial<Parameters<typeof runRecordCaseCommand>[0]>) =>
  runRecordCaseCommand({ ...p, ...options });
const files = () => ["case-results-R1.json", "report-R1.md", "details-R1.md", "run.json", "delivery-R1.json"]
  .map(name => join(dir, name)).map(path => existsSync(path) ? readFileSync(path, "utf8") : undefined);

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-bind-"));
  runInit({ cwd, blackbox: true });
  const { runId, runDir } = runStartCommand({ cwd, slug: "tasks" });
  dir = runDir;
  p = { cwd, runId, round: "R1", id: "SC-25" };
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

it("Q01 rejects every ambiguous shortcut before touching a result or report, including mixed edits", () => {
  const reqs = "req-19、REQ-19，REQ-28";
  for (const change of [{ plan: "日期;打卡" }, { checks: ["日期=fail", "打卡=pass"] },
    { plan: "日期;日期", checks: ["日期=fail", "打卡=pass"] }]) {
    expect(() => record({ ...change, reqs })).toThrow(/SC-25.*日期.*打卡.*--bind/);
  }
  expect(existsSync(caseResultsFilePath(dir, p.round))).toBe(false);
  record({ bindings: ["日期=REQ-19,REQ-28", "打卡=REQ-28"] });
  reportRenderCommand({ ...p, write: true, force: true });
  const before = files();
  expect(() => record({ plan: "日期", checks: ["@a01=fail", "@A02=pass"], reqs, summary: "作废" }))
    .toThrow(/SC-25.*A01.*A02.*--bind/);
  expect(() => record({ bindings: ["日期=REQ-28", "@a01=REQ-19"], bindingReason: "作废" })).toThrow();
  expect(files()).toEqual(before);
});

it("Q01 accepts one-to-many, many-to-one and explicit shared sets after resolving target identity", () => {
  const one = record({ plan: "日期;日期", checks: ["日期=fail", "@a01=fail"], reqs: "req-19,REQ-19 REQ-28" });
  expect(one.item.checks).toMatchObject([{ id: "A01", reqs: ["REQ-19", "REQ-28"], status: "fail" }]);
  const many = record({ plan: "打卡;统计", checks: ["打卡=pass"], reqs: "req-28，REQ-28" });
  expect(many.item.checks?.slice(1).map(c => c.reqs)).toEqual([["REQ-28"], ["REQ-28"]]);
  record({ bindings: ["布局=REQ-19,req-28", "位置=REQ-28,REQ-19"] });
  const update = record({ checks: ["@A04=fail", "@a05=pass"], reqs: "REQ-28,REQ-19" });
  expect(update.item.checks?.slice(3)).toMatchObject([
    { status: "fail", reqs: ["REQ-19", "REQ-28"] }, { status: "pass", reqs: ["REQ-28", "REQ-19"] },
  ]);
  expect(update.item.checks?.some(c => c.bindingHistory)).toBe(false);
});

it("Q02 prevents silent expansion and accepts the first binding before a decision, including the deciding edit", () => {
  record({ plan: "首页;打卡;发音;布局" });
  record({ bindings: ["@A01=REQ-19"] });
  record({ checks: ["@a02=pass"], reqs: "REQ-28" });
  record({ checks: ["@A03=blocked"] });
  record({ plan: "发音", reqs: "REQ-22" });
  record({ checks: ["@A04=fail"] });
  record({ checks: ["@A04=pending"] });
  const before = files();
  for (const change of [{ plan: "首页", reqs: "REQ-22" }, { checks: ["@A02=pass"], reqs: "REQ-22" },
    { checks: ["@A04=pass"], reqs: "REQ-22" }, { bindings: ["@A04=REQ-22"] }]) {
    expect(() => record(change)).toThrow(/binding-reason/);
  }
  expect(files()).toEqual(before);
  const fixed = record({ bindings: ["@A04=REQ-19"], bindingReason: "布局属于首页" });
  expect(fixed.item.checks?.map(c => c.reqs)).toEqual([["REQ-19"], ["REQ-28"], ["REQ-22"], ["REQ-19"]]);
  expect(fixed.item.checks?.[3]?.bindingHistory).toMatchObject([{ before: [], after: ["REQ-19"] }]);
});

it("Q02 previews exact changes, keeps IDs and evidence, and never rewrites a repeated correction", () => {
  record({ bindings: ["日期=REQ-19,REQ-28", "打卡=REQ-28"], requirements: ["日期=page"] });
  record({ checks: ["日期=fail", "打卡=pass"], evidence: ["首页.png"] });
  const renamed = record({ renameCheck: "@A01=北京时间" });
  const before = files();
  const correction = { bindings: ["@a01=req-19", "打卡=REQ-28"], bindingReason: "日期只影响首页" };
  const preview = record({ ...correction, dryRun: true });
  expect(preview.changes).toMatchObject([{ id: "A01", text: "北京时间", before: ["REQ-19", "REQ-28"], after: ["REQ-19"] }]);
  expect(preview.rederivedReqs).toEqual(["REQ-28"]);
  expect(preview.item.verifiedReqs).toEqual(["REQ-28"]);
  expect(files()).toEqual(before);
  const updated = record(correction);
  expect(updated.item.checks?.[0]).toMatchObject({ id: "A01", status: "fail", requirements: ["page"],
    evidence: renamed.item.checks?.[0]?.evidence, bindingHistory: [{ reason: correction.bindingReason }] });
  expect(updated.item.checks?.[1]).toEqual(renamed.item.checks?.[1]);
  const after = files();
  for (const repeat of [correction, { rebind: "@a01", reqs: "REQ-19", bindingReason: "重复" },
    { checks: ["@a01=fail"], reqs: "REQ-19" }]) {
    expect(record(repeat).changes).toEqual([]);
    expect(files()).toEqual(after);
  }
  const cleared = record({ rebind: "@A01", reqs: "-", bindingReason: "待确认归属" });
  expect(cleared.item.checks?.[0]).toMatchObject({ status: "fail", reqs: [] });
  expect(cleared.item.checks?.[0]?.bindingHistory).toHaveLength(2);
  expect(cleared.item.status).toBe("失败");
});

it("Q05 preserves manual adjudications across metadata edits and recalculates only the changed set", () => {
  record({ checks: ["首页=fail"], reqs: "REQ-19,REQ-28", status: "partial",
    failedReqs: "REQ-19", partialReqs: "REQ-28", passedReqs: "REQ-22" });
  for (const edit of [{ title: "新标题" }, { summary: "补充材料", evidence: ["首页.png"] },
    { checks: ["@A01=fail"], evidence: ["证据.png"] }]) {
    const res = record(edit);
    expect(res.rederivedReqs).toEqual([]);
    expect(res.item).toMatchObject({ status: "部分覆盖", verifiedReqs: ["REQ-22"], failedReqs: ["REQ-19"], partialReqs: ["REQ-28"] });
  }
  const corrected = record({ bindings: ["@A01=REQ-19"], bindingReason: "按首页校正" });
  expect(corrected.rederivedReqs).toEqual(["REQ-28"]);
  expect(corrected.item).toMatchObject({ status: "部分覆盖", verifiedReqs: ["REQ-22"], failedReqs: ["REQ-19"], partialReqs: [] });
  const manual = record({ failedReqs: "REQ-19" });
  expect(manual.item.verifiedReqs).toBeUndefined();
  expect(manual.item.partialReqs).toBeUndefined();
});

it("Q05 protects an unbound legacy failure and normalizes old REQ sets when comparing membership", () => {
  writeFileSync(caseResultsFilePath(dir, p.round), JSON.stringify({ cases: [{ id: p.id, status: "失败",
    checks: [{ text: "日期", status: "fail" }, { id: "A03", text: "打卡", status: "pass", reqs: ["req-28", "REQ-28"] }] }] }));
  const before = files();
  expect(() => record({ checks: ["日期=pass"], reqs: "REQ-19" })).toThrow(/binding-reason/);
  expect(record({ checks: ["日期=fail", "@a03=pass"] }).changes).toEqual([]);
  expect(record({ bindings: ["@a03=REQ-28"] }).changes).toEqual([]);
  expect(files()).toEqual(before);
});
