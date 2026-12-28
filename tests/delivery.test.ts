import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { exportBugsCommand, exportOverviewCommand, runBugCommand, runVerdictCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { reviewRoundCommand } from "../src/commands/review.js";
import { runAmendCommand, runStartCommand } from "../src/commands/run.js";
import { syncReportStatusBlock } from "../src/core/report-status.js";
import { loadRunFile, saveRunFile } from "../src/core/run-store.js";
import { parseStructuredReport } from "../src/ui-server/report-parser.js";
import { createUiServer } from "../src/ui-server/server.js";

let p: { cwd: string; runId: string; round: string };
let dir: string;
const file = (name: string) => join(dir, name);
const read = () => reviewRoundCommand(p);
const stamp = () => evidenceVerifyCommand({ ...p, requireActions: true });
const by = { by: "reviewer", note: "已核对业务结果和风险" };
const review = (revision: string) => reviewRoundCommand({ ...p, ...by, revision, gate: "report" });
const approvePlan = () => reviewRoundCommand({ ...p, ...by, revision: read().charter.revision, gate: "charter" });
const proof = "evidence/R1/view.txt";
const receipt = "delivery-R1.json";

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "kit-delivery-"));
  runInit({ cwd, blackbox: true });
  const cfg = join(cwd, "selftest/config.yaml");
  writeFileSync(cfg, readFileSync(cfg, "utf8").replace("detailed_timing: false", "detailed_timing: true"));
  const run = runStartCommand({ cwd, slug: "tasks" });
  p = { cwd, runId: run.runId, round: "R1" };
  dir = run.runDir;
  mkdirSync(file("evidence/R1"), { recursive: true });
  writeFileSync(file("charter.md"), [
    "# 产品验收自测清单：任务列表", "## 需求点", "| 编号 | 需求要点 |", "| --- | --- |",
    "| REQ-01 | 展示任务 |", "## 场景清单",
    "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01 | FUNC | PRD §1 | G1 | 核心 | 学生已有任务 |",
  ].join("\n"));
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

function render(failed = false) {
  writeFileSync(file(proof), "private proof 1");
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["展示任务=" + (failed ? "fail" : "pass")],
    requirements: ["展示任务=page"], reqs: "REQ-01", evidence: [proof] });
  if (failed) runBugCommand({ ...p, id: "BUG-01", title: "未展示任务", severity: "P1", cases: "SC-01" });
  runVerdictCommand({ ...p, recommendation: failed ? "block" : "pass", headline: "已核对展示" });
  cleanupGenCommand(p);
  const r = reportRenderCommand({ ...p, write: true, force: true });
  writeFileSync(r.detailsPath, r.detailsMarkdown.replace(/<按需补充[^>]+>/g, "合成样本"));
  return r;
}

it("separates read-only previews, strict receipts and human review of a blocked release", () => {
  expect(read().status).toBe("draft");
  approvePlan();
  const r = render(true);
  expect(read().status).toBe("draft");
  for (const opts of [{}, { requireActions: true, groupActions: true }, { requireActions: true, reportFile: "report-R1.md" }]) {
    expect(evidenceVerifyCommand({ ...p, ...opts }).ok).toBe(true);
    expect(existsSync(file(receipt))).toBe(false);
  }
  expect(() => review(read().revision)).toThrow();
  const result = stamp();
  expect(result.decision?.recommendation).toBe("block");
  expect(result.delivery).toMatchObject({ status: "verified", reportReview: "unreviewed" });
  const current = read();
  expect(current.revision).toBe(result.delivery.revision);
  expect(review(current.revision).reportReview).toBe("current");
  expect(stamp().delivery.reportReview).toBe("current");
  const exported = exportOverviewCommand({ ...p, format: "text" });
  expect(exported.textSummary).toContain("不建议提测");
  expect(exported.textSummary).not.toMatch(/仅供预览|reviewer|已核对业务结果和风险/);
  const stored = readFileSync(file(receipt), "utf8");
  for (const preview of [exported, exportOverviewCommand({ ...p, dryRun: true }), exportBugsCommand({ ...p, dryRun: true })]) {
    expect(preview.delivery).toEqual({ status: "verified", label: read().label, revision: read().revision, reportReview: "current" });
    expect(JSON.stringify(preview)).not.toMatch(/reviewer|已核对业务结果和风险/);
  }
  expect(stored).not.toContain("private proof");
  expect(stored).toContain(by.by);
  expect(stored).toContain(by.note);
  expect(readFileSync(r.reportPath, "utf8")).toBe(r.reportMarkdown);
});

