import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { charterLintCommand } from "../src/commands/charter.js";
import { exportOverviewCommand, runBugCommand, runVerdictCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runAmendCommand, runStartCommand } from "../src/commands/run.js";
import { createUiServer } from "../src/ui-server/server.js";
import { reviewCore } from "../src/core/core-coverage.js";
import { readRoundDecision } from "../src/core/round-decision.js";
import { loadRunFile } from "../src/core/run-store.js";

let cwd: string;
let runDir: string;
let params: { cwd: string; runId: string; round: string };
let server: ReturnType<typeof createUiServer>;
let api: string;

beforeEach(async () => {
  cwd = mkdtempSync(join(tmpdir(), "selftest-decision-"));
  runInit({ cwd, blackbox: true });
  const started = runStartCommand({ cwd, slug: "task-list" });
  runDir = started.runDir;
  params = { cwd, runId: started.runId, round: "R1" };
  server = createUiServer({ cwd });
  api = (await server.start(0)).url + "/api/runs";
});

afterEach(async () => {
  await server.close();
  rmSync(cwd, { recursive: true, force: true });
});

function planList(withDetail = false) {
  writeFileSync(join(runDir, "charter.md"), [
    "# 产品验收自测清单：任务列表",
    "## 需求点",
    "| 编号 | 需求要点 |",
    "| --- | --- |",
    "| REQ-01 | 两项均可见 |",
    ...(withDetail ? ["| REQ-02 | 可查看详情 |"] : []),
    "## 场景清单",
    "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01 | FUNC | PRD §1 | G1 | 核心 | 学生已有两项 |",
    ...(withDetail ? ["| SC-02 | REQ-02 | VIEW | PRD §2 | G1 | 核心 | 学生有详情权限 |"] : []),
  ].join("\n"));
  expect(charterLintCommand(params).errors).toEqual([]);
  mkdirSync(join(runDir, "evidence", "R1"), { recursive: true });
}

function recordList(actual: 1 | 2) {
  const path = `evidence/R1/list-${actual}.json`;
  writeFileSync(join(runDir, path), JSON.stringify({ expected: 2, actual }));
  runRecordCaseCommand({
    ...params, id: "SC-01", source: "PRD §1", evidence: [`列表=${path}`],
    ...(actual === 2
      ? { status: "通过", passedReqs: "REQ-01", summary: "两项均可见" }
      : { status: "失败", failedReqs: "REQ-01", summary: "只返回一项" }),
  });
}

async function expectDecision(headline: string, recommendation: string) {
  const get = async (suffix: string) => {
    const response = await fetch(api + suffix);
    expect(response.status).toBe(200);
    return response.json();
  };
  type Summary = { uncardedFailures: { caseId: string; observation: string }[]; reviewNote?: string; latestConclusion: string; latestConclusionDetail: string };
  const { runs } = await get("") as { runs: Summary[] };
  const detail = await get(`/${params.runId}?round=R1`) as Summary;
  const { overview } = await get(`/${params.runId}/rounds/R1/export/preview`) as {
    overview: { recommendation: string; verdictHeadline: string; verdictReason: string; textSummary: string };
  };
  const text = exportOverviewCommand({ ...params, format: "text" }).textSummary!;
  const html = readFileSync(exportOverviewCommand({ ...params, format: "html" }).outPath!, "utf8");
  const report = reportRenderCommand(params).reportMarkdown;
  const reason = overview.verdictReason;
  expect(reason.trim()).not.toBe("");
  for (const [surface, result] of Object.entries({ list: runs[0], detail })) {
    expect.soft(result?.latestConclusion, surface).toBe(headline);
    expect.soft(result?.latestConclusionDetail, surface).toContain(reason);
  }
  expect.soft(overview, "share preview").toMatchObject({ recommendation, verdictHeadline: headline, textSummary: text });
  expect.soft(text).toContain(`结论：${headline}（${reason}）`);
  expect.soft(html.match(/class="verdict-label">([^<]*)</)?.[1]).toBe(headline);
  expect.soft(html.match(/class="verdict-reason">([^<]*)</)?.[1]).toBe(reason);
  expect.soft(report).toContain(`**提测建议**：**${headline}**`);
  expect.soft(report).toContain(reason);
  return { text, html, reason, detail, report };
}

