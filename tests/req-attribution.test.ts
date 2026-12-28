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