it("requires current verification and a new review for a prior policy, even with unchanged facts", () => {
  approvePlan();
  render();
  const signed = review(stamp().delivery.revision);
  const old = JSON.parse(readFileSync(file(receipt), "utf8"));
  old.verification.policy = old.reviews[0].policy = "strict-v2";
  writeFileSync(file(receipt), JSON.stringify(old));
  expect(read()).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(exportOverviewCommand({ ...p, format: "text" }).textSummary).toContain("仅供预览");
  expect(() => review(signed.revision)).toThrow();
  evidenceVerifyCommand({ ...p, requireActions: true, groupActions: true });
  expect(readFileSync(file(receipt), "utf8")).toBe(JSON.stringify(old));
  const refreshed = stamp().delivery;
  expect(refreshed).toMatchObject({ status: "verified", reportReview: "stale" });
  expect(review(refreshed.revision).reportReview).toBe("current");
  const saved = JSON.parse(readFileSync(file(receipt), "utf8"));
  expect(saved.verification.policy).toBe("strict-v3");
  expect(saved.reviews).toMatchObject([old.reviews[0], { policy: "strict-v3" }]);
});

it("keeps a confirmed complete core formal despite optional gaps in the same REQ", () => {
  appendFileSync(file("charter.md"), [
    "", "| SC-02 | REQ-01 | VIEW | PRD §1 | G2 | 条件 | 有旧样本时 |",
    "| SC-03 | REQ-01 | VIEW | PRD §1 | G3 | 暂缓 | 排除旧版 |",
    "| SC-04 | REQ-01 | VIEW | 待确认 | G4 | 待确认 | 可选边界 |",
  ].join("\n"));
  approvePlan();
  runRecordCaseCommand({ ...p, id: "SC-02", reqs: "REQ-01", plan: "旧任务", requirements: ["旧任务=page"] });
  runRecordCaseCommand({ ...p, id: "SC-03", status: "未执行" });
  runRecordCaseCommand({ ...p, id: "SC-04", status: "待确认" });
  const output = render();
  const verified = stamp();
  expect(verified.reqCoverage?.verified?.partialIds).toEqual(["REQ-01"]);
  expect(verified.decision?.recommendation).toBe("pass");
  expect(verified.gates.assertions.issues).toEqual([]);
  expect(verified.warnings.join()).not.toMatch(/旧任务.*补采/);
  expect(verified.delivery.status).toBe("verified");
  expect(output.reportMarkdown).not.toMatch(/待补验证|待指定负责人|## 3\. 核心验证受阻/);
});

it("rejects an obsolete generated report until refreshed, without resurrecting its receipt", () => {
  approvePlan();
  const r = render();
  review(stamp().delivery.revision);
  writeFileSync(r.reportPath, r.reportMarkdown.replace("delivery:v3", "delivery:v2"));
  expect(stamp().ok).toBe(false);
  expect(read().reportReview).not.toBe("current");
  render();
  expect(stamp().delivery.reportReview).not.toBe("current");
});

it("keeps a wholly blocked core in draft even with complete explanations", () => {
  approvePlan();
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["列表=blocked"], reqs: "REQ-01",
    reason: "无任务数据", next: "发布后检查列表" });
  cleanupGenCommand(p);
  const r = reportRenderCommand({ ...p, write: true });
  writeFileSync(r.reportPath, r.reportMarkdown.replace(/<请用[^>]+>/g, "无实测"));
  writeFileSync(r.detailsPath, r.detailsMarkdown.replace(/<按需补充[^>]+>/g, "无实测"));
  const checked = stamp();
  expect(checked.decision?.recommendation).toBe("pending");
  expect(checked.gates.report.issues.join()).toContain("核心实测");
  expect(checked.ok).toBe(false);
  expect(() => review(checked.delivery.revision)).toThrow();

  // Even a genuine blocker cannot stand in for having exercised the planned core.
  runBugCommand({ ...p, id: "BUG-01", severity: "P1", title: "入口不可用", cases: "SC-01" });
  const again = reportRenderCommand({ ...p, write: true, force: true });
  expect(again.reportMarkdown).toContain("不建议提测");
  const blocked = stamp();
  expect(blocked.decision?.recommendation).toBe("block");
  expect(blocked.gates.report.issues.join()).toContain("核心实测");
  expect(blocked.delivery.status).toBe("draft");
});

it("keeps a P2-linked branch limited and checks its disclosure even with no separate risk table", () => {
  approvePlan();
  writeFileSync(file(proof), "列表可见，详情入口遮挡");
  runBugCommand({ ...p, id: "BUG-02", title: "入口遮挡", severity: "P2", cases: "SC-01" });
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["列表=pass", "详情=blocked"], reqs: "REQ-01", evidence: [proof] });
  runRecordCaseCommand({ ...p, id: "SC-01", forCheck: "@A02", blockedBy: "BUG-02" });
  runVerdictCommand({ ...p, recommendation: "conditional", headline: "入口恢复后核对详情" });
  cleanupGenCommand(p);
  const r = reportRenderCommand({ ...p, write: true });
  writeFileSync(r.detailsPath, r.detailsMarkdown.replace(/<按需补充[^>]+>/g, "已对照样例"));
  expect(r.reportMarkdown).toContain("修复后复测受阻分支 详情");
  expect(r.reportMarkdown).not.toContain("## 3. 核心验证受阻");
  expect(stamp()).toMatchObject({ ok: true, decision: { recommendation: "conditional" }, delivery: { status: "limited" } });
  writeFileSync(r.reportPath, r.reportMarkdown.replace("修复后复测受阻分支 详情", "已核实"));
  expect(stamp().gates.report.ok).toBe(false);
});