function currentDecision() {
  const round = loadRunFile(runDir).rounds[0]!;
  return readRoundDecision({ runDir, round, reportMarkdown: null });
}

it("keeps optional gaps out of the recommendation without losing their shared REQ", () => {
  planList();
  const path = join(runDir, "charter.md");
  writeFileSync(path, readFileSync(path, "utf8") + [
    "", "| SC-02 | REQ-01 | FUNC | PRD §1 | G2 | 条件 | 有旧任务时测 |",
    "| SC-03 | REQ-01 | FUNC | PRD §1 | G3 | 暂缓 | 本轮不测 |",
    "| SC-04 | REQ-01 | FUNC | 待确认 | G4 | 待确认 | 不影响本轮目标 |",
  ].join("\n"));
  recordList(2);
  runRecordCaseCommand({ ...params, id: "SC-02", plan: "历史任务可见", reqs: "REQ-01" });
  expect(reviewCore(runDir, "R1").reqCoverage?.verified?.partialIds).toEqual(["REQ-01"]);
  expect(currentDecision().recommendation).toBe("pass");
  runRecordCaseCommand({ ...params, id: "SC-02", checks: ["@A01=fail"], evidence: ["evidence/R1/list-2.json"] });
  expect(currentDecision().recommendation).toBe("block");
});

it("requires at least one real core result even when optional tests succeeded", () => {
  planList(true);
  const path = join(runDir, "charter.md");
  const original = readFileSync(path, "utf8");
  writeFileSync(path, original.replace("核心", "条件"));
  recordList(2);
  runRecordCaseCommand({ ...params, id: "SC-02", status: "阻塞", summary: "缺权限",
    evidence: ["evidence/R1/list-2.json"] });
  expect(currentDecision().recommendation).toBe("pending");
  writeFileSync(path, original.replaceAll("核心", "条件"));
  expect(currentDecision().recommendation).toBe("pending");
  writeFileSync(path, original.replace("SC-02", "SC-01"));
  expect(currentDecision().recommendation).toBe("review");
  rmSync(path);
  expect(currentDecision().recommendation).toBe("pending");
  recordList(1);
  expect(currentDecision().recommendation).toBe("block");
});

it("keeps the independent gaps of a failed case and each missing core case", () => {
  planList(true);
  recordList(1);
  runBugCommand({ ...params, id: "BUG-01", title: "列表漏项", severity: "P3" });
  const step = { ...params, id: "SC-01" };
  runRecordCaseCommand({ ...step, checks: ["列表完整=fail", "点进任务=blocked", "教师筛选=pending"],
    reqs: "REQ-01", evidence: ["evidence/R1/list-1.json"] });
  runRecordCaseCommand({ ...step, forCheck: "@A02", blockedBy: "BUG-01" });
  runRecordCaseCommand({ ...step, forCheck: "@A03", reason: "缺账号", next: "换教师账号复测" });
  const review = reviewCore(runDir, "R1");
  expect(review.coreGaps).toMatchObject([
    { caseId: "SC-01", assertionId: "A02", behavior: "点进任务", blockedBy: "BUG-01" },
    { caseId: "SC-01", assertionId: "A03", behavior: "教师筛选", reason: "缺账号", next: "换教师账号复测" },
    { caseId: "SC-02" },
  ]);
  expect(currentDecision().recommendation).toBe("block");
});

