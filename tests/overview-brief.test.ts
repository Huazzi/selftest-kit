import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exportOverviewCommand, runBugCommand, runVerdictCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { runAmendCommand, runStartCommand } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";
import { buildOverviewExport } from "../src/core/export-overview.js";

let p: { cwd: string; runId: string; round: string };
let runDir: string;
const proof = "evidence/R1/tasks.txt";
const overview = (failOnSafetyError = true) => buildOverviewExport({
  runDir, round: p.round, config: loadConfig(p.cwd).config, failOnSafetyError,
});

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-brief-"));
  runInit({ cwd, blackbox: true });
  const run = runStartCommand({ cwd, slug: "tasks" });
  p = { cwd, runId: run.runId, round: "R1" };
  runDir = run.runDir;
  writeFileSync(join(runDir, proof), "样例列表");
  writeFileSync(join(runDir, "charter.md"), [
    "# 产品验收自测清单：学生任务", "## 需求点", "- REQ-01", "## 场景清单",
    "| 用例 | 场景 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-01 | 学生任务排序 | REQ-01 | PRD §1 | G1 | 核心 | 两项任务 |",
    "| SC-02 | 可选旧版页签 | REQ-01 | PRD §1 | G2 | 条件 | 有旧样本时 |",
  ].join("\n"));
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

it("labels experience suggestions separately in chat and HTML without adding a product failure", () => {
  runRecordCaseCommand({ ...p, id: "SC-01", status: "通过", passedReqs: "REQ-01", evidence: [proof] });
  runBugCommand({ ...p, id: "BUG-01", title: "可增加快捷入口", severity: "P3", impactKind: "advice" });
  const result = overview();
  expect(result.recommendation).toBe("pass");
  for (const text of [result.html, result.textSummary]) {
    expect(text).toContain("本轮核心场景均已验证，未发现产品缺陷。");
    expect(text).toMatch(/体验建议.*可增加快捷入口/);
    expect(text).not.toContain("待修复缺陷");
  }
});

it("Q16 shares only objective blockers and states the round-wide reason once in chat", () => {
  const sc = { ...p, id: "SC-01", reqs: "REQ-01" };
  runRecordCaseCommand({ ...sc, checks: ["排序=pass", "跨页排序=blocked", "私人待测分支=pending"],
    evidence: [proof], reason: "只有一页", next: "等任务超过一页后复核" });
  runRecordCaseCommand({ ...p, id: sc.id, forCheck: "@A03", reason: "PRIVATE_BUDGET", next: "PRIVATE_NEXT" });
  const mixed = overview();
  expect(mixed.pendingCount).toBe(1);
  expect(mixed.verdictReason).toBe("本轮未发现产品缺陷，仍有 1 项核心场景验证受阻。");
  expect(mixed.textSummary.match(/验证受阻/g)).toHaveLength(1);
  for (const output of [mixed.textSummary, mixed.html]) {
    expect(output).toContain(mixed.verdictReason);
    expect(output).toContain("跨页排序");
    expect(output).toContain("等任务超过一页后复核");
    expect(output).not.toMatch(/私人待测分支|PRIVATE_|待续测/);
  }
  runRecordCaseCommand({ ...sc, checks: ["@A02=pass"], evidence: [proof] });
  const pending = overview();
  expect(pending).toMatchObject({ recommendation: "conditional", pendingCount: 0,
    verdictReason: "本轮未发现产品缺陷，核心验证尚未完成。" });
  expect(pending.textSummary + pending.html).not.toMatch(/验证受阻|私人待测分支|PRIVATE_|待续测/);
});

it("uses only business fields in HTML and chat, including in the preview", () => {
  runRecordCaseCommand({ ...p, id: "SC-01", reqs: "REQ-01", evidence: [proof],
    checks: ["按时间排序=fail", "跨页排序=blocked"], reason: "缺少第二页任务", next: "发布更多任务再核对翻页",
    summary: "PRIVATE_MATRIX", owner: "PRIVATE_OWNER" });
  runRecordCaseCommand({ ...p, id: "SC-02", status: "未执行", summary: "PRIVATE_OPTIONAL" });
  runBugCommand({ ...p, id: "BUG-01", title: "旧任务排在首位", severity: "P1", cases: "SC-01",
    impact: "学生会漏看新任务", steps: ["切换到本周", "打开任务列表"], expected: "新任务排在首位",
    actual: "上周任务排在首位", acceptance: ["新任务始终在前"], codeHint: "PRIVATE_CODE_HINT",
    codeFiles: ["src/PRIVATE_SOURCE.ts"], dataNote: "PRIVATE_NOTE", prdRef: "PRIVATE_PRD" });
  runBugCommand({ ...p, id: "BUG-02", title: "已解决的问题", status: "fixed", severity: "P2" });
  runVerdictCommand({ ...p, recommendation: "block", headline: "PRIVATE_VERDICT", reasons: ["PRIVATE_REASON"] });
  runAmendCommand({ ...p, conclusion: "不建议提测", note: "PRIVATE_AMEND", remainingRisks: ["PRIVATE_REVIEW"] });
  writeFileSync(join(runDir, "report-R1.md"), [
    "## 1. 结论摘要", "| 轮次 | 备注 |", "| --- | --- |", "| R1 | PRIVATE_CROSS_ROUND |",
    "## 2. 待处理问题", "### 环境与执行可信度", "PRIVATE_ENV", "## 5. 清理", "PRIVATE_CLEANUP",
  ].join("\n"));
  const preview = overview(false);
  const result = overview();
  expect(result).toMatchObject({ recommendation: "block", defectCount: 1, pendingCount: 1 });
  expect(preview.html).toBe(result.html);
  expect(preview.textSummary).toBe(result.textSummary);
  for (const output of [result.html, result.textSummary]) {
    expect(output).toContain("不建议提测");
    expect(output).toContain("BUG-01");
    expect(output).toContain("学生会漏看新任务");
    expect(output).toContain("跨页排序");
    expect(output).toContain("缺少第二页任务");
    expect(output).toContain("发布更多任务再核对翻页");
    expect(output).toContain(result.delivery.revision.slice(0, 12));
    expect(output).not.toMatch(/PRIVATE_|BUG-02|未执行|部分覆盖|覆盖矩阵|需求完整验证|核心场景闭环|matrixDisclosure|源码排查/);
  }
  expect(result.html).toContain("切换到本周");
  expect(result.html).toContain("新任务始终在前");
  expect(result.textSummary).not.toContain("切换到本周");
  expect(preview.verdictReason).not.toContain("PRIVATE_");
});

