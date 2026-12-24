import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { runExecCommand } from "../src/commands/exec.js";
import { runInit } from "../src/commands/init.js";
import { runLogStepCommand, runPaceCommand, runStartCommand } from "../src/commands/run.js";
import { lintCharterMarkdown } from "../src/core/charter-linter.js";
import { coverageText, requirementCoverage } from "../src/core/core-coverage.js";
import { appendStepLog, buildPaceHint, computeRoundPace, readStepLog, summarizeStepLog } from "../src/core/step-log.js";
import { groupPending, resolveCoverageMatrix, splitPrepAndAction } from "../src/ui-server/report-parser.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), "kit-pace-"));
  dirs.push(cwd);
  runInit({ cwd, projectName: "sample", blackbox: true });
  const { runDir, runId } = runStartCommand({ cwd, title: "sample", slug: "sample" });
  return { cwd, runDir, runId, round: "R1" };
}

const step = { round: "R1", phase: "exec" as const, action: "test", ok: true, retry: false };

it("separates plan, core and proven REQs and keeps per-case acceptance in shared recovery", () => {
  const args = setup();
  const save = (name: string, body: string) => writeFileSync(join(args.runDir, name), body);
  save("charter.md", `## PRD 需求点
- REQ-01
- REQ-02
- REQ-03
## 场景
| 用例 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |
| --- | --- | --- | --- | --- |
| SC-1 | REQ-01、REQ-02 | A | 核心 | 教师 |
| SC-2 | REQ-02、REQ-03 | B | 条件 | 学生 |`);
  save("proof.txt", "ok");
  save("report-R1.md", `[明细](details-R1.md)
## 3. 待补验证
| 关联用例 | 原因 | 建议负责人 | 下一步 | 验收标准 |
| --- | --- | --- | --- | --- |
| SC-1 | 无数据 | 测试 | 建任务；执行：上传 | 教师可编辑 |
| SC-2 | 无数据 | 测试 | 建任务；执行：播放 | 学生只读 |
| SC-2 | 无数据 | 管理员 | 建任务 | 新角色就绪 |`);
  const verify = () => evidenceVerifyCommand({ ...args, groupActions: true, requireActions: true });
  const details = `## 1. 完整覆盖矩阵
| 用例 | 结果 | 完整验证REQ | 部分验证REQ | 证据 |
| --- | --- | --- | --- | --- |
| SC-1 | 部分覆盖 | REQ-01 | REQ-02 | [证据](proof.txt) |
| SC-2 | 部分覆盖 | — | REQ-02 | [证据](proof.txt) |`;
  save("details-R1.md", details);
  const result = verify();
  expect(result).toMatchObject({ ok: true, reqCoverage: {
    total: 3, planned: { percent: 100 }, corePlanned: { percent: 66.7 },
    verified: { percent: 33.3, ids: ["REQ-01"], partialIds: ["REQ-02"] },
  }, groupedActions: { before: 3, after: 2 } });
  const preview = result.groupedActions!.markdownTable;
  expect(preview).toContain("SC-1 教师可编辑；SC-2 学生只读");
  expect(preview).toContain("建任务；SC-1 上传；SC-2 播放");
  for (const invalid of [details.replace("REQ-01", "REQ-03"), details.replace("部分覆盖", "阻塞"), details.replace("proof.txt", "missing.txt")]) {
    save("details-R1.md", invalid);
    expect(verify()).toMatchObject({ ok: false, reqCoverage: { verified: null } });
  }
  save("details-R1.md", details.replace("完整验证REQ", "旧").replace("部分验证REQ", "旧"));
  expect(verify().reqCoverage?.verified).toBeNull();
  save("case-results-R1.json", JSON.stringify({ cases: [
    { id: "SC-1", status: "fail", verifiedReqs: ["REQ-02"], evidence: ["evidence/R1/result.json"] },
  ] }));
  save("evidence/R1/result.json", "{}");
  expect(verify().reqCoverage?.verified?.ids).toEqual(["REQ-02"]);
});