it("folds explicitly blocked branches into the active defect only until it closes", () => {
  planList();
  recordList(2);
  const step = { ...params, id: "SC-01" };
  runBugCommand({ ...params, id: "BUG-01", title: "无法打开任务", severity: "P2" });
  runRecordCaseCommand({ ...step, checks: ["列表=pass", "详情=blocked", "筛选=blocked"], reqs: "REQ-01",
    reason: "缺账号", next: "换教师账号复测", evidence: ["evidence/R1/list-2.json"] });
  runRecordCaseCommand({ ...step, forCheck: "@A02", blockedBy: "BUG-01" });
  expect(currentDecision()).toMatchObject({
    recommendation: "conditional",
    activeDefects: [{ id: "BUG-01", blockedBranches: [{ assertionId: "A02" }] }],
    coreRisks: [{ reason: "缺账号", branches: [{ assertionId: "A03" }] }],
  });
  runRecordCaseCommand({ ...step, checks: ["@A03=pass"], evidence: ["evidence/R1/list-2.json"] });
  const folded = currentDecision();
  expect(folded).toMatchObject({ recommendation: "conditional", coreRisks: [] });
  expect(folded.reason).toContain("BUG-01");
  runBugCommand({ ...params, id: "BUG-01", status: "fixed" });
  expect(currentDecision()).toMatchObject({
    activeDefects: [], recommendation: "conditional",
    coreRisks: [{ reason: expect.stringContaining("BUG-01"), next: expect.stringContaining("详情"),
      branches: [{ assertionId: "A02" }] }],
  });
  runRecordCaseCommand({ ...step, checks: ["@A02=pass"], evidence: ["evidence/R1/list-2.json"] });
  expect(currentDecision()).toMatchObject({ coreRisks: [], recommendation: "pass" });
});

it("keeps a core branch independent when the linked defect is reclassified as advice", () => {
  planList();
  recordList(2);
  const step = { ...params, id: "SC-01" };
  const card = { ...params, id: "BUG-01", title: "任务入口不明显", severity: "P3" };
  runBugCommand(card);
  runRecordCaseCommand({ ...step, checks: ["列表=pass", "详情=blocked"], reqs: "REQ-01",
    evidence: ["evidence/R1/list-2.json"] });
  const link = { ...step, forCheck: "@A02", blockedBy: card.id };
  runRecordCaseCommand(link);
  runBugCommand({ ...card, impactKind: "advice" });
  const report = reportRenderCommand(params);
  expect(report.decision).toMatchObject({
    recommendation: "conditional", activeDefects: [{ id: card.id, blockedBranches: [] }],
    blockedRisks: [], pendingRisks: [{ reason: expect.stringContaining(card.id), branches: [{ assertionId: "A02" }] }],
  });
  expect(report.reportMarkdown).not.toContain("修复后复测受阻分支");
  expect(() => runRecordCaseCommand(link)).toThrow(/--blocked-by.*BUG-01/);
});

it("groups only identical prerequisites and next steps and drops only the recovered branch", () => {
  planList(true);
  const path = join(runDir, "charter.md");
  writeFileSync(path, readFileSync(path, "utf8") +
    "\n| SC-03 | REQ-02 | FUNC | PRD §2 | G1 | 核心 | 旧页可用 |\n" +
    "| SC-04 | REQ-02 | FUNC | PRD §2 | G1 | 核心 | 详情可见 |");
  recordList(2);
  for (const id of ["SC-02", "SC-03", "SC-04"]) {
    runRecordCaseCommand({ ...params, id, status: "阻塞",
      reason: id === "SC-02" ? " 缺账号。" : "缺账号",
      next: id === "SC-04" ? "启用账号 1.2" : "启用账号 1.1" });
  }
  expect(currentDecision()).toMatchObject({
    recommendation: "conditional", coreRisks: [
      { branches: [{ caseId: "SC-02" }, { caseId: "SC-03" }] },
      { branches: [{ caseId: "SC-04" }] },
    ],
  });
  expect(currentDecision().reason.match(/启用账号 1\.1/g)).toHaveLength(1);
  runRecordCaseCommand({ ...params, id: "SC-02", status: "通过", passedReqs: "REQ-02",
    evidence: ["evidence/R1/list-2.json"] });
  expect(currentDecision().coreRisks?.map(r => r.branches.map(b => b.caseId))).toEqual([["SC-03"], ["SC-04"]]);
});

it("distinguishes independent P2/P3 cards from actual failures on all default entry points", () => {
  planList();
  runBugCommand({ ...params, id: "BUG-02", title: "间距", severity: "P2" });
  runBugCommand({ ...params, id: "BUG-03", title: "颜色", severity: "P3" });
  expect(currentDecision().recommendation).toBe("pending");
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "列表已核对" });
  const decision = currentDecision();
  expect(decision.recommendation).toBe("pass");
  expect(decision.conflict).toBeUndefined();
  expect(decision.activeDefects?.map(d => d.id)).toEqual(["BUG-02", "BUG-03"]);
  expect(exportOverviewCommand({ ...params, format: "text" }).textSummary).toContain("结论：建议提测");
  runBugCommand({ ...params, id: "BUG-02", severity: "P1" });
  expect(currentDecision().recommendation).toBe("block");
  runBugCommand({ ...params, id: "BUG-02", status: "fixed" });
  recordList(1);
  expect(currentDecision().recommendation).toBe("block");
});

