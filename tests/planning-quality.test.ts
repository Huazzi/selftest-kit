import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runBugCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runResumeCommand, runStartCommand } from "../src/commands/run.js";
import { lintCharterMarkdown } from "../src/core/charter-linter.js";
import { charterReview, confirmCharter } from "../src/core/charter-review.js";
import { loadConfig } from "../src/core/config.js";
import { buildBugsExport } from "../src/core/export-bugs.js";
import { buildOverviewExport } from "../src/core/export-overview.js";

// Use the published template's headers. The choice of representative paths is made by the planner.
const template = readFileSync(new URL("../templates/charter.md.tmpl", import.meta.url), "utf8").split("\n");
function header(firstColumn: string) {
  const i = template.findIndex(line => line.startsWith("| " + firstColumn + " |"));
  if (i < 0) throw new Error("Missing charter table " + firstColumn);
  return template.slice(i, i + 2);
}

function home(full: boolean) {
  return [
    "# 产品验收自测清单：首页", "执行至交付目标 15 分钟", ...header("执行组"),
    full ? "| G1 | 3 | 11 分钟 | 首页与记录 |" : "| G1 | 2 | 8 分钟 | 首页与记录 |",
    "| G2 | 1 | 4 分钟 | 实播 |",
    "## PRD 需求点", ...header("需求点"),
    "| REQ-01 | PRD §1 | 首页进入学习 |", "| REQ-02 | PRD §2 | 最近七日打卡与记录一致 |",
    "| REQ-03 | PRD §3 | 点击后可听发音 |", "| REQ-04 | PRD §4 | 日期显示北京时间 |",
    "## 业务场景用例", ...header("用例"),
    "| SC-01 | 首页进入学习 | REQ-01 | FUNC | 打开当前任务 | PRD §1 | ui | 否 | G1 | 核心 | 学生有任务 | 复用 | 核对任务 |",
    "| SC-02 | 打卡 | REQ-02 | CONS | 日期与记录一致 | PRD §2 | ui | 否 | G1 | 核心 | 已打卡 | 复用 | 比对七日 |",
    "| SC-03 | 手动发音 | REQ-03 | FUNC | 实播可听 | PRD §3 | ui | 否 | G2 | 核心 | 点名必测，缺可听设备 | 复用 | 设备就绪再听 |",
    `| SC-04 | 首页日期 | REQ-04 | VIEW | 北京日期正确 | PRD §4 | ui | 否 | G1 | ${full ? "核心" : "条件"} | 有基准时间 | 复用 | 读日期 |`,
  ].join("\n");
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup(markdown: string) {
  const cwd = mkdtempSync(join(tmpdir(), "kit-plan-"));
  dirs.push(cwd);
  runInit({ cwd, blackbox: true });
  const { runDir, runId } = runStartCommand({ cwd, slug: "plan" });
  writeFileSync(join(runDir, "charter.md"), markdown);
  return { cwd, runDir, runId, round: "R1", config: loadConfig(cwd).config };
}

it("Q06 retains the named listening test without a device and flags the longer full plan", () => {
  const standard = lintCharterMarkdown(home(false));
  const full = lintCharterMarkdown(home(true));
  for (const lint of [standard, full]) {
    expect(lint.ok).toBe(true);
    expect(lint.uncoveredReqs).toEqual([]);
    expect(lint.plan?.coreCases.slice(0, 3)).toMatchObject([
      { id: "SC-01", group: "G1" }, { id: "SC-02", group: "G1" }, { id: "SC-03", group: "G2" },
    ]);
  }
  expect(standard.plan).toMatchObject({ estimatedCoreMin: 12, execWindowMin: 13, conditionalOnlyReqs: ["REQ-04"] });
  expect(standard.warnings).toEqual([]);
  expect(full.plan).toMatchObject({ estimatedCoreMin: 15, coreCasesCount: 4, conditionalOnlyReqs: [] });
  expect(full.warnings.map(w => w.code)).toEqual(["CORE_BUDGET_EXCEEDS_EXEC_WINDOW"]);
});

it("Q07 keeps unfinished core work, blocks on an exploratory failure and detects scope changes", () => {
  const p = setup(home(false));
  const { runDir, round, config } = p;
  const review = () => charterReview(runDir, round, config);
  confirmCharter(runDir, round, config, { revision: review().revision, by: "fixture", note: "标准轮" });
  const evidence = ["evidence/R1/home.txt"];
  writeFileSync(join(runDir, evidence[0]!), "已进入当前任务，七日打卡与记录一致，首页未显示日期");
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["进入当前任务=pass"], reqs: "REQ-01", evidence });
  runRecordCaseCommand({ ...p, id: "SC-02", checks: ["七日打卡一致=pass"], reqs: "REQ-02", evidence });
  runRecordCaseCommand({ ...p, id: "SC-03", plan: "手动发音可听", reqs: "REQ-03",
    reason: "设备就绪时已到收尾时间", next: "下段点击单词听发音" });
  const progress = runResumeCommand(p);
  expect(progress.remainingCases.map(c => c.id)).toEqual(["SC-03"]);
  expect(progress.decision.recommendation).toBe("conditional");
  runRecordCaseCommand({ ...p, id: "SC-04", checks: ["日期可见=fail"], reqs: "REQ-04", evidence });
  expect(reportRenderCommand(p).decision.recommendation).toBe("block");
  writeFileSync(join(runDir, "charter.md"), home(true));
  expect(review().status).toBe("stale");
  expect(() => runResumeCommand(p)).toThrow(/已过期/);
});