it("rejects a blank or foreign scenario proof in readiness and in REQ coverage", () => {
  approvePlan();
  writeFileSync(file(proof), "   \n");
  runRecordCaseCommand({ ...p, id: "SC-01", status: "通过", summary: "已比对列表", passedReqs: "REQ-01", evidence: [proof] });
  cleanupGenCommand(p);
  reportRenderCommand({ ...p, write: true });
  for (const body of ["   \n", JSON.stringify({ meta: { round: "R2" }, request: {}, response: { status: 200 } })]) {
    writeFileSync(file(proof), body);
    const checked = stamp();
    expect(checked.gates.assertions.ok).toBe(false);
    expect(checked.decision?.recommendation).toBe("pending");
    expect(checked.reqCoverage?.verified).toBeNull();
    expect(checked.coreCoverage?.withoutEvidence).toEqual(["SC-01"]);
  }
});

it("preserves authored observations without copying old generated defect cards into the next report", () => {
  approvePlan();
  const rendered = render(true);
  const oldCard = rendered.detailsMarkdown.split("## 5. 缺陷与复现依据")[1]!.split("\n## ")[0]!;
  const note = "补充观察，晚班账号可打开历史任务";
  appendFileSync(rendered.reportPath,
    "\n<!-- selftest:narrative:defects:start -->\n" + oldCard + "\n" + note + "\n<!-- selftest:narrative:defects:end -->\n");
  for (let i = 0; i < 2; i++) {
    const { reportMarkdown } = reportRenderCommand({ ...p, write: true, force: true });
    expect(reportMarkdown).toContain(note);
    expect(reportMarkdown.match(/### \[BUG-01\]/g)).toHaveLength(1);
    expect(reportMarkdown).not.toContain("严重度 / 状态");
    expect(stamp().ok).toBe(true);
  }
});

it("keeps a high-priority finding in a report-only archive on repeated renders", () => {
  const { reportPath } = render();
  const card = "### [BUG-02] 任务详情\n- **P1 · 待修复**　学生无法通过列表打开详情\n- **实际**　错误页";
  const input = readFileSync(reportPath, "utf8").replace("## 数据清理与附件索引",
    "## 2. 待处理问题（产品视角）\n\n" + card + "\n\n## 数据清理与附件索引");
  writeFileSync(reportPath, input, "utf8");
  for (let i = 0; i < 2; i++) {
    const current = reportRenderCommand({ ...p, write: true, force: true });
    expect(current.decision.recommendation).toBe("block");
    expect(current.reportMarkdown).toContain("学生无法通过列表打开详情");
    expect(current.reportMarkdown.match(/### \[BUG-02\]/g)).toHaveLength(1);
  }
});

it("requires the report to reflect a changed manual condition even when the recommendation is unchanged", () => {
  approvePlan();
  render();
  runVerdictCommand({ ...p, recommendation: "conditional", headline: "试点班可用" });
  const r = reportRenderCommand({ ...p, write: true, force: true });
  expect(stamp().ok).toBe(true);
  runVerdictCommand({ ...p, recommendation: "conditional", headline: "仅限已开通的教师" });
  expect(readFileSync(r.reportPath, "utf8")).toContain("正文待刷新");
  expect(stamp().gates.report.ok).toBe(false);
  expect(reportRenderCommand({ ...p, write: true, force: true }).reportMarkdown).toContain("仅限已开通的教师");
  expect(stamp().ok).toBe(true);
});

it("names an actual failed check before the agent has made a card", () => {
  writeFileSync(file(proof), "error");
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["展示任务=fail"], reqs: "REQ-01", evidence: [proof] });
  const draft = reportRenderCommand({ ...p, write: true });
  expect(draft.reportMarkdown).toMatch(/SC-01.*展示任务/);
  expect(stamp().gates.report.missingDefectCards).toBe(true);
});

it("rejects a stale link on an active defect even when it was never rendered", () => {
  approvePlan();
  render(true);
  const path = file("defects-R1.json");
  const bugs = JSON.parse(readFileSync(path, "utf8"));
  bugs.defects[0].evidence = [{ label: "截图", path: "evidence/R1/gone.png" }];
  writeFileSync(path, JSON.stringify(bugs));
  const checked = stamp();
  expect(checked.gates.files.ok).toBe(true);
  expect(checked.gates.assertions.issues.join()).toMatch(/BUG-01.*gone.png/);
  expect(checked.decision?.recommendation).toBe("block");
  expect(checked.ok).toBe(false);
});

it("cannot cover a failure with another case's card or a non-defect heading", () => {
  approvePlan();
  const r = render(true);
  runBugCommand({ ...p, id: "BUG-01", cases: "SC-02" });
  const unrelated = stamp();
  expect(unrelated.gates.report.missingDefectCards).toBe(true);
  expect(unrelated.gates.report.issues.join()).toContain("SC-01");
  rmSync(file("defects-R1.json"));
  writeFileSync(r.reportPath, r.reportMarkdown.replace("### [BUG-01] 未展示任务", "### 环境问题"));
  expect(stamp().gates.report.missingDefectCards).toBe(true);
});

it("requires a refresh once an independent blocked branch on a failing case has been resolved", () => {
  approvePlan();
  render(true);
  const c = { ...p, id: "SC-01", reqs: "REQ-01", evidence: [proof] };
  runRecordCaseCommand({ ...c, checks: ["可预览=blocked"], reason: "角色 A | 角色 B 无权限", next: "授权后\n核对" });
  const draft = reportRenderCommand({ ...p, write: true, force: true });
  expect(draft.reportMarkdown).toContain("## 3. 核心验证受阻");
  expect(stamp().delivery.status).toBe("limited");
  runRecordCaseCommand({ ...c, checks: ["@A02=pass"] });
  const stale = stamp();
  expect(stale.decision).toMatchObject({ recommendation: "block", coreRisks: [] });
  expect(stale.gates.report.issues.join()).toContain("核心风险");
  expect(stale.ok).toBe(false);
  reportRenderCommand({ ...p, write: true, force: true });
  expect(stamp().delivery.status).toBe("verified");
});

it("keeps operational details off the main page, preserves an observation and omits empty sections", () => {
  approvePlan();
  const r = render();
  expect(r.reportMarkdown).toContain("已验证展示任务，未发现异常");
  expect(r.reportMarkdown).not.toMatch(/## 2\.|## 3\.|REQ-01|覆盖|暂无后续更正|未执行|已闭环|<请用|独立断言|数据库登记/);
  expect(r.reportMarkdown).toContain("[执行明细](details-R1.md)");
  expect(r.reportMarkdown).not.toMatch(/selftest:(?:status|narrative|decision)|\n\n\n/);
  expect(r.reportMarkdown.split("## 1. 结论摘要")[0]).not.toContain("<!--");
  expect(r.detailsMarkdown).not.toMatch(/selftest:narrative|^## [23]\.|\| 表 \| 行数 \|/m);
  expect(r.reportMarkdown).toMatch(/<details>\s*<summary>耗时构成<\/summary>/);
  expect(r.detailsMarkdown).toMatch(/REQ-01[\s\S]*场景统计/);
  expect(r.detailsMarkdown).toContain("独立断言");
  const note = "只观察过到期按钮，未核对截止瞬间";
  appendFileSync(r.detailsPath, "\n<!-- selftest:narrative:ui-view:start -->\n" + note + "\n<!-- selftest:narrative:ui-view:end -->\n");
  const again = reportRenderCommand({ ...p, write: true, force: true });
  expect(again.detailsMarkdown).toContain(note);
  expect(again.detailsMarkdown).toContain("## 3. UI 与页面展示");
  expect(again.detailsMarkdown).not.toContain("## 2. 接口");
  expect(again.reportMarkdown).not.toContain(note);
  expect(again.stats.totalCases).toBe(1);
  expect(stamp().ok).toBe(true);
  appendFileSync(r.detailsPath, "\n<!-- selftest:narrative:ui-view:start -->\n第二次观察\n<!-- selftest:narrative:ui-view:end -->\n");
  const merged = reportRenderCommand({ ...p, write: true, force: true });
  expect(merged.detailsMarkdown).toContain(note + "\n\n第二次观察");
  expect(merged.detailsMarkdown.match(/selftest:narrative:ui-view:start/g)).toHaveLength(1);
  expect(reportRenderCommand(p).detailsMarkdown).toBe(merged.detailsMarkdown);
});

it("hides report controls from parsed content and still checks the decision, version and missing facts", () => {
  approvePlan();
  const r = render(true);
  const marker = "<!-- selftest:delivery:v3 -->";
  expect(r.reportMarkdown.split(marker)).toHaveLength(2);
  expect(r.reportMarkdown.indexOf(marker)).toBeGreaterThan(r.reportMarkdown.indexOf("## 数据清理"));
  const old = r.reportMarkdown.replace(marker, "")
    .replace("## 1. 结论摘要\n\n", "<!-- selftest:status:start -->\n<!-- selftest:status:end -->\n" + marker + "\n\n$&<!-- selftest:decision -->\n")
    .replace("<!-- selftest:timing:start -->", "<!-- selftest:narrative:verdict:start -->\n\n<!-- selftest:narrative:verdict:end -->\n\n$&");
  for (const reportMarkdown of [old, r.reportMarkdown]) {
    const parsed = parseStructuredReport({ reportMarkdown, detailsMarkdown: null, roundName: "R1" });
    expect(parsed.hasStructuredFormat).toBe(true);
    expect(parsed.metaLineMarkdown).toBeNull();
    expect(parsed.statusBlockMarkdown).toBeNull();
    expect(JSON.stringify(parsed)).not.toContain("<!-- selftest:");
    writeFileSync(r.reportPath, reportMarkdown);
    const checked = stamp();
    expect(checked.ok, checked.gates.report.issues.join()).toBe(reportMarkdown !== old);
    if (reportMarkdown === old) expect(checked.gates.report.issues.join()).toContain("重新渲染");
    writeFileSync(r.reportPath, reportMarkdown.replace(/^- \*\*判定依据\*\*：.*$/m, "- **判定依据**：与实际不符"));
    expect(stamp().gates.report.issues.join()).toContain("判定不一致");
    writeFileSync(r.reportPath, reportMarkdown.replace("## 2. 待处理问题", "- **提测建议**：**建议提测**\n\n$&"));
    expect(stamp().gates.report.issues.join()).toContain("判定不一致");
    writeFileSync(r.reportPath, reportMarkdown.replace(marker, ""));
    expect(stamp().gates.report.issues.join()).toContain("重新渲染");
  }
  writeFileSync(r.reportPath, r.reportMarkdown);
  rmSync(file("case-results-R1.json"));
  expect(stamp().ok).toBe(false);
});

it("inserts a stale notice on demand and restores the exact report when the original decision returns", () => {
  approvePlan();
  render();
  const run = loadRunFile(dir);
  run.unregistered.push({ round: "R1", table: "jobs", case: "SC-01", createdBy: "API", reason: "待核对" });
  saveRunFile(dir, run);
  const first = reportRenderCommand({ ...p, write: true, force: true });
  expect(first.reportMarkdown).not.toContain("selftest:status");
  for (let i = 0; i < 2; i++) {
    runVerdictCommand({ ...p, recommendation: "block", headline: "需复核" });
    const stale = readFileSync(first.reportPath, "utf8");
    expect(stale.match(/正文待刷新/g)).toHaveLength(1);
    expect(stale.indexOf("正文待刷新")).toBeGreaterThan(stale.indexOf("禁止执行清理"));
    expect(stamp().ok).toBe(false);
    runVerdictCommand({ ...p, recommendation: "pass", headline: "已核对展示" });
    expect(readFileSync(first.reportPath, "utf8")).toBe(first.reportMarkdown);
    expect(stamp().ok).toBe(true);
  }
});

it("views old empty slots without rewriting or authorizing the old format", () => {
  approvePlan();
  const r = render();
  const old = r.reportMarkdown.replace("<!-- selftest:delivery:v3 -->", "")
    .replace("## 1. 结论摘要\n\n",
      "<!-- selftest:status:start -->\n<!-- selftest:status:end -->\n<!-- selftest:delivery:v3 -->\n\n$&<!-- selftest:decision -->\n")
    .replace("## 数据清理与附件索引",
      "<!-- selftest:narrative:defects:start -->\n\n<!-- selftest:narrative:defects:end -->\n\n$&");
  writeFileSync(r.reportPath, old);
  expect(stamp().gates.report.issues.join()).toContain("重新渲染");
  const previous = read();
  expect(syncReportStatusBlock(dir, loadRunFile(dir).rounds[0]!, "facts").updated).toBe(false);
  const preview = reportRenderCommand(p);
  expect(preview.reportMarkdown).toBe(r.reportMarkdown);
  expect(readFileSync(r.reportPath, "utf8")).toBe(old);
  expect(read()).toEqual(previous);
  reportRenderCommand({ ...p, write: true, force: true });
  expect(read().revision).not.toBe(previous.revision);
  expect(stamp()).toMatchObject({ ok: true, delivery: { reportReview: "unreviewed" } });
});

it("protects the cleanup warning even without generated SQL or after the ledger changes", () => {
  approvePlan();
  render();
  const run = loadRunFile(dir);
  run.unregistered.push({ round: "R1", table: "jobs", case: "SC-01", createdBy: "API", reason: "归属待确认" });
  saveRunFile(dir, run);
  expect(stamp().gates.report.issues.join()).toContain("清理提示");
  const r = reportRenderCommand({ ...p, write: true, force: true });
  expect(r.reportMarkdown.indexOf("禁止执行清理")).toBeGreaterThan(0);
  expect(r.reportMarkdown.indexOf("禁止执行清理")).toBeLessThan(r.reportMarkdown.indexOf("## 1."));
  expect(r.reportMarkdown).not.toContain("归属待确认");
  expect(r.detailsMarkdown).toContain("归属待确认");
  expect(stamp().ok).toBe(true);
});

it("invalidates a changed proof even with the same path, byte count and decision, then requires fresh human review", () => {
  approvePlan();
  render();
  const signed = review(stamp().delivery.revision);
  writeFileSync(file("evidence/R1/ignored.txt"), "other material");
  expect(read().revision).toBe(signed.revision);
  writeFileSync(file(proof), "private proof 2");
  const expired = read();
  expect(expired).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(expired.factsRevision).not.toBe(signed.factsRevision);
  expect(() => review(signed.revision)).toThrow();
  const next = stamp().delivery;
  expect(next.status).toBe("verified");
  expect(next.reportReview).toBe("stale");
  expect(() => review(signed.revision)).toThrow();
  expect(review(next.revision).reportReview).toBe("current");
  expect(JSON.parse(readFileSync(file(receipt), "utf8")).reviews).toHaveLength(2);
  rmSync(file(proof));
  expect(read().status).toBe("stale");
  expect(stamp().ok).toBe(false);
  expect(read().status).not.toBe("verified");
});

it("excludes generated timing and unrelated rounds but catches narrative, nested attachment and timing-block edits", () => {
  approvePlan();
  const r = render();
  appendFileSync(r.detailsPath, "\n[补充](note.md)");
  writeFileSync(file("note.md"), "[截图](evidence/R1/extra.png)");
  writeFileSync(file("evidence/R1/extra.png"), "abc");
  const current = review(stamp().delivery.revision);
  const run = loadRunFile(dir);
  run.rounds.push({ ...run.rounds[0]!, round: "R2" });
  saveRunFile(dir, run);
  expect(read().revision).toBe(current.revision);
  reportRenderCommand({ ...p, timingOnly: true, write: true });
  expect(read()).toMatchObject({ status: "verified", revision: current.revision, reportReview: "current" });
  const body = readFileSync(r.reportPath, "utf8");
  writeFileSync(r.reportPath, body.replace("耗时构成", "耗时构成与未复核结论"));
  expect(read().status).toBe("stale");
  writeFileSync(r.reportPath, body);
  writeFileSync(file("evidence/R1/extra.png"), "xyz");
  expect(read().status).toBe("stale");
  writeFileSync(file("evidence/R1/extra.png"), "abc");
  appendFileSync(r.detailsPath, "\n修正文案");
  expect(read()).toMatchObject({ status: "stale", factsRevision: current.factsRevision, reportReview: "stale" });
  expect(read().reportRevision).not.toBe(current.reportRevision);
  expect(stamp().delivery.reportReview).toBe("stale");
});

it("requires renewed plan approval on scope changes and tracks case, bug and amendment changes independently", () => {
  approvePlan();
  render();
  const original = stamp().delivery;
  appendFileSync(file("charter.md"), "\n## 新增写入范围\n允许新增一条任务");
  expect(read().charter.status).toBe("stale");
  expect(stamp().ok).toBe(false);
  approvePlan();
  expect(read().factsRevision).not.toBe(original.factsRevision);
  const afterPlan = read();
  runRecordCaseCommand({ ...p, id: "SC-01", summary: "已核对新增样例" });
  expect(read().factsRevision).not.toBe(afterPlan.factsRevision);
  const afterCase = read();
  runBugCommand({ ...p, id: "BUG-02", title: "次要问题", severity: "P2" });
  expect(read().factsRevision).not.toBe(afterCase.factsRevision);
  const afterBug = read();
  runAmendCommand({ ...p, conclusion: "有条件提测", note: "补充说明" });
  expect(read().factsRevision).not.toBe(afterBug.factsRevision);
});

it("tracks local links relative to a Markdown alias and addenda shown in the workbench", () => {
  approvePlan();
  const r = render();
  mkdirSync(file("notes"));
  writeFileSync(file("body.md"), "[附件](result.txt)");
  symlinkSync("../body.md", file("notes/alias.md"));
  writeFileSync(file("notes/result.txt"), "abc");
  appendFileSync(r.reportPath, "\n[补证](notes/alias.md)");
  const original = review(stamp().delivery.revision);
  writeFileSync(file("notes/result.txt"), "xyz");
  expect(read().status).toBe("stale");
  writeFileSync(file("notes/result.txt"), "abc");
  expect(read().revision).toBe(original.revision);
  writeFileSync(file("report-R1-scope-addendum.md"), "补充结论");
  expect(read().status).toBe("stale");
});

it("does not upgrade legacy reports or silently accept damaged receipts", () => {
  writeFileSync(file("report-R1.md"), "# 旧报告\n明确结论");
  expect(read().status).toBe("legacy");
  expect(existsSync(file(receipt))).toBe(false);
  render();
  expect(stamp().delivery.status).toBe("limited");
  writeFileSync(file(receipt), "{");
  expect(read().status).toBe("stale");
  expect(() => review(read().revision)).toThrow();
  expect(readFileSync(file(receipt), "utf8")).toBe("{");
});

it("tracks legacy matrix filenames and distinguishes an empty case ledger from no ledger", () => {
  writeFileSync(file("report-R1.md"), [
    "# R1", "## 1. 覆盖矩阵", "| 用例 | 结果 | 检查要点 | 证据 |",
    "| --- | --- | --- | --- |", "| SC-01 | 通过 | 展示任务 | view.txt |",
  ].join("\n"));
  writeFileSync(file(proof), "original");
  const first = read();
  writeFileSync(file(proof), "modified");
  expect(read().factsRevision).not.toBe(first.factsRevision);
  rmSync(file(proof));
  const missing = read();
  writeFileSync(file("case-results-R1.json"), "");
  expect(read().factsRevision).not.toBe(missing.factsRevision);
});

it("fails closed on changed screenshot ownership and corrupt logs without losing the previous review", () => {
  approvePlan();
  render();
  const path = file("step-log-R1.jsonl");
  const step = { ts: new Date().toISOString(), phase: "exec", kind: "ui", action: "screenshot",
    round: "R1", ok: true, durationMs: 2, retry: false, pageCapture: { file: proof, role: "student" } };
  appendFileSync(path, JSON.stringify(step) + "\n");
  const current = review(stamp().delivery.revision);
  const log = readFileSync(path, "utf8");
  writeFileSync(path, log.replace(JSON.stringify(step), JSON.stringify({ ...step, round: "R2" })));
  expect(read().status).toBe("stale");
  writeFileSync(path, log + "{");
  expect(read()).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(stamp().ok).toBe(false);
  writeFileSync(path, log);
  expect(read().revision).toBe(current.revision);
});

it("keeps a reviewed limited report qualified and rejects missing or sensitive reviewer input", () => {
  render();
  const { revision, reason } = stamp().delivery;
  expect(reason).toContain("清单确认");
  for (const note of ["", "password=private"]) {
    expect(() => reviewRoundCommand({ ...p, ...by, gate: "report", revision, note })).toThrow();
  }
  expect(review(revision)).toMatchObject({ status: "limited", reportReview: "current" });
  const text = exportOverviewCommand({ ...p, format: "text" }).textSummary;
  expect(text).toContain("已核证受限版");
  expect(text).not.toContain("仅供预览");
});

it("checks the same revision in workbench list, detail, export preview and review submission", async () => {
  approvePlan();
  const r = render();
  const { revision } = stamp().delivery;
  const server = createUiServer({ cwd: p.cwd });
  const base = (await server.start(0)).url + "/api/runs";
  const one = base + "/" + p.runId;
  const post = (version: string) => fetch(one + "/rounds/R1/review", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gate: "report", revision: version, ...by }) });
  try {
    const list = await (await fetch(base)).json() as { runs: { delivery: { revision: string } }[] };
    expect(list.runs[0]?.delivery.revision).toBe(revision);
    for (const url of [one, one + "/rounds/R1/export/preview"]) {
      expect(await (await fetch(url)).json()).toMatchObject({ delivery: { revision, status: "verified" } });
    }
    const ok = await post(revision);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ delivery: { reportReview: "current" } });
    const old = read().revision;
    appendFileSync(r.reportPath, "\n修订");
    expect((await post(old)).status).toBe(409);
    expect(read().status).toBe("stale");
    appendFileSync(file("step-log-R1.jsonl"), "{");
    expect(await (await fetch(one)).json()).toMatchObject({ delivery: { status: "stale", invalidLog: true } });
  } finally { await server.close(); }
});