it("rejects contradictory core REQ results even if an unrelated branch was verified", () => {
  planList(true);
  recordList(2);
  runRecordCaseCommand({ ...params, id: "SC-02", status: "通过", passedReqs: "REQ-01",
    evidence: ["evidence/R1/list-2.json"] });
  expect(currentDecision().recommendation).toBe("review");
  runRecordCaseCommand({ ...params, id: "SC-02", evidence: ["evidence/R1/missing.json"] });
  expect(currentDecision().recommendation).toBe("review");
});

it("does not revive a deleted blocker from the last rendered report", () => {
  planList();
  recordList(2);
  runBugCommand({ ...params, id: "BUG-01", title: "无法打开任务", severity: "P1" });
  const step = { ...params, id: "SC-01" };
  runRecordCaseCommand({ ...step, checks: ["列表=pass", "详情=blocked"], reqs: "REQ-01",
    evidence: ["evidence/R1/list-2.json"] });
  runRecordCaseCommand({ ...step, forCheck: "@A02", blockedBy: "BUG-01" });
  const reportMarkdown = reportRenderCommand(params).reportMarkdown;
  const round = loadRunFile(runDir).rounds[0]!;
  const decide = () => readRoundDecision({ runDir, round, reportMarkdown });
  const file = join(runDir, "defects-R1.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...original, defects: [] }));
  expect(decide()).toMatchObject({ recommendation: "conditional", activeDefects: [],
    coreRisks: [{ reason: expect.stringContaining("BUG-01") }] });
  writeFileSync(file, JSON.stringify({ ...original, round: "R2" }));
  expect(decide().recommendation).toBe("review");
});

it("does not count another round's proof as a simple core observation", () => {
  planList(true);
  mkdirSync(join(runDir, "evidence/R2"));
  writeFileSync(join(runDir, "evidence/R2/old.txt"), "上一轮列表");
  runRecordCaseCommand({ ...params, id: "SC-02", status: "通过", passedReqs: "REQ-02",
    evidence: ["evidence/R2/old.txt"] });
  expect(currentDecision().recommendation).toBe("pending");
  recordList(2);
  expect(currentDecision()).toMatchObject({ recommendation: "conditional",
    coreRisks: [{ branches: [{ caseId: "SC-02" }] }] });
});

it("names only evidenced core behavior and caps the scope at three examples", () => {
  planList(true);
  const charter = join(runDir, "charter.md");
  writeFileSync(charter, readFileSync(charter, "utf8")
    .replace("用例 | 对应", "用例 | 业务场景 | 对应")
    .replace("| --- | --- | --- | --- | --- | --- | --- |", "| --- | --- | --- | --- | --- | --- | --- | --- |")
    .replace("SC-01 | REQ", "SC-01 | 学生任务列表 | REQ")
    .replace("SC-02 | REQ", "SC-02 | 打开并提交任务详情 | REQ"));
  expect(currentDecision().verifiedScope).toBeUndefined();
  recordList(2);
  const proof = ["evidence/R1/list-2.json"];
  runRecordCaseCommand({ ...params, id: "SC-02", reqs: "REQ-02", evidence: proof,
    checks: ["切换、刷新、回读=pass", "详情标题可见=pass", "提交=blocked", "返回键=pass", "按钮可用=pass"] });
  runRecordCaseCommand({ ...params, id: "SC-03", evidence: proof, checks: ["未计划探索=pass"] });
  const scope = currentDecision().verifiedScope!;
  expect(scope).toContain("学生任务列表");
  expect(scope).toContain("详情标题可见");
  expect(scope).not.toMatch(/提交|未计划探索|按钮可用/);
  expect(scope.split("、").length).toBeLessThanOrEqual(3);
  writeFileSync(join(runDir, proof[0]!), "");
  expect(currentDecision().verifiedScope).toBeUndefined();
});

it("separates a business reason from private verdict notes and retains a failed observation", () => {
  planList();
  recordList(1);
  runVerdictCommand({ ...params, recommendation: "block", headline: "仅内部可见的解释" });
  expect(currentDecision().businessReason).toContain("本轮存在实测失败，待核对缺陷总数。");
  expect(currentDecision().verifiedScope).toBeUndefined();
  runBugCommand({ ...params, id: "BUG-01", severity: "P1", cases: "SC-01", title: "任务遗漏", impact: "学生会错过新任务" });
  const result = currentDecision();
  expect(result.businessReason).toBe("本轮发现 1 个待修复缺陷，其中 P1 1 个。");
  expect(result.businessReason).not.toMatch(/内部|REQ-|学生会错过新任务|BUG-/);
  expect(result.reason).toContain("仅内部可见的解释");
});

it("keeps a new round undecided on every surface, including a direct export", async () => {
  const { text, html } = await expectDecision("待判定", "pending");
  expect(text + html).not.toContain("核心业务场景均已验证通过");
});

it("blocks a failed core case before a defect card or report exists", async () => {
  planList();
  recordList(1);
  const { text, html, detail, report } = await expectDecision("不建议提测", "block");
  expect(detail.uncardedFailures).toMatchObject([{ caseId: "SC-01", observation: "只返回一项" }]);
  expect(report).toContain("只返回一项");
  expect(text + html).not.toContain("只返回一项");
  expect(text).toContain("本轮存在实测失败，待核对缺陷总数。");
  expect(reviewCore(runDir, "R1").matrix.counts.fail).toBe(1);
  expect(text + html).not.toMatch(/未发现(?:已证实.*的)?产品缺陷|核心业务场景均已验证通过/);
});

it("shows extra review conditions internally without forwarding private notes", async () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "conditional", headline: "仅限第一批班级", reasons: ["班级范围经值班人确认"] });
  const { report, detail, html, text } = await expectDecision("有条件提测", "conditional");
  expect(detail.reviewNote).toContain("仅限第一批班级");
  expect(report).toContain("仅限第一批班级");
  expect(html + text).not.toMatch(/仅限第一批班级|值班人/);
});