it("Q08 preserves a narrowly scoped display fix across the report and export previews", () => {
  const p = setup([
    "# 产品验收自测清单：奖励", "G1 5 分钟", "## PRD 需求点", ...header("需求点"),
    "| REQ-01 | PRD §1 | 规则卡说明手动熟记免奖 |", "| REQ-02 | PRD §2 | 两类训练共享奖励 |",
    "## 业务场景用例", ...header("用例"),
    "| SC-01 | 规则卡 | REQ-01 | VIEW | 免奖说明 | PRD §1 | ui | 否 | G1 | 核心 | 已登录 | 复用 | 读说明 |",
    "| SC-02 | 结算 | REQ-02 | RULE | 只发一次 | PRD §2 | api | 否 | G1 | 核心 | 两类均完成 | 复用 | 查奖励 |",
  ].join("\n"));
  const evidence = ["evidence/R1/rules.txt"];
  writeFileSync(join(p.runDir, evidence[0]!), "规则卡正文：完成初学或复习可以打卡");
  writeFileSync(join(p.runDir, "evidence/R1/award.json"), '{"completed":["learn","review"],"rewards":1}');
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["说明手动熟记免奖=fail"], reqs: "REQ-01", evidence });
  const result = runRecordCaseCommand({ ...p, id: "SC-02", checks: ["共享奖励只发一次=pass"], reqs: "REQ-02",
    evidence: ["evidence/R1/award.json"] });
  expect(result.reqCoverage?.verified).toMatchObject({ passedIds: ["REQ-02"], failedIds: ["REQ-01"] });
  const oldClaim = "展示共享奖励";
  runBugCommand({ ...p, id: "BUG-01", cases: "SC-01,SC-02", reqs: "REQ-01,REQ-02",
    title: "规则卡应" + oldClaim, impact: oldClaim, acceptance: [oldClaim],
    prdRef: "PRD §1、§2", prdExcerpt: oldClaim, expected: oldClaim, actual: "未" + oldClaim });
  const title = "规则卡遗漏免奖说明", impact = "学生可能误以为手动熟记可获奖", fix = "打开规则卡核对手动熟记免奖说明";
  runBugCommand({ ...p, id: "BUG-01", title, impact, acceptance: [fix], cases: "SC-01", reqs: "REQ-01",
    prdRef: "PRD §1", prdExcerpt: "规则卡说明手动熟记免奖", expected: "说明手动熟记免奖",
    actual: "仅说明完成初学或复习可以打卡", steps: ["打开规则卡"], evidence });
  for (const text of [reportRenderCommand(p).reportMarkdown, buildOverviewExport(p).html, buildBugsExport(p).bugsMarkdown]) {
    for (const expected of [title, impact, fix]) expect(text).toContain(expected);
    expect(text).not.toContain(oldClaim);
  }
  expect(buildBugsExport(p).bugsMarkdown).not.toMatch(/REQ-02|SC-02/);
});