it("invalidates review before rendering only when cleanup order changes the actual dependency conflict", () => {
  approvePlan();
  const run = loadRunFile(dir);
  for (const [table, parent] of [["jobs", null], ["members", "jobs:1"], ["notes", null]] as const) {
    run.records.push({ round: p.round, table, parent, id: "1", case: "SC-01", createdBy: "API", marker: null });
  }
  saveRunFile(dir, run);
  const report = render();
  expect(report.reportMarkdown).not.toContain("禁止执行清理");
  const signed = review(stamp().delivery.revision);
  expect(signed.reportReview).toBe("current");
  const cfg = join(p.cwd, "selftest/config.yaml");
  const raw = readFileSync(cfg, "utf8");
  const setOrder = (...order: string[]) => writeFileSync(cfg,
    raw.replace(/^database:$/m, "database:\n  cleanup_table_order: " + JSON.stringify(order)));

  setOrder("notes", "members", "jobs");
  expect(read().revision).toBe(signed.revision);
  setOrder("jobs", "members");
  const expired = read();
  expect(expired).toMatchObject({ status: "stale", reportReview: "stale", factsRevision: signed.factsRevision });
  expect(expired.reportRevision).not.toBe(signed.reportRevision);
  expect(() => exportOverviewCommand({ ...p, format: "text", expectedRevision: signed.revision })).toThrow(/版本已变化/);
  expect(exportOverviewCommand({ ...p, format: "text" }).textSummary).toContain("仅供预览");
  expect(readFileSync(report.reportPath, "utf8")).toBe(report.reportMarkdown);
  setOrder("jobs", "unrelated", "members");
  expect(read().revision).toBe(expired.revision);
});