it("deduplicates overlapping external waits against wall-clock execution budget", () => {
  const args = setup();
  const at = (sec: number) => new Date(Date.UTC(2020, 0, 1, 0, 0, sec)).toISOString();
  appendStepLog(args.runDir, { ...step, ts: at(10), kind: "cmd", action: "start", durationMs: 0 });
  appendStepLog(args.runDir, { ...step, ts: at(10), kind: "api", durationMs: 30000 });
  // Two overlapping 10s external waits: [12,22] and [15,25] -> merged union is [12,25] = 13s!
  for (const sec of [22, 25]) {
    appendStepLog(args.runDir, { ...step, ts: at(sec), kind: "cmd", action: "external", durationMs: 10000 });
  }
  const entries = readStepLog(args.runDir, args.round);
  expect(computeRoundPace(entries, { live: false })).toMatchObject({
    rawElapsedSec: 30, externalWaitSec: 13, elapsedSec: 17,
  });
  expect(summarizeStepLog(entries)).toMatchObject({ apiDurationSec: 30, uiStepsTotal: 0 });
});

it("merges concurrent commands using API start and UI end timestamps; separates external activity", () => {
  const data = summarizeStepLog([
    { ...step, ts: "2026-01-01T00:00:10Z", durationMs: 10000 },
    { ...step, ts: "2026-01-01T00:00:05Z", durationMs: 8000, kind: "api" },
    { ...step, ts: "2026-01-01T00:02:20Z", durationMs: 7000, kind: "cmd", action: "db" },
  ]);
  expect(data.timeline).toMatchObject({
    spanSec: 140, recordedSec: 20, unaccountedSec: 120,
    gapsOver120Count: 1, gapsOver120Sec: 120, activitySec: { db: 7 },
  });
  expect(data.uiStepsTotal).toBe(1);
  expect(data.apiStepsTotal).toBe(1);
});

it("does not charge pre-gate waits against the live execution target or restart on resume", () => {
  const args = setup();
  for (const [minutes, action] of [[75, "db"], [13, "start"], [1, "start"]] as const) {
    appendStepLog(args.runDir, { ...step, action, kind: "cmd", durationMs: 0,
      ts: new Date(Date.now() - minutes * 60000).toISOString() });
  }
  expect(runPaceCommand({ ...args, targetMin: 15 }).action).toBe("report");
  expect(runPaceCommand({ ...args, targetMin: 30 }).action).toBe("continue");
});

it("separates core groups from mapping and rejects a pending oracle planned as core", () => {
  const md = `## PRD 需求点
- REQ-01
- REQ-02
## 业务场景
| 用例 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |
| --- | --- | --- | --- | --- | --- |
| SC-01 | REQ-01 | PRD §1 | G1 | 核心 | 教师 |
| SC-02 | REQ-01 | PRD §1 | G1 | 核心 | 学生 |
| SC-03 | REQ-02 | 待确认 | G2 | 待确认 | 单位不明 |`;
  expect(lintCharterMarkdown(md)).toMatchObject({
    ok: true, totalCases: 3, coveredReqs: ["REQ-01", "REQ-02"],
    plan: { coreGroups: ["G1"], outsideCoreReqs: ["REQ-02"] },
  });
  expect(lintCharterMarkdown(md.replace("G2 | 待确认", "G2 | 核心")).ok).toBe(false);
});

