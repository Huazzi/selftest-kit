import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { runBugCommand } from "../src/commands/export.js";
import { runStartCommand } from "../src/commands/run.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { reviewCore } from "../src/core/core-coverage.js";

let runDir: string;
let p: { cwd: string; runId: string; round: string; id: string };
const evidence = ["evidence/R1/page.txt"];

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-attribution-"));
  runInit({ cwd, blackbox: true });
  const run = runStartCommand({ cwd, slug: "home" });
  runDir = run.runDir;
  p = { cwd, runId: run.runId, round: "R1", id: "SC-25" };
  mkdirSync(join(runDir, "evidence/R1"), { recursive: true });
  writeFileSync(join(runDir, evidence[0]!), "打卡记录可见，日期未显示");
  writeFileSync(join(runDir, "charter.md"), [
    "# 产品验收自测清单：首页", "## 需求点", "| 编号 | 需求要点 |", "| --- | --- |",
    "| REQ-19 | 首页日期 |", "| REQ-22 | 手动发音 |", "| REQ-28 | 打卡指标 |",
    "## 场景清单", "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-25 | REQ-19、REQ-22、REQ-28 | VIEW | PRD §1 | G1 | 核心 | 已登录 |",
    "| SC-23 | REQ-19、REQ-28 | FUNC | PRD §2 | G2 | 核心 | 已打卡 |",
  ].join("\n"));
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

it("flags only the unsupported portion of an evidenced multi-REQ failure without changing its verdict", () => {
  const record = runRecordCaseCommand({ ...p, checks: ["日期缺失=fail"], reqs: "REQ-19,REQ-22,REQ-28", evidence });
  expect(record.reqCoverage?.warnings).toEqual([]);
  const card = { ...p, id: "BUG-01", title: "日期缺失", cases: p.id };
  runBugCommand(card);
  const review = () => reviewCore(runDir, "R1").reqCoverage!;
  expect(review().warnings).toEqual([]);
  runBugCommand({ ...card, reqs: "REQ-19" });
  expect(review().warnings).toEqual([expect.stringMatching(/SC-25\/A01.*REQ-22、REQ-28/)]);
  expect(review().verified?.failedIds).toEqual(["REQ-19", "REQ-22", "REQ-28"]);
  runBugCommand({ ...card, id: "BUG-02", title: "打卡错误", reqs: "REQ-28" });
  expect(review().warnings).toEqual([expect.stringMatching(/SC-25\/A01.*REQ-22(?!、)/)]);
  runBugCommand({ ...card, id: "BUG-03", title: "发音异常", reqs: "REQ-22" });
  expect(review().warnings).toEqual([]);
  runBugCommand({ ...card, id: "BUG-03", status: "fixed" });
  expect(review().warnings).toHaveLength(1);
  rmSync(join(runDir, evidence[0]!));
  expect(review().warnings).toEqual([]);
  expect(reportRenderCommand(p).decision.recommendation).toBe("block");
});

it("does not let a manual pass or a different scene mask a failed assertion", () => {
  runRecordCaseCommand({ ...p, id: "SC-23", checks: ["另一入口有日期=pass"], reqs: "REQ-19", evidence });
  const record = runRecordCaseCommand({ ...p, checks: ["首页显示日期=fail"], reqs: "REQ-19",
    passedReqs: "REQ-19", evidence });
  expect(record.item.verifiedReqs).toEqual(["REQ-19"]);
  expect(record.reqCoverage?.conflictingCases).toContain("SC-25");
  expect(record.reqCoverage?.validVerified).toMatchObject({ passedIds: [], failedIds: ["REQ-19"] });
  const rendered = reportRenderCommand({ ...p, write: true });
  expect(rendered.detailsMarkdown).toContain("有明确结论的需求点 1/3");
  expect(rendered.detailsMarkdown).toMatch(/SC-25 .*\| — \| REQ-19 \| — \|/);
  expect(rendered.decision.recommendation).toBe("block");
  const strict = evidenceVerifyCommand({ ...p, requireActions: true });
  expect(strict.gates.assertions.issues.join()).toMatch(/SC-25.*REQ-19.*失败/);
  expect(readFileSync(record.filePath, "utf8")).toContain('"verifiedReqs"');
  const empty = runRecordCaseCommand({ ...p, passedReqs: "-" });
  expect(empty.reqCoverage?.validVerified).toMatchObject({ passedIds: [], failedIds: ["REQ-19"] });
  const cleared = runRecordCaseCommand({ ...p, bindings: ["@A01=-"], bindingReason: "只保留已观察的失败" });
  expect(cleared.item.checks?.[0]?.status).toBe("fail");
  expect(reportRenderCommand(p).decision.recommendation).toBe("block");
});