it("recomputes after a pass turns into a failure without rewriting the old report", async () => {
  planList();
  recordList(2);
  reportRenderCommand({ ...params, write: true });
  const pass = await expectDecision("建议提测", "pass");
  expect(pass.html).toContain("本轮核心场景均已验证，未发现产品缺陷。");
  recordList(1);
  const { text } = await expectDecision("不建议提测", "block");
  expect(text).not.toContain("<请用");
});

it("keeps a blocked core item visible alongside a valid pass", async () => {
  planList(true);
  recordList(2);
  runRecordCaseCommand({
    ...params, id: "SC-02", source: "PRD §2", status: "阻塞", summary: "缺少详情权限",
    reason: "缺少权限", owner: "测试", next: "获取权限后查看详情", done: "详情可见",
  });
  const { text } = await expectDecision("有条件提测", "conditional");
  expect(text).not.toContain("核心场景闭环");
  expect(reviewCore(runDir, "R1").coreCoverage).toMatchObject({ passed: 1, total: 2 });
  expect(text).toContain("1 项核心场景验证受阻");
  expect(text).toContain("获取权限后查看详情");
});

it("blocks an active P1 despite a stale pass and retains an amendment through forced rendering", async () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "初测列表两项均可见" });
  const initial = reportRenderCommand({ ...params, write: true });
  runBugCommand({
    ...params, id: "BUG-01", severity: "P1", side: "backend", cases: "SC-01",
    reqs: "REQ-01", title: "列表漏项", expected: "两项", actual: "一项",
  });
  const conflict = await expectDecision("不建议提测", "block");
  expect.soft(conflict.reason).toBe("本轮发现 1 个待修复缺陷，其中 P1 1 个。");
  expect.soft(currentDecision().conflict).toContain("复核");

  recordList(1);
  const note = "复查列表发现漏项";
  runAmendCommand({ ...params, conclusion: "不建议提测", note });
  const amendedReport = readFileSync(initial.reportPath, "utf8");
  expect(amendedReport).toContain(note);
  expect(amendedReport).toContain("初测列表两项均可见");
  const amended = await expectDecision("不建议提测", "block");
  expect.soft(amended.reason).not.toContain(note);
  expect.soft(currentDecision().reason).toContain(note);
  reportRenderCommand({ ...params, write: true, force: true });
  const report = readFileSync(initial.reportPath, "utf8");
  expect.soft(report).toContain("AMD-01");
  expect.soft(report).toContain(note);
  expect.soft(report).not.toContain("暂无后续更正");
  const { text, html } = await expectDecision("不建议提测", "block");
  expect(text + html).not.toContain(note);
  expect(text + html).toContain("列表漏项");
});