it("checks actual core results, flags gaps and accepts documented limited reports", () => {
  const args = setup();
  const charter = `## PRD 需求点
- REQ-01
## 场景
| 用例 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 | 数据安排 | 可独立验证 |
| --- | --- | --- | --- | --- | --- | --- |
| SC-1 | REQ-01 | G1 | 核心 | 教师 | 新建三种状态 | 无，必须写入 |
| SC-10 | REQ-01 | G2 | 核心 | 学生 | 新建及只读复用 | 历史记录可见性 |
| SC-11 | REQ-01 | G2 | 条件 | 其他端 | 只读 | 查看 |`;
  expect(lintCharterMarkdown(charter).ok).toBe(true);
  expect(lintCharterMarkdown(charter.replace("新建三种状态", "<待填写>")).ok).toBe(false);
  writeFileSync(join(args.runDir, "charter.md"), charter);
  appendStepLog(args.runDir, { ...step, ts: new Date().toISOString(), durationMs: 0 });
  expect(runPaceCommand(args).coreCoverage).toMatchObject({
    missing: ["SC-1", "SC-10"], independentChecks: [{ id: "SC-10", independentCheck: "历史记录可见性" }],
  });
  writeFileSync(join(args.runDir, "report-R1.md"), `[明细](details-R1.md)
## 3. 待补验证
| 关联用例 | 原因 | 建议负责人 | 下一步 | 验收标准 |
| --- | --- | --- | --- | --- |
| SC-1、SC-10 | 写入暂停 | 测试 | 恢复 | 可维护 |`);
  const verify = () => evidenceVerifyCommand({ ...args, requireActions: true });
  writeFileSync(join(args.runDir, "proof.txt"), "controlled sample");
  const details = (row: string) => writeFileSync(join(args.runDir, "details-R1.md"),
    `## 1. 完整覆盖矩阵
| 用例 | 结果 | 证据 |
| --- | --- | --- |
| SC-10 学生 | 部分覆盖 | [查看](proof.txt) |
| SC-11 | 通过 | [查看](proof.txt) |
${row}`);
  details("");
  expect(verify()).toMatchObject({ ok: false, coreCoverage: { missing: ["SC-1"], partial: 1, passed: 0 } });
  details("| SC-1 | 通过 | — |");
  expect(verify().ok).toBe(false);
  details("| SC-1 | 通过 | missing.png |");
  expect(verify().coreCoverage?.withoutEvidence).toEqual(["SC-1"]);
  details("| SC-1 | 阻塞 | — |");
  expect(verify()).toMatchObject({ ok: true, coreCoverage: {
    total: 2, passed: 0, partial: 1, untouchedGroups: ["G1"], warning: expect.stringContaining("核心验证不足"),
  } });
  details("| SC-1 | 失败 | [状态错误](proof.txt) |");
  expect(verify().coreCoverage).toMatchObject({ failed: 1, unfinished: ["SC-10"] });
});

it("keeps DB recovery across commands until probe and ledger reconciliation, without consuming UI steps", () => {
  const args = setup();
  const event = (action: string, ok = true) => runLogStepCommand({
    ...args, phase: "recover", action, activity: true, ok, durationMs: 0, note: "test probe",
  });
  expect(event("db-down").dbRecovery?.next).toBe("probe");
  expect(event("db-probe", false).dbRecovery).toMatchObject({ attempts: 1, next: "probe" });
  expect(event("db-probe", false).dbRecovery?.next).toBe("read-only");
  expect(() => event("db-ready")).toThrow(/successful db-probe/);
  expect(runPaceCommand(args).dbRecovery?.next).toBe("read-only");
  expect(event("db-probe").dbRecovery?.next).toBe("reconcile");
  expect(event("db-ready").dbRecovery).toBeUndefined();
  expect(runPaceCommand(args).dbRecovery).toBeUndefined();
  expect(event("db-down").dbRecovery?.attempts).toBe(0);
  expect(summarizeStepLog(readStepLog(args.runDir, args.round)).uiStepsTotal).toBe(0);
});