it("flags out-of-scope bindings even if manual results name only planned REQs", () => {
  const result = runRecordCaseCommand({ ...p, checks: ["另一个入口=pass"], reqs: "REQ-99", passedReqs: "REQ-19", evidence });
  expect(result.reqCoverage?.issues.join()).toMatch(/SC-25.*REQ-99/);
});

it("Q15 counts independent defects and keeps the second failure visible until matched", () => {
  runRecordCaseCommand({ ...p, id: "SC-23", checks: ["打卡=fail"], reqs: "REQ-28", evidence });
  runRecordCaseCommand({ ...p, bindings: ["日期=REQ-19", "打卡记录=REQ-28"] });
  runRecordCaseCommand({ ...p, checks: ["@A01=fail", "@A02=fail"], evidence });
  const render = () => reportRenderCommand({ ...p, write: true, force: true }).decision;
  const card = { ...p, id: "BUG-01", title: "打卡漏记", cases: "SC-23,SC-25", reqs: "REQ-28" };
  runBugCommand(card);
  const date = { ...p, id: "BUG-02", title: "日期不见了", reqs: "REQ-19" };
  runBugCommand(date);
  expect(render()).toMatchObject({ failureCount: 2, uncardedFailures: [{ caseId: "SC-25", assertionIds: ["A01"] }],
    businessReason: "本轮存在实测失败，待核对缺陷总数。" });
  const strict = () => evidenceVerifyCommand({ ...p, requireActions: true });
  expect(strict().gates.report.issues.join()).toMatch(/SC-25.*A01/);
  runBugCommand({ ...date, cases: "SC-25", impactKind: "advice" });
  expect(render().uncardedFailures).toHaveLength(1);
  expect(strict().gates.report.missingDefectCards).toBe(true);
  runBugCommand({ ...date, impactKind: "presentation", severity: "P1" });
  const result = render();
  expect(result.businessReason).toBe("本轮发现 2 个待修复缺陷，其中 P1 1 个、P2 1 个。");
  expect(result.activeDefects.map(d => d.id)).toEqual(["BUG-02", "BUG-01"]);
  expect(strict().ok).toBe(true);
  runBugCommand({ ...card, status: "not_retested" });
  expect(render().businessReason).toBe("本轮发现 2 个待处理缺陷，其中 P1 1 个、P2 1 个。");
  runBugCommand({ ...date, impactKind: "advice" });
  expect(render()).toMatchObject({ recommendation: "block", businessReason: "本轮存在阻断提测的问题，待核对缺陷分类。" });
});

it("Q14 uses business impact only for card order and validates both write paths", () => {
  runRecordCaseCommand({ ...p, checks: ["日期=fail"], reqs: "REQ-19", evidence });
  const card = { ...p, title: "日期", cases: "SC-25", reqs: "REQ-19" };
  for (const [i, impactKind] of ["interaction", "outcome", "presentation", undefined, undefined].entries()) {
    runBugCommand({ ...card, id: "BUG-0" + (i + 1), impactKind, severity: i < 3 ? "P2" : "P3" });
  }
  const first = { ...p, id: "BUG-01" };
  const file = join(p.cwd, "card.json");
  const order = () => reportRenderCommand(p).decision.activeDefects.map(d => d.id);
  const expected = "本轮发现 5 个待修复缺陷，其中 P2 3 个、P3 2 个。";
  expect(order()).toEqual(["BUG-02", "BUG-01", "BUG-03", "BUG-04", "BUG-05"]);
  expect(reportRenderCommand(p).decision.businessReason).toBe(expected);
  expect(runBugCommand({ ...first, title: "标题改动" }).defect?.impactKind).toBe("interaction");
  const saved = () => readFileSync(join(runDir, "defects-R1.json"), "utf8");
  const original = saved();
  writeFileSync(file, JSON.stringify({ ...first, title: "日期", impactKind: "oops" }));
  expect(() => runBugCommand({ ...first, impactKind: "oops" })).toThrow(/--impact-kind/);
  expect(() => runBugCommand({ ...p, file })).toThrow(/impactKind/);
  expect(saved()).toBe(original);
  writeFileSync(file, JSON.stringify({ id: "BUG-02", title: "日期", cases: ["SC-25"], reqs: ["REQ-19"] }));
  expect(runBugCommand({ ...p, file }).defect?.impactKind).toBeUndefined();
  expect(order()).toEqual(["BUG-01", "BUG-02", "BUG-03", "BUG-04", "BUG-05"]);
  expect(reportRenderCommand(p).decision.businessReason).toBe(expected);
});