it("rejects conflicting release advice at strict verification, not an accurately reported failure", () => {
  planList();
  recordList(1);
  runBugCommand({ ...params, id: "BUG-01", title: "列表漏项", severity: "P1", cases: "SC-01" });
  runVerdictCommand({ ...params, recommendation: "pass", headline: "两项可见" });
  cleanupGenCommand(params);
  const initial = reportRenderCommand({ ...params, write: true });
  writeFileSync(initial.detailsPath, initial.detailsMarkdown.replace(/<按需补充[^>]+>/g, "合成数据，未连接业务系统。"));
  const verify = () => evidenceVerifyCommand({ ...params, requireActions: true });
  expect(evidenceVerifyCommand(params).ok).toBe(true);
  const conflict = verify();
  expect(conflict.gates.report.issues.join()).toMatch(/冲突.*复核/);
  expect(conflict.ok).toBe(false);

  runAmendCommand({ ...params, conclusion: "不建议提测", note: "确认漏项" });
  expect(verify().ok).toBe(true);
  const refreshed = reportRenderCommand({ ...params, write: true, force: true });
  expect(verify().ok).toBe(true);
  writeFileSync(refreshed.reportPath, refreshed.reportMarkdown.replace("**当前最新结论**：**不建议提测**", "**当前最新结论**：**建议提测**"));
  expect(verify().ok).toBe(false);
});

it("does not approve a historical matrix by inferring a verdict from silence", async () => {
  planList();
  writeFileSync(join(runDir, "proof.txt"), "two items");
  const reportPath = join(runDir, "report-R1.md");
  const matrix = [
    "## 1. 覆盖矩阵", "| 用例 | 结果 | 证据 |", "| --- | --- | --- |",
    "| SC-01 | 通过 | [列表](proof.txt) |",
  ].join("\n");
  writeFileSync(reportPath, matrix);
  await expectDecision("待人工复核", "review");
  writeFileSync(reportPath, "- 结论：可提测\n\n" + matrix);
  await expectDecision("可提测", "pass");
  writeFileSync(join(runDir, "proof.txt"), "");
  await expectDecision("待判定", "pending");
});

it("respects a deferral or an unclear amendment even when all cases pass", async () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "都可见" });
  for (const conclusion of ["待判定", "待人工复核", "等产品确认"]) {
    runAmendCommand({ ...params, conclusion, note: "范围可能有变" });
    if (conclusion === "待判定") await expectDecision("待判定", "pending");
    else await expectDecision("待人工复核", "review");
  }
});

it("keeps a new failure even if a longer legacy matrix contains only passes", async () => {
  planList();
  writeFileSync(join(runDir, "proof.txt"), "observations");
  writeFileSync(join(runDir, "report-R1.md"), [
    "- 结论：可提测", "## 1. 覆盖矩阵", "| 用例 | 结果 | 证据 |", "| --- | --- | --- |",
    "| SC-01 | 通过 | [列表](proof.txt) |", "| API-01 | 通过 | [准备](proof.txt) |",
  ].join("\n"));
  runRecordCaseCommand({
    ...params, id: "SC-01", status: "失败", failedReqs: "REQ-01", evidence: ["复测=proof.txt"],
  });
  const { text } = await expectDecision("不建议提测", "block");
  expect(text).toContain("本轮存在实测失败，待核对缺陷总数。");
  expect(reviewCore(runDir, "R1").matrix.counts.fail).toBe(1);
});