it("keeps historical results and checks exact IDs, shared actions and missing owners", () => {
  const args = setup();
  const detailsMarkdown = `## 1. 完整覆盖矩阵

| 用例 | 结果 | 证据 |
| --- | --- | --- |
| SC-1 入口 | 部分覆盖 | — |
| SC-10 | 阻塞 | — |
| SC-P-S01 | 待确认 | — |
| SC-21 | 未执行 | — |
| SC-22 | 阻塞／未覆盖 | — |`;
  const reportMarkdown = `[明细](details-R1.md)
## 3. 待补验证

| 关联用例 | 原因 | 建议负责人 | 下一步 | 验收标准 |
| --- | --- | --- | --- | --- |
| SC-1、SC-P-S01 | 歧义 | 产品 | 核实 | 定义上限 |
| SC-21、SC-22 | 样例 | 测试 | 创建 | 能播放 |`;
  writeFileSync(join(args.runDir, "details-R1.md"), detailsMarkdown);
  writeFileSync(join(args.runDir, "report-R1.md"), reportMarkdown);
  const verify = () => evidenceVerifyCommand({ ...args, requireActions: true });
  expect(verify().warnings).toContain("缺少完整补测建议：SC-10");
  const supplement = (owner: string) => writeFileSync(join(args.runDir, "report-R1-actions.md"),
    reportMarkdown.split("| SC-1、")[0] + `| SC-10 | 权限 | ${owner} | 授权 | 显示 |`);
  supplement("—");
  expect(verify().ok).toBe(false);
  supplement("管理员");
  expect(verify().ok).toBe(true);
  const result = resolveCoverageMatrix({ ...args, reportMarkdown, detailsMarkdown, roundName: args.round });
  expect(result.counts).toMatchObject({ partial: 1, blocked: 1, mixed: 1, pending: 1, untested: 1 });
  expect(result.rows[1]?.followUps).toEqual([{ reason: "权限", owner: "管理员", next: "授权", done: "显示" }]);
});