it("uses only verified retest results even if an unrelated branch of the same case is pending", () => {
  const card = { ...p, id: "BUG-01", title: "日期缺失", cases: p.id, reqs: "REQ-19" };
  runRecordCaseCommand({ ...p, id: "SC-23", checks: ["打卡=pass"], reqs: "REQ-28", evidence });
  runRecordCaseCommand({ ...p, bindings: ["日期=REQ-19", "发音=REQ-22"] });
  runRecordCaseCommand({ ...p, checks: ["@A01=fail"], evidence, reason: "尚未实播", next: "录音核对" });
  runBugCommand(card);
  runBugCommand({ ...card, status: "fixed" });
  const render = () => reportRenderCommand(p);
  expect(render().decision.businessReason).toBe("本轮存在实测失败，待核对缺陷总数。");
  runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence });
  expect(render().decision.businessReason).toBe("本轮已发现的缺陷均已修复并复测通过，核心验证尚未完成。");
  runRecordCaseCommand({ ...p, checks: ["@A02=pass"], evidence });
  expect(render().decision.businessReason).toBe("本轮核心场景均已验证，已发现的缺陷均已修复并复测通过。");
  runBugCommand({ ...card, status: "wontfix" });
  expect(render().decision.businessReason).toBe("本轮核心场景均已验证。");
});

it("does not infer a complete retest from a pass and a pending branch of the same REQ", () => {
  runRecordCaseCommand({ ...p, id: "SC-23", status: "阻塞", reason: "缺跨日样例", next: "次日核对打卡" });
  runRecordCaseCommand({ ...p, bindings: ["日期=REQ-19", "刷新后日期=REQ-19"] });
  runRecordCaseCommand({ ...p, checks: ["@A01=fail"], evidence, reason: "未刷新", next: "刷新后核对" });
  const card = { ...p, id: "BUG-01", title: "日期缺失", cases: p.id, reqs: "REQ-19" };
  runBugCommand(card);
  runBugCommand({ ...card, status: "fixed" });
  const proof = ["evidence/R1/retest.txt"];
  writeFileSync(join(runDir, proof[0]!), "首页及刷新后均显示日期");
  runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence: proof });
  expect(reportRenderCommand(p).decision).toMatchObject({
    recommendation: "conditional", businessReason: "本轮仍有 1 项核心场景验证受阻。",
  });
  runRecordCaseCommand({ ...p, checks: ["@A02=pass"], evidence: proof });
  expect(reportRenderCommand(p).decision.businessReason).toBe("本轮已发现的缺陷均已修复并复测通过，仍有 1 项核心场景验证受阻。");
});

it("keeps a standalone suggestion out of both the product count and required fixes", () => {
  runRecordCaseCommand({ ...p, id: "SC-23", checks: ["打卡=pass"], reqs: "REQ-28", evidence });
  runRecordCaseCommand({ ...p, checks: ["日期=pass"], reqs: "REQ-19", evidence });
  runBugCommand({ ...p, id: "BUG-01", cases: p.id, impactKind: "advice", title: "调整字号", severity: "P3" });
  const result = reportRenderCommand(p);
  expect(result.decision.businessReason).toBe("本轮核心场景均已验证，未发现产品缺陷。");
  for (const md of [result.reportMarkdown, result.detailsMarkdown]) {
    expect(md).toContain("体验建议");
    expect(md).not.toContain("待修复");
  }
});

it("does not let a conflicting duplicate ID hide a P1 or authorize a precise count", () => {
  runRecordCaseCommand({ ...p, id: "SC-23", checks: ["打卡=pass"], reqs: "REQ-28", evidence });
  runRecordCaseCommand({ ...p, checks: ["日期=pass"], reqs: "REQ-19", evidence });
  writeFileSync(join(runDir, "defects-R1.json"), JSON.stringify({
    round: p.round, updatedAt: "2026-12-28", defects: [
      { id: "BUG-01", title: "越权", severity: "P1" },
      { id: "bug-01", title: "字号", severity: "P3" },
    ],
  }));
  const result = reportRenderCommand({ ...p, write: true });
  expect(result.decision).toMatchObject({ recommendation: "block", defectSummary: { complete: false } });
  expect(result.decision.activeDefects.map(d => d.severity)).toEqual(["P1"]);
  expect(evidenceVerifyCommand({ ...p, requireActions: true }).gates.report.issues.join()).toMatch(/BUG-01.*重复/);
});