it("Q17 rejects stale summaries, card edits, duplicates and reordered cards, and missing follow-up actions", () => {
  approvePlan();
  render(true);
  runBugCommand({ ...p, id: "BUG-02", title: "筛选错误", severity: "P2", cases: "SC-01", reqs: "REQ-01",
    impactKind: "outcome", acceptance: ["筛选后可见当前任务"] });
  runRecordCaseCommand({ ...p, id: "SC-01", reqs: "REQ-01", checks: ["筛选=fail", "打印=pending", "删除=blocked"],
    evidence: [proof], reason: "缺删除权限", next: "授权后再测" });
  runRecordCaseCommand({ ...p, id: "SC-01", forCheck: "@A03", reason: "操作时间不足", next: "打印后比对" });
  const { reportMarkdown: main, reportPath, detailsMarkdown: details, detailsPath } =
    reportRenderCommand({ ...p, write: true, force: true });
  expect(main).not.toMatch(/时间不足|打印后比对|待续测/);
  expect(stamp().ok).toBe(true);
  const basis = "本轮发现 2 个待修复缺陷，其中 P1 1 个、P2 1 个。";
  const cards = main.match(/### \[BUG-01\][\s\S]*?(?=\n\n### \[BUG-02\])|### \[BUG-02\][\s\S]*?(?=\n\n## 3\.)/g)!;
  expect(cards).toHaveLength(2);
  for (const changed of [
    main.replace(basis, "P1 缺陷 BUG-01 影响本轮验收"),
    main.replace(basis, basis.replace("2 个", "3 个")),
    main.replace(basis, basis.replace("P2", "P3")),
    main.replace(basis, basis + "\n- 尚有 1 个分支需要续测。"),
    main.replace(cards.join("\n\n"), cards.slice().reverse().join("\n\n")),
    main.replace(cards[0]!, cards[0]! + "\n\n" + cards[0]),
    main.replace("筛选后可见当前任务", "额外要求"),
    main.replace("授权后再测", "随时可测"),
    main + "\n<!-- selftest:delivery:v3 -->\n",
  ]) {
    expect(changed).not.toBe(main);
    writeFileSync(reportPath, changed);
    expect(stamp().gates.report.ok).toBe(false);
  }
  writeFileSync(reportPath, main);
  writeFileSync(detailsPath, details.replace("打印后比对", ""));
  expect(stamp().gates.report.issues.join()).toContain("1.2");
  writeFileSync(detailsPath, details);
  expect(stamp().ok).toBe(true);
});

it("Q19 invalidates a reviewed preview when only impact changes, even if the card keeps its place", () => {
  approvePlan();
  render(true);
  const current = review(stamp().delivery.revision);
  const before = exportOverviewCommand({ ...p, dryRun: true, expectedRevision: current.revision });
  expect(before.delivery.reportReview).toBe("current");
  runBugCommand({ ...p, id: "BUG-01", impactKind: "presentation" });
  expect(read()).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(() => exportOverviewCommand({ ...p, dryRun: true, expectedRevision: current.revision })).toThrow(/版本已变化/);
  expect(stamp().delivery.reportReview).toBe("stale");
});

it("Q12 keeps unnumbered historical observations identifiable only by their original position", () => {
  approvePlan();
  render();
  const path = file("case-results-R1.json");
  const stored = JSON.parse(readFileSync(path, "utf8"));
  const row = stored.cases[0];
  row.status = "部分覆盖";
  row.checks.push({ text: "历史分支", status: "pending" }, { text: "历史分支", status: "pending" });
  row.followUp = { reason: "未开始", next: "继续执行" };
  const original = JSON.stringify(stored);
  writeFileSync(path, original);
  const result = reportRenderCommand(p);
  expect(result.reportMarkdown).not.toMatch(/核心验证受阻|历史分支/);
  expect(result.detailsMarkdown).not.toContain("#3-核心验证受阻");
  expect(result.detailsMarkdown).toContain("SC-01/第 2 条");
  expect(result.detailsMarkdown).toContain("SC-01/第 3 条");
  expect(result.detailsMarkdown).not.toMatch(/A02|A03/);
  expect(readFileSync(path, "utf8")).toBe(original);
});

it("Q17 checks both current summaries after re-rendering an amendment, including a deleted status basis", () => {
  approvePlan();
  render(true);
  runAmendCommand({ ...p, conclusion: "不建议提测", note: "确认无法打开任务" });
  const r = reportRenderCommand({ ...p, write: true, force: true });
  expect(stamp().ok).toBe(true);
  const basis = "本轮发现 1 个待修复缺陷，其中 P1 1 个。";
  expect(r.reportMarkdown.split(basis)).toHaveLength(3);
  writeFileSync(r.reportPath, r.reportMarkdown.replace(/^> - \*\*判定依据\*\*：.*\n/m, "").replace(basis, "本轮没有缺陷。"));
  expect(stamp().gates.report.ok).toBe(false);
});