it("accepts custom targetMin (5-120), excludes external waits, and returns active pace hints from exec & api request", async () => {
  const args = setup();
  // Start 22 minutes ago with targetMin=20 persisted on start marker
  appendStepLog(args.runDir, {
    ...step,
    kind: "cmd",
    action: "start",
    durationMs: 0,
    note: "targetMin=20",
    ts: new Date(Date.now() - 22 * 60000).toISOString(),
  });
  // Log 15 minutes of external human waiting after start -> active elapsed is ~7m / 20m -> continue!
  appendStepLog(args.runDir, {
    ...step,
    kind: "cmd",
    action: "external",
    durationMs: 15 * 60000,
    ts: new Date(Date.now() - 2 * 60000).toISOString(),
  });

  // Automatically picks up targetMin=20 from start marker and deducts 15m external wait
  const pace = runPaceCommand({ cwd: args.cwd, runId: args.runId, round: args.round });
  expect(pace.targetMin).toBe(20);
  expect(pace.externalWaitSec).toBeCloseTo(900, 0);
  expect(pace.action).toBe("continue");

  // Out-of-range targetMin is rejected
  expect(() => runPaceCommand({ ...args, targetMin: 3 })).toThrow(/5 and 120/);
  expect(() => runPaceCommand({ ...args, targetMin: 200 })).toThrow(/5 and 120/);

  // runLogStepCommand persists --target-min on start marker
  const logged = runLogStepCommand({
    cwd: args.cwd,
    runId: args.runId,
    round: args.round,
    phase: "prep",
    action: "start",
    activity: true,
    targetMin: 45,
    ok: true,
    durationMs: 0,
  });
  expect(logged.entry.note).toContain("targetMin=45");

  // exec returns live pace hint automatically
  const execRes = await runExecCommand({
    cwd: args.cwd,
    runId: args.runId,
    round: args.round,
    commandArgs: [process.execPath, "-e", "process.exit(0)"],
  });
  expect(execRes.exitCode).toBe(0);
  expect(execRes.pace?.targetMin).toBe(20);
  expect(execRes.pace?.externalWaitMin).toBe(15);
  expect(execRes.pace?.action).toBe("continue");

  // api request returns live pace hint automatically
  const apiRes = await apiRequestCommand({
    cwd: args.cwd,
    runId: args.runId,
    round: args.round,
    pathOrUrl: "http://localhost:8080/ping",
    fetchImpl: async () =>
      new Response(JSON.stringify({ code: 200 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  });
  expect(apiRes.ok).toBe(true);
  expect(apiRes.pace?.targetMin).toBe(20);
  expect(apiRes.pace?.action).toBe("continue");
});

it("warns CORE_SCOPE_OVER_BUDGET in charter lint when core groups exceed target budget", () => {
  const md = `# 清单
## 调度与测试范围
- 执行至交付目标（闸门 1 确认后，含取证和报告）：15 分钟

## PRD 需求点
- REQ-01
- REQ-02
- REQ-03

## 业务场景
| 用例 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |
| --- | --- | --- | --- | --- | --- |
| SC-01 | REQ-01 | PRD §1 | G1 | 核心 | 已就绪 |
| SC-02 | REQ-02 | PRD §2 | G2 | 核心 | 已就绪 |
| SC-03 | REQ-03 | PRD §3 | G3 | 核心 | 已就绪 |`;

  const lint15 = lintCharterMarkdown(md);
  expect(lint15.ok).toBe(true);
  expect(lint15.plan?.targetMin).toBe(15);
  expect(lint15.plan?.coreCasesCount).toBe(3);
  expect(lint15.warnings.map((w) => w.code)).toContain("CORE_SCOPE_OVER_BUDGET");

  // Same 3 core groups fit comfortably inside a 30-min budget (<= 5 groups)
  const lint30 = lintCharterMarkdown(md, { targetMin: 30 });
  expect(lint30.warnings.map((w) => w.code)).not.toContain("CORE_SCOPE_OVER_BUDGET");
});

it("unifies 偏离预期/deviated into fail and parses independent 预期来源 column for 6-state coverage matrix", () => {
  const args = setup();
  const detailsMarkdown = `## 1. 完整覆盖矩阵

| 场景 / 用例 | 对应需求点 | 预期来源（PRD / EXP） | 结果 | 已验证断言与剩余缺口 | 证据 |
| --- | --- | --- | --- | --- | --- |
| SC-01 | REQ-01 | PRD §1.1 | 通过 | 主流程符合预期 | — |
| SC-02 | REQ-02 | EXP-order-001 | 失败 | 违反已确认业务预期 | — |
| SC-03 | REQ-03 | EXP-legacy-002 | 偏离预期 | 兼容旧报告偏离文案统一归入失败 | — |`;

  const result = resolveCoverageMatrix({
    runDir: args.runDir,
    roundName: args.round,
    detailsMarkdown,
    reportMarkdown: "",
  });

  expect(result.counts).toMatchObject({
    total: 3,
    pass: 1,
    fail: 2,
    partial: 0,
    blocked: 0,
    untested: 0,
    pending: 0,
  });
  expect(result.rows[0]?.expectationSource).toBe("PRD §1.1");
  expect(result.rows[1]?.expectationSource).toBe("EXP-order-001");
  expect(result.rows[2]?.normalizedStatus).toBe("fail");
  expect(result.rows[2]?.expectationSource).toBe("EXP-legacy-002");
  expect(result.rows[1]?.summary).not.toContain("EXP-order-001");
});

it("matches spaced REQ headers, keeps valid REQ stats alongside annotation errors, and suppresses pre-report coreWarning noise", () => {
  const args = setup();
  const charter = `## PRD 需求点
- REQ-01
- REQ-02
## 场景
| 用例 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |
| --- | --- | --- | --- | --- |
| SC-1 | REQ-01 | G1 | 核心 | 教师 |
| SC-2 | REQ-02 | G1 | 核心 | 学生 |`;
  writeFileSync(join(args.runDir, "charter.md"), charter);
  writeFileSync(join(args.runDir, "proof.txt"), "ok");

  // 1. Before any matrix/report is written, buildPaceHint at >=80% must NOT spam coreWarning
  appendStepLog(args.runDir, {
    ...step, kind: "cmd", action: "start", durationMs: 0, note: "targetMin=15",
    ts: new Date(Date.now() - 13 * 60000).toISOString(),
  });
  const livePace = computeRoundPace(readStepLog(args.runDir, args.round), { live: true })!;
  expect(livePace.action).toBe("report");
  expect(buildPaceHint(livePace, args.runDir, args.round).coreWarning).toBeUndefined();

  // 2. Spaced headers "完整验证 REQ" / "部分验证 REQ" are recognized; 1 bad row does not wipe valid stats in coverageText
  writeFileSync(join(args.runDir, "details-R1.md"), `## 1. 完整覆盖矩阵
| 用例 | 结果 | 完整验证 REQ | 部分验证 REQ | 证据 |
| --- | --- | --- | --- | --- |
| SC-1 | 通过 | REQ-01 | — | [证据](proof.txt) |
| SC-2 | 阻塞 | REQ-02 | — | — |`);

  // Once matrix exists, buildPaceHint DOES warn about unfinished SC-2
  expect(buildPaceHint(livePace, args.runDir, args.round).coreWarning).toContain("SC-2");

  const cov = resolveCoverageMatrix({
    runDir: args.runDir,
    roundName: args.round,
    detailsMarkdown: null,
    reportMarkdown: null,
  });
  // Read from details-R1.md explicitly
  const detailsText = `## 1. 完整覆盖矩阵
| 用例 | 结果 | 完整验证 REQ | 部分验证 REQ | 证据 |
| --- | --- | --- | --- | --- |
| SC-1 | 通过 | REQ-01 | — | [证据](proof.txt) |
| SC-2 | 阻塞 | REQ-02 | — | — |`;
  const resolved = resolveCoverageMatrix({
    runDir: args.runDir,
    roundName: args.round,
    detailsMarkdown: detailsText,
    reportMarkdown: null,
  });
  expect(cov.rows).toHaveLength(0);
  const reqCov = requirementCoverage(args.runDir, lintCharterMarkdown(charter), resolved.rows);
  expect(reqCov?.verified).toBeNull();
  expect(reqCov?.validVerified).toMatchObject({ count: 1, percent: 50, ids: ["REQ-01"] });
  expect(reqCov?.issues).toHaveLength(1);
  expect(coverageText(reqCov)).toContain("1/2 (50%)（含 1 项标注异常）");
});

it("groups pending actions across natural Chinese phrasings while preventing false merges", () => {
  expect(splitPrepAndAction("先构造关联重练，再核对原任务同步")).toEqual({
    prep: "构造关联重练",
    action: "核对原任务同步",
  });
  expect(splitPrepAndAction("前置：申请总部权限；验证：分发详情只读")).toEqual({
    prep: "申请总部权限",
    action: "分发详情只读",
  });

  const grouped = groupPending({
    headers: ["关联用例", "缺口原因", "负责人", "下一步操作", "验收标准"],
    rows: [
      // Natural Chinese variations sharing same prep -> merged!
      ["SC-06", "缺关联重练", "测试", "先构造关联重练，再核对原任务与重练同步", "SC-06 双向同步"],
      ["SC-29", "缺关联重练", "测试", "构造关联重练后，分别验证学生作答隐藏与回顾", "学生作答隐藏"],
      // Level-2 shared lead clause (>= 4 chars) within same (reason, owner) -> merged!
      ["SC-T23", "缺行政班数据", "测试", "准备授权测试行政班样例，检查班级错题本", "展示班级错题"],
      ["SC-T24", "缺行政班数据", "测试", "准备授权测试行政班样例，检查知识点共性错题", "展示共性错题"],
      // Anti-false-merge: same (reason, owner) but unrelated preps -> MUST stay separate!
      ["SC-X1", "缺样例", "测试", "导入专用解析草稿并核对无入口", "草稿无按钮"],
      ["SC-X2", "缺样例", "测试", "上传超限大文件验证报错保留原值", "报错且原值不变"],
    ],
  });

  expect(grouped.rows).toHaveLength(4);
  // Row 0: merged SC-06 + SC-29 without duplicating "SC-06" prefix in acceptance criteria
  expect(grouped.rows[0]?.[0]).toBe("SC-06、SC-29");
  expect(grouped.rows[0]?.[3]).toBe("构造关联重练；SC-06 核对原任务与重练同步；SC-29 验证学生作答隐藏与回顾");
  expect(grouped.rows[0]?.[4]).toBe("SC-06 双向同步；SC-29 学生作答隐藏");
  // Row 1: Level-2 shared lead clause merged
  expect(grouped.rows[1]?.[0]).toBe("SC-T23、SC-T24");
  expect(grouped.rows[1]?.[3]).toContain("准备授权测试行政班样例");
  // Rows 2 & 3: unrelated rows stayed separate
  expect(grouped.rows[2]?.[0]).toBe("SC-X1");
  expect(grouped.rows[3]?.[0]).toBe("SC-X2");
});
