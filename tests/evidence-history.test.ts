import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { reviewRoundCommand } from "../src/commands/review.js";
import { runStartCommand } from "../src/commands/run.js";
import { caseResultsFilePath, loadCaseResultsFile } from "../src/core/case-store.js";

let dir: string;
let p: { cwd: string; runId: string; round: string; id: string };
const saved = () => loadCaseResultsFile(dir, p.round).cases[0]!.checks!;
const raw = () => readFileSync(caseResultsFilePath(dir, p.round), "utf8");
const record = (options: Partial<Parameters<typeof runRecordCaseCommand>[0]>) =>
  runRecordCaseCommand({ ...p, ...options });

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-history-"));
  runInit({ cwd, blackbox: true });
  const { runId, runDir } = runStartCommand({ cwd, slug: "tasks" });
  dir = runDir;
  p = { cwd, runId, round: "R1", id: "SC-01" };
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

it("R19 allows planning, renaming, reordering and adding explicit rules without an audit reason", () => {
  record({ bindings: ["提交=REQ-01"], requirements: ["提交=page"] });
  record({ checks: ["@A01=blocked"], requirements: ["@A01=http"] });
  record({ checks: ["@A01=pass"], requirements: ["@A01=page:before,page:after"] });
  record({ renameCheck: "@A01=确认提交" });
  record({ requirements: ["确认提交=page:after,page:before"] });
  record({ requirements: ["@A01=page:before,http,page:after,role:student"] });
  const [check] = saved();
  expect(check).toMatchObject({ id: "A01", text: "确认提交", status: "pass", everDecided: true,
    requirements: ["page:before", "http", "page:after", "role:student"] });
  expect(check?.requirementHistory).toBeUndefined();
});

it("R19 protects previously decided checks after failed verification or a return to pending", () => {
  const rules = "http,role:student,path:/tasks,request:r1,action:a1,page:before,page:after,json:data,db:结果";
  record({ checks: ["提交=fail", "详情=pass"], requirements: ["提交=" + rules, "详情=page"] });
  const sibling = saved()[1];
  const edit = { renameCheck: "@A01=提交前后" };
  expect(() => record({ ...edit, checks: ["@A01=pending"], requirements: ["提交前后=page"] }))
    .toThrow(/binding-reason/);
  record({ ...edit, checks: ["@A01=pending"] });
  expect(saved()[0]).toMatchObject({ id: "A01", status: "pending", everDecided: true });
  const before = raw();
  for (const replacement of ["page", rules.replace("before", "initial"), rules.replace("结果", "回读"),
    ...rules.split(",").slice(1).map(rule => rules.replace("," + rule, ""))]) {
    expect(() => record({ requirements: ["@A01=" + replacement], bindingReason: " " }))
      .toThrow(/binding-reason/);
  }
  expect(raw()).toBe(before);
  const reason = "清单已确认只需提交后截图";
  record({ requirements: ["@A01=page:after"], bindingReason: reason });
  expect(saved()[0]).toMatchObject({ status: "pending", requirementHistory: [
    { at: expect.any(String), before: rules.split(","), after: ["page:after"], reason },
  ] });
  expect(saved()[1]).toEqual(sibling);
});

it("R19 records the implicit file rule, previews without saving and rechecks the original evidence", () => {
  mkdirSync(join(dir, "evidence/R1"), { recursive: true });
  writeFileSync(join(dir, "evidence/R1/status.json"), JSON.stringify({
    id: "req-1", method: "DELETE", path: "/item", status: 204, bodyStatus: "unavailable",
  }));
  const first = record({ checks: ["删除=pass"], evidence: ["status.json"] });
  expect(first.assertionCoverage?.passed).toBe(0);
  const old = raw();
  const revision = reviewRoundCommand(p).factsRevision;
  const requirements = ["@A01=http"];
  expect(() => record({ requirements })).toThrow(/binding-reason/);
  const reason = "删除成功返回 204，无响应正文";
  const change = { requirements, bindingReason: reason };
  const preview = record({ ...change, dryRun: true });
  expect(preview.changes).toMatchObject([{ id: "A01", requirementCorrection: {
    before: ["file"], after: ["http"], reason,
  } }]);
  expect(preview.item.checks?.[0]?.requirementHistory).toMatchObject([
    { before: ["file"], after: ["http"], reason },
  ]);
  expect(preview.assertionCoverage?.passed).toBe(0);
  expect(raw()).toBe(old);
  expect(reviewRoundCommand(p).factsRevision).toBe(revision);
  expect(record(change).assertionCoverage?.passed).toBe(1);
  expect(reviewRoundCommand(p).factsRevision).not.toBe(revision);
  const later = record({ requirements: ["@A01=page"], bindingReason: "改核对删除后的页面" });
  expect(later.assertionCoverage?.passed).toBe(0);
  expect(saved()[0]?.requirementHistory).toMatchObject([
    { before: ["file"], after: ["http"], reason },
    { before: ["http"], after: ["page"] },
  ]);
});