it("keeps a blocked branch with the active defect and omits empty risk sections", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "详情入口被遮挡", severity: "P2", cases: "SC-01" });
  runRecordCaseCommand({ ...p, id: "SC-01", reqs: "REQ-01", checks: ["时间排序=pass", "详情可见=blocked"], evidence: [proof] });
  runRecordCaseCommand({ ...p, id: "SC-01", forCheck: "@A02", blockedBy: "BUG-01" });
  const result = overview();
  expect(result).toMatchObject({ recommendation: "conditional", defectCount: 1, pendingCount: 0 });
  for (const output of [result.html, result.textSummary]) {
    expect(output).toContain("有条件提测");
    expect(output).toMatch(/复测.*详情可见/);
    expect(output).not.toMatch(/项核心验证受阻|待补验证/);
  }
});

it("shows a concise verified scope only when backed by passing observations", () => {
  const draft = overview();
  expect(draft.html + draft.textSummary).not.toMatch(/已验证范围|未发现异常/);
  runRecordCaseCommand({ ...p, id: "SC-01", passedReqs: "REQ-01", status: "通过", evidence: [proof],
    summary: "PRIVATE_OBSERVATION" });
  const result = overview();
  expect(result.verifiedScope).toContain("学生任务排序");
  for (const output of [result.html, result.textSummary]) {
    expect(output).toContain("学生任务排序");
    expect(output).not.toMatch(/可选旧版页签|PRIVATE_|发现的问题|核心验证受阻|覆盖率/);
  }
});

it("filters operational notes even when mixed with user-facing fields", () => {
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["排序=pass", "预览详情=blocked"], reqs: "REQ-01",
    evidence: [proof], reason: "缺少权限。清理脚本为 cleanup-R1.sql", next: "授权后查看详情。DELETE FROM account WHERE id=35" });
  runBugCommand({ ...p, id: "BUG-01", title: "按钮间距不一致", severity: "P3",
    impact: "手机上显示拥挤。审阅人：PRIVATE_REVIEWER", steps: ["打开列表", "检查 step-log-R1.jsonl"],
    acceptance: ["间距保持一致", "内部备注：PRIVATE_DATA"], actual: "SELECT id FROM PRIVATE_TABLE" });
  const result = overview();
  for (const output of [result.html, result.textSummary]) {
    expect(output).toContain("手机上显示拥挤");
    expect(output).toContain("缺少权限");
    expect(output).toContain("授权后查看详情");
    expect(output).not.toMatch(/清理|cleanup-|\.sql|DELETE FROM|SELECT id|审阅人|PRIVATE_|step-log|内部备注/);
  }
});

it("blocks fake image evidence and does not copy credentials into a failed preview", () => {
  const image = "evidence/R1/page.png";
  writeFileSync(join(runDir, image), "DELETE FROM demo");
  runBugCommand({ ...p, id: "BUG-01", title: "图片错位", severity: "P1", evidence: ["截图=" + image] });
  expect(() => overview()).toThrow(/外发安全门禁/);
  expect(overview(false).html).toBe("");
  const withoutShots = buildOverviewExport({ runDir, round: p.round, config: loadConfig(p.cwd).config, images: "none" });
  expect(withoutShots.imageCount).toBe(0);
  expect(exportOverviewCommand({ ...p, format: "text" }).textSummary).toBe(withoutShots.textSummary);
  runBugCommand({ ...p, id: "BUG-01", title: "password=PRIVATE_PASSWORD" });
  const preview = overview(false);
  expect(preview.safety.findings.length).toBeGreaterThan(0);
  expect(preview.verdictReason + preview.html + preview.textSummary).not.toContain("PRIVATE_PASSWORD");
});

it("checks the final plain text as well as input when removing markup", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "按钮间距", severity: "P2", actual: "密码 **password**=PRIVATE_PASSWORD" });
  expect(() => overview()).toThrow(/外发安全门禁/);
  expect(overview(false).textSummary).toBe("");
});

it("strips local paths, multi-line SQL and standalone diagnostics from business fields", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "入口遮挡", severity: "P2",
    actual: "文件在/Users/private/PRIVATE_PATH", impact: "SELECT\nPRIVATE_FIELDS\nFROM tasks",
    steps: ["点击首页入口", "查看 run.json", "诊断信息：PRIVATE_LOG"] });
  const result = overview();
  expect(result.html).toContain("点击首页入口");
  expect(result.html + result.textSummary).not.toMatch(/PRIVATE_|run\.json|SELECT|FROM tasks|\/Users/);
});