it("flags a stale generated report after a verdict change without overwriting notes", async () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "初测可见" });
  cleanupGenCommand(params);
  const initial = reportRenderCommand({ ...params, write: true });
  writeFileSync(initial.detailsPath, initial.detailsMarkdown.replace(/<按需补充[^>]+>/g, "本地合成样本"));
  const verify = () => evidenceVerifyCommand({ ...params, requireActions: true });
  expect(verify().ok).toBe(true);
  const note = "复查发现权限问题";
  runVerdictCommand({ ...params, recommendation: "block", headline: note });
  const saved = readFileSync(initial.reportPath, "utf8");
  expect.soft(saved).toContain("**当前最新结论**：**不建议提测**");
  expect.soft(saved).toContain("正文待刷新");
  expect.soft(saved).toContain("初测可见");
  expect(verify().ok).toBe(false);
  const rendered = reportRenderCommand({ ...params, write: true, force: true });
  expect(rendered.reportMarkdown).not.toContain("正文待刷新");
  expect(verify().ok).toBe(true);
  writeFileSync(rendered.reportPath, rendered.reportMarkdown.replace("**不建议提测**", "建议提测，已覆核"));
  expect(verify().ok).toBe(false);
});

it("keeps manually written risk notes and the historical explanation after amendment", () => {
  planList();
  recordList(2);
  const first = reportRenderCommand({ ...params, write: true });
  writeFileSync(first.reportPath, [
    first.reportMarkdown,
    "<!-- selftest:narrative:verdict:start -->", "初测时任务均可见", "<!-- selftest:narrative:verdict:end -->",
    "<!-- selftest:narrative:defects:start -->", "### 环境与执行可信度\n切换账号耗时较长", "<!-- selftest:narrative:defects:end -->",
  ].join("\n"));
  runAmendCommand({ ...params, conclusion: "不建议提测", note: "需要补充测试" });
  const second = reportRenderCommand({ ...params, write: true, force: true });
  expect(second.reportMarkdown).toContain("初测时任务均可见");
  expect(second.reportMarkdown).toContain("切换账号耗时较长");
  expect(second.reportMarkdown).toContain("**提测建议**：**不建议提测**");
  expect(second.reportMarkdown).not.toContain("**提测建议**：**建议提测**");
});

it("checks the effective amendment in older status blocks without requiring a new timestamp format", () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "初测可见" });
  cleanupGenCommand(params);
  const initial = reportRenderCommand({ ...params, write: true });
  writeFileSync(initial.detailsPath, initial.detailsMarkdown.replace(/<按需补充[^>]+>/g, "本地合成样本"));
  runAmendCommand({ ...params, conclusion: "不建议提测", note: "需对齐环境" });
  const old = readFileSync(initial.reportPath, "utf8")
    .replace("更正时间", "更新时间").replace(/^> - \*\*判定依据\*\*.*\n/m, "");
  writeFileSync(initial.reportPath, old);
  const verify = () => evidenceVerifyCommand({ ...params, requireActions: true });
  expect(verify().ok).toBe(true);
  writeFileSync(initial.reportPath, old.replace("AMD-01", "AMD-00"));
  expect(verify().ok).toBe(false);
});

it("does not lose failed requirements when another core case passes the same REQ", async () => {
  planList(true);
  const path = join(runDir, "charter.md");
  writeFileSync(path, readFileSync(path, "utf8").replace("| REQ-02 | 可查看详情 |\n", "")
    .replace("SC-02 | REQ-02", "SC-02 | REQ-01"));
  recordList(1);
  runRecordCaseCommand({ ...params, id: "SC-02", checks: ["详情显示正确=pass"], reqs: "REQ-01",
    evidence: ["详情=evidence/R1/list-1.json"] });
  const { text, reason } = await expectDecision("不建议提测", "block");
  expect(text).not.toContain("需求完整验证");
  expect(reason).toContain("失败");
  expect(currentDecision().failedCaseIds).toEqual(["SC-01"]);
  expect(reviewCore(runDir, "R1").reqCoverage?.verified?.failedIds).toEqual(["REQ-01"]);
});