it("R19 separates REQ corrections from evidence corrections across assertions and validates the entire edit", () => {
  record({ checks: ["提交=pass", "回读=fail"], reqs: "REQ-01", requirements: ["提交=page:after", "回读=db:结果"] });
  const original = raw();
  const change = { requirements: ["@A01=page"], bindingReason: "仅复核最终页面" };
  for (const invalid of [
    { ...change, bindings: ["@A02=REQ-02"] }, { ...change, rebind: "@A01", reqs: "REQ-03" },
    { bindingReason: "无对应操作" }, { ...change, requirements: ["@A01=page", "@A02="] },
    { ...change, requirements: ["@A01=page", "提交=http"] }, { ...change, requirements: ["@A01=role:student"] },
    { checks: ["@A01=pass"], evidence: ["   "] },
  ]) expect(() => record(invalid), JSON.stringify(invalid)).toThrow();
  expect(raw()).toBe(original);
  record({ bindings: ["@A01=REQ-02"], bindingReason: "任务属于第二项" });
  record(change);
  record({ rebind: "@A01", reqs: "REQ-03", bindingReason: "按复核结果重新归属" });
  expect(saved()[0]).toMatchObject({
    bindingHistory: [{ before: ["REQ-01"], after: ["REQ-02"] }, { before: ["REQ-02"], after: ["REQ-03"] }],
    requirementHistory: [{ before: ["page:after"], after: ["page"], reason: change.bindingReason }],
  });
});

it("R19 recognizes legacy pass and fail records on edit without rewriting them on read", () => {
  const legacy = JSON.stringify({ cases: [{ id: p.id, status: "失败", checks: [
    { text: "提交", status: "pass" }, { id: "A07", text: "回读", status: "fail", requirements: ["page:after"] },
  ] }] });
  writeFileSync(caseResultsFilePath(dir, p.round), legacy);
  expect(saved()[0]?.everDecided).toBeUndefined();
  expect(() => record({ requirements: ["提交=http"] })).toThrow(/binding-reason/);
  expect(() => record({ requirements: ["@A07=page"] })).toThrow(/binding-reason/);
  expect(raw()).toBe(legacy);
  record({ checks: ["提交=pending", "@A07=pending"] });
  expect(saved()).toMatchObject([{ id: "A01", everDecided: true }, { id: "A07", everDecided: true }]);
  expect(() => record({ requirements: ["@A01=page"] })).toThrow(/binding-reason/);
  expect(() => record({ requirements: ["@A07=page"] })).toThrow(/binding-reason/);
});

it("R19 matches a stable ID before legacy text and records each corrected assertion independently", () => {
  const checks = [
    { text: "回读", status: "pending" },
    { id: "A07", text: "回读", status: "fail", requirements: ["page:after"] },
    { id: "A02", text: "提交", status: "pass", requirements: ["http", "role:student"] },
  ];
  writeFileSync(caseResultsFilePath(dir, p.round), JSON.stringify({ cases: [{ id: p.id, status: "失败", checks }] }));
  expect(() => record({ requirements: ["@A07=page"] })).toThrow(/binding-reason/);
  record({ requirements: ["@A02=http", "@A07=page"], bindingReason: "清单改为核对状态和页面" });
  const [legacy, readback, submit] = saved();
  expect(legacy?.requirementHistory).toBeUndefined();
  expect(readback?.requirementHistory).toMatchObject([{ before: ["page:after"], after: ["page"] }]);
  expect(submit?.requirementHistory).toMatchObject([{ before: ["http", "role:student"], after: ["http"] }]);
});