it("ignores fixed and accepted defects and rechecks the on-disk proof before each decision", async () => {
  planList();
  recordList(2);
  runBugCommand({ ...params, id: "BUG-01", title: "旧权限缺陷", severity: "P1", status: "fixed" });
  runBugCommand({ ...params, id: "BUG-02", title: "已接受风险", severity: "P0", status: "wontfix" });
  await expectDecision("建议提测", "pass");
  runBugCommand({ ...params, id: "BUG-01", status: "reopened" });
  runBugCommand({ ...params, id: "BUG-02", status: "not_retested" });
  const { reason } = await expectDecision("不建议提测", "block");
  expect(reason).toBe("本轮发现 2 个待处理缺陷，其中 P0 1 个、P1 1 个。");
  expect(currentDecision().activeDefects.map(d => d.id)).toEqual(["BUG-02", "BUG-01"]);
  runBugCommand({ ...params, id: "BUG-01", status: "fixed" });
  runBugCommand({ ...params, id: "BUG-02", status: "fixed" });
  writeFileSync(join(runDir, "evidence/R1/list-2.json"), "");
  await expectDecision("待判定", "pending");
});

it("does not treat a failed assertion on a manually passed row as clean evidence", async () => {
  planList();
  recordList(2);
  runRecordCaseCommand({ ...params, id: "SC-01", status: "通过", checks: ["刷新前列表完整=fail"], reqs: "REQ-01" });
  const { reason } = await expectDecision("不建议提测", "block");
  expect(reason).toContain("失败");
  expect(currentDecision().conflict).toMatch(/SC-01.*冲突/);
});

it("does not fall back to a previous passing report when the structured results become unreadable", () => {
  planList();
  recordList(2);
  runVerdictCommand({ ...params, recommendation: "pass", headline: "初测通过" });
  cleanupGenCommand(params);
  const initial = reportRenderCommand({ ...params, write: true });
  writeFileSync(initial.detailsPath, initial.detailsMarkdown.replace(/<按需补充[^>]+>/g, "合成样本"));
  const ledger = join(runDir, "case-results-R1.json");
  for (const contents of ["{", '{"round":"R1","cases":[]}', null]) {
    if (contents === null) rmSync(ledger);
    else writeFileSync(ledger, contents);
    expect.soft(exportOverviewCommand({ ...params, format: "text" }).textSummary).not.toContain("结论：建议提测");
    expect.soft(evidenceVerifyCommand({ ...params, requireActions: true }).ok).toBe(false);
  }
});

it("rechecks assertion material for workbench and sharing even before a report exists", async () => {
  planList();
  const path = "evidence/R1/list.json";
  const archive = { id: "req-34", path: "/tasks", status: 200, bodyStatus: "available", response: { data: [] } };
  writeFileSync(join(runDir, path), JSON.stringify(archive));
  runRecordCaseCommand({ ...params, id: "SC-01", checks: ["列表可读=pass"], reqs: "REQ-01",
    requirements: ["列表可读=array:data"], evidence: [path] });
  await expectDecision("建议提测", "pass");
  writeFileSync(join(runDir, path), JSON.stringify({ ...archive, bodyStatus: "unavailable", response: { data: ["PRIVATE_BODY"] } }));
  const { text } = await expectDecision("待判定", "pending");
  expect(text).not.toContain("核心场景闭环");
  expect(reviewCore(runDir, "R1").coreCoverage).toMatchObject({ passed: 0, total: 1 });
  const detail = async () => (await fetch(api + "/" + params.runId + "?round=R1")).json();
  const missing = await detail();
  expect(missing).toMatchObject({ coverageCounts: { pass: 0, untested: 1 }, assertionCoverage: {
    supplements: [{ caseId: "SC-01", assertionId: "A01", reason: expect.stringContaining("req-34") }], reviews: [],
  } });
  expect(JSON.stringify(missing)).not.toContain("PRIVATE_BODY");
  writeFileSync(join(runDir, path), JSON.stringify({ ...archive, response: { items: [] } }));
  expect(await detail()).toMatchObject({ assertionCoverage: {
    supplements: [], reviews: [{ assertionId: "A01", next: expect.stringContaining("契约") }],
  } });
});
