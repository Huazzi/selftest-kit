import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { runInit } from "../src/commands/init.js";
import { cleanupGenCommand, cleanupMarkCleanedCommand } from "../src/commands/cleanup.js";
import { recordCorrectCommand, recordAddCommand, recordUnregisteredCommand } from "../src/commands/record.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runStartCommand, runResumeCommand, runLogStepCommand, runMetricsCommand } from "../src/commands/run.js";
import { detectBizFailureSignal, parseJsonLosslessBigInt } from "../src/core/api-client.js";
import { buildWaitReadyMaskFn, normalizeRoleBatchArgs } from "../src/core/role-browser.js";
import { parseStructuredReport } from "../src/ui-server/report-parser.js";
import { readStepLog } from "../src/core/step-log.js";
import { loadRunFile } from "../src/core/run-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "selftest-eff-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

it("preserves confirmed REQs across metadata edits and audits exact rebinding", () => {
  const cwd = makeTempDir();
  runInit({ cwd, projectName: "coverage", blackbox: true });
  const { runId } = runStartCommand({ cwd, slug: "coverage" });
  const p = { cwd, runId, round: "R1", id: "SC-06" };
  runRecordCaseCommand({ ...p, checks: ["scope=fail"], reqs: "REQ-07,REQ-41",
    status: "partial", failedReqs: "REQ-07", partialReqs: "REQ-41" });
  const updated = runRecordCaseCommand({ ...p, summary: "new" });
  expect(updated.item).toMatchObject({ status: "部分覆盖", failedReqs: ["REQ-07"], partialReqs: ["REQ-41"] });
  expect(updated.rederivedReqs).toEqual([]);
  const added = runRecordCaseCommand({ ...p, checks: ["other=pass"], reqs: "REQ-99" });
  expect(added.item.partialReqs).toEqual(["REQ-41"]);
  const fix = { ...p, rebind: "scope", reqs: "REQ-07" };
  expect(() => runRecordCaseCommand(fix)).toThrow(/binding-reason/);
  const fixed = runRecordCaseCommand({ ...fix, bindingReason: "PRD" });
  expect(fixed.rederivedReqs).toEqual(["REQ-41"]);
  expect(fixed.item.partialReqs).toEqual([]);
  const reread = runRecordCaseCommand({ ...p, title: "updated" }).item;
  expect(reread.checks?.[0]?.bindingHistory?.[0]).toMatchObject({
    before: ["REQ-07", "REQ-41"], after: ["REQ-07"], reason: "PRD",
  });
  expect(reread.verifiedReqs).toEqual(["REQ-99"]);
  expect(reread.failedReqs).toEqual(["REQ-07"]);
});

it("invalidates stale SQL and audits exclusions, corrections and manual review", () => {
  const cwd = makeTempDir();
  runInit({ cwd, projectName: "ledger", blackbox: true });
  const { runId, runDir } = runStartCommand({ cwd, slug: "ledger" });
  const p = { cwd, runId, round: "R1", table: "progress", testCase: "SC-01", createdBy: "test" };
  for (const recordId of ["18", "19"]) recordAddCommand({ ...p, recordId });
  const path = cleanupGenCommand(p).sqlFilePath;
  expect(readFileSync(path, "utf8")).toContain("(18, 19)");
  recordUnregisteredCommand({ ...p, reason: "wrong row\nDELETE FROM unsafe" });
  expect(readFileSync(path, "utf8")).toContain("BLOCKED");
  expect(cleanupGenCommand(p).plan.sql.trim().split("\n").every(l => l.startsWith("--"))).toBe(true);
  expect(() => cleanupMarkCleanedCommand(p)).toThrow(/blocked/);
  const correction = { ...p, recordId: "18", reason: "snapshot" };
  expect(() => recordCorrectCommand({ ...correction, newId: "19" })).toThrow(/already/);
  recordCorrectCommand({ ...correction, exclude: true });
  expect(() => recordAddCommand({ ...p, recordId: "18" })).toThrow(/excluded/);
  recordCorrectCommand({ ...correction, recordId: "19", newCase: "SC-02" });
  recordCorrectCommand({ ...p, resolveEntry: "1", reason: "reviewed snapshot" });
  expect(() => cleanupMarkCleanedCommand(p)).toThrow(/blocked/);
  expect(cleanupGenCommand(p).plan.sql).toContain("IN (19)");
  const file = loadRunFile(runDir);
  expect(file.ledgerChanges?.[0]?.before.id).toBe("18");
  expect(file.records[0]?.case).toBe("SC-02");
  cleanupMarkCleanedCommand(p);
  expect(() => recordCorrectCommand({ ...correction, recordId: "19", exclude: true })).toThrow(/cleaned/);
});

describe("High-leverage efficiency & deterministic reporting upgrades", () => {
  it("preserves 64-bit Long / Snowflake primary keys losslessly across JSON parsing, capture, and ledger registration", async () => {
    const rawJson = `{"code":200,"ts":1765860000000,"negLong":-9223372036854775807,"note":"keep \\"1868492019482716169\\" untouched","data":{"id":1868492019482716169,"smallId":10086,"ratio":1.2345678901234567}}`;
    const parsed = parseJsonLosslessBigInt(rawJson) as {
      code: number;
      ts: number;
      negLong: string;
      note: string;
      data: { id: string; smallId: number; ratio: number };
    };
    expect(parsed.code).toBe(200);
    expect(parsed.ts).toBe(1765860000000);
    expect(parsed.negLong).toBe("-9223372036854775807");
    expect(parsed.note).toBe('keep "1868492019482716169" untouched');
    expect(parsed.data.id).toBe("1868492019482716169");
    expect(parsed.data.smallId).toBe(10086);
    expect(typeof parsed.data.ratio).toBe("number");

    const cwd = makeTempDir();
    runInit({ cwd, projectName: "long-id", blackbox: true });
    const { runId, runDir } = runStartCommand({ cwd, slug: "long-id" });

    const res = await apiRequestCommand({
      cwd,
      runId,
      round: "R1",
      testCase: "SC-01",
      label: "SC-01_long_create",
      method: "POST",
      pathOrUrl: "http://localhost:8080/videos",
      expectHttp: 200,
      expectJson: ["code=200"],
      recordTable: "task_video_rel",
      recordIdPath: "data.id",
      capture: ["relId=data.id"],
      fetchImpl: async () =>
        new Response('{"code":200,"data":{"id":1868492019482716169}}', {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });

    expect(res.ok).toBe(true);
    expect(res.ledger?.id).toBe("1868492019482716169");
    expect(loadRunFile(runDir).records[0]?.id).toBe("1868492019482716169");
  });

  it("warns on HTTP 2xx with business rejection signals when --expect-json is omitted, and respects backend.api_success_assertions", async () => {
    expect(detectBizFailureSignal({ code: 415, success: false })).toBe(
      "success=false, code=415",
    );
    expect(detectBizFailureSignal({ code: 200, success: true })).toBeNull();

    const cwd = makeTempDir();
    runInit({ cwd, projectName: "biz-warn", blackbox: true });

    // Without --expect-json, HTTP 200 + code=415 emits a clear warning
    const warnRes = await apiRequestCommand({
      cwd,
      pathOrUrl: "http://localhost:8080/task/video",
      expectHttp: 200,
      fetchImpl: async () =>
        Response.json({ code: 415, success: false, data: null }, { status: 200 }),
    });
    expect(warnRes.ok).toBe(true);
    expect(warnRes.warnings?.[0]).toContain("success=false, code=415");

    // With explicit --expect-json (negative test), NO warning is emitted and assertion passes
    const negRes = await apiRequestCommand({
      cwd,
      pathOrUrl: "http://localhost:8080/task/video",
      expectHttp: 200,
      expectJson: ["code=415", "success=false"],
      fetchImpl: async () =>
        Response.json({ code: 415, success: false, data: null }, { status: 200 }),
    });
    expect(negRes.ok).toBe(true);
    expect(negRes.warnings).toBeUndefined();

    // When backend.api_success_assertions is configured in config.yaml, it applies automatically unless --no-default-assertions
    const cfgPath = join(cwd, "selftest", "config.yaml");
    writeFileSync(
      cfgPath,
      readFileSync(cfgPath, "utf8").replace(
        "run_unit_tests: false",
        'run_unit_tests: false\n  api_success_assertions:\n    - "code=200"',
      ),
      "utf8",
    );
    const defaultFail = await apiRequestCommand({
      cwd,
      pathOrUrl: "http://localhost:8080/task/video",
      expectHttp: 200,
      fetchImpl: async () => Response.json({ code: 415, success: false }),
    });
    expect(defaultFail.ok).toBe(false);

    const optOut = await apiRequestCommand({
      cwd,
      pathOrUrl: "http://localhost:8080/task/video",
      expectHttp: 200,
      noDefaultAssertions: true,
      fetchImpl: async () => Response.json({ code: 415, success: false }),
    });
    expect(optOut.ok).toBe(true);
  });

  it("enforces role isolation inside agent-browser batch, auto-enables --bail, and generates safe wait-ready mask check JS", () => {
    const ok = normalizeRoleBatchArgs([
      "batch",
      "open https://demo.test/tasks",
      "wait --text 列表",
      "screenshot evidence/R1/SC-01.png",
    ]);
    expect(ok.normalizedArgs).toEqual([
      "batch",
      "--bail",
      "open https://demo.test/tasks",
      "wait --text 列表",
      "screenshot evidence/R1/SC-01.png",
    ]);
    expect(ok.stepCount).toBe(3);

    // Does not duplicate --bail if already provided
    const alreadyBail = normalizeRoleBatchArgs(["batch", "--bail", "snapshot -i"]);
    expect(alreadyBail.normalizedArgs).toEqual(["batch", "--bail", "snapshot -i"]);

    // Blocks session/state override & close --all inside batch items
    expect(() =>
      normalizeRoleBatchArgs(["batch", "state load other.json"]),
    ).toThrow(/role session/);
    expect(() =>
      normalizeRoleBatchArgs(["batch", "--session hack open https://demo.test"]),
    ).toThrow(/role session/);
    expect(() =>
      normalizeRoleBatchArgs(["batch", "close --all"]),
    ).toThrow(/role session/);

    const maskFn = buildWaitReadyMaskFn([".el-loading-mask", ".arco-spin"]);
    expect(maskFn).toContain(".el-loading-mask");
    expect(maskFn).toContain(".arco-spin");
    expect(maskFn).toContain("getComputedStyle");
  });

  it("initializes lightweight selftest/project-notes.md without overwriting existing notes", () => {
    const cwd = makeTempDir();
    const first = runInit({ cwd, projectName: "notes-demo", blackbox: true });
    const notesPath = join(cwd, "selftest", "project-notes.md");
    expect(existsSync(notesPath)).toBe(true);
    expect(first.createdFiles).toContain(notesPath);
    const initial = readFileSync(notesPath, "utf8");
    expect(initial).toContain("账号角色与组织归属");
    expect(initial).toContain("已知共享容器与副作用提醒");

    // Re-running init without --force preserves existing project-notes.md
    writeFileSync(notesPath, `${initial}\n- 自定义经验\n`, "utf8");
    const second = runInit({ cwd, projectName: "notes-demo", blackbox: true });
    expect(second.skippedFiles).toContain(notesPath);
    expect(readFileSync(notesPath, "utf8")).toContain("自定义经验");
  });

  it("incrementally records case results with live core progress and deterministically renders report/details that pass evidence verify --require-actions", () => {
    const cwd = makeTempDir();
    runInit({ cwd, projectName: "render-demo", blackbox: true });
    const { runId, runDir } = runStartCommand({
      cwd,
      slug: "video-render",
      title: "讲解视频回归",
    });

    writeFileSync(
      join(runDir, "charter.md"),
      `# 产品验收自测清单：讲解视频回归

## PRD 需求点清单（REQ）
| 需求点 | 来源章节 | 产品要求摘要 |
| --- | --- | --- |
| REQ-01 | PRD §1 | 上传并保存视频 |
| REQ-02 | PRD §2 | 汇总去重排序 |

## 业务场景用例
| 用例 | 业务场景与步骤要点 | 对应需求点 | 维度标签 | 期望结果 | 预期来源 | 涉及能力 | 写操作 | 执行组 | 安排 | 前提或暂缓原因 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SC-01 | 上传并刷新核对 | REQ-01 | FUNC, VIEW | 刷新后可播 | PRD §1 | ui, db | 是 | G1 | 核心 | 已就绪 |
| SC-02 | 多来源汇总去重 | REQ-02 | RULE, CONS | 同资源合并 | PRD §2 | ui, api | 是 | G2 | 核心 | 需多任务样例 |
`,
      "utf8",
    );

    const evDir = join(runDir, "evidence", "R1");
    writeFileSync(join(runDir, "cleanup-R1.sql"), "DELETE FROM videos WHERE id IN (101);\n", "utf8");
    recordAddCommand({
      cwd,
      runId,
      round: "R1",
      table: "videos",
      recordId: "101",
      testCase: "SC-01",
      createdBy: "api:POST /videos",
    });
    recordUnregisteredCommand({
      cwd,
      runId,
      round: "R1",
      table: "question_basket",
      testCase: "SC-01",
      createdBy: "ui:publish",
      reason: "发布流程自动清空教师选题篮",
    });

    // Save real evidence file
    const proofPath = join(evDir, "SC-01-upload.txt");
    writeFileSync(join(runDir, "proof-SC-01.txt"), "ok", "utf8");
    expect(proofPath).toBeTruthy();

    // 1. Record SC-01 incrementally -> shows SC-02 still unfinished in coreCoverage
    const c1 = runRecordCaseCommand({
      cwd,
      runId,
      round: "R1",
      id: "SC-01",
      status: "pass",
      source: "PRD §1",
      verifiedReqs: "REQ-01",
      summary: "上传与刷新播放均符合预期",
      evidence: ["上传证据=proof-SC-01.txt"],
    });
    expect(c1.item.status).toBe("通过");
    expect(c1.coreCoverage?.passed).toBe(1);
    expect(c1.coreCoverage?.unfinished).toEqual(["SC-02"]);

    // 2. Record SC-02 as 未执行 with complete followUp
    const c2 = runRecordCaseCommand({
      cwd,
      runId,
      round: "R1",
      id: "SC-02",
      status: "未执行",
      source: "PRD §2",
      summary: "本轮预算内暂缓汇总去重",
      reason: "需构造同资源多任务样例",
      owner: "测试",
      next: "先创建同资源两任务，再核对汇总去重与排序",
      done: "同资源合并为一段且按发布时间倒序",
    });
    expect(c2.totalRecordedCases).toBe(2);

    // 3. Render deterministic report-R1.md & details-R1.md
    const rendered = reportRenderCommand({
      cwd,
      runId,
      round: "R1",
      write: true,
    });
    expect(rendered.written).toHaveLength(2);
    expect(rendered.detailsMarkdown).toContain("REQ-01");
    expect(rendered.detailsMarkdown).toContain("未覆盖：REQ-02");
    expect(rendered.detailsMarkdown).toContain("共 1 张表 1 行");
    expect(rendered.detailsMarkdown).toContain("question_basket");
    expect(rendered.detailsMarkdown).toContain("| SC-01 |");
    expect(rendered.detailsMarkdown).toContain("| videos | 1 | 101 |");

    // Re-running --write without --force skips existing files safely
    const secondRender = reportRenderCommand({
      cwd,
      runId,
      round: "R1",
      write: true,
    });
    expect(secondRender.written).toHaveLength(0);
    expect(secondRender.skipped).toHaveLength(2);

    // Optional narrative areas may stay empty. Any real unfinished placeholder still blocks review.
    expect(rendered.reportMarkdown).not.toMatch(/未覆盖：REQ|共 1 张表 1 行|question_basket/);
    expect(rendered.reportMarkdown).toContain("禁止执行清理");
    expect(evidenceVerifyCommand({ cwd, runId, round: "R1", requireActions: true }).ok).toBe(true);
    writeFileSync(rendered.reportPath, rendered.reportMarkdown + "\n<请用 1–2 句写明产品级因果判断>");
    const rawVerify = evidenceVerifyCommand({
      cwd,
      runId,
      round: "R1",
      requireActions: true,
    });
    expect(rawVerify.ok).toBe(false);
    expect(rawVerify.gates.report.ok).toBe(false);
    expect(rawVerify.gates.report.placeholders).toBeGreaterThan(0);

    // Add notes only when needed. The next render folds them into their own sections.
    expect(rendered.reportMarkdown).not.toMatch(/selftest:(?:narrative|status|decision)|<summary>人工说明/);
    const filledReport = [
      rendered.reportMarkdown,
      "<!-- selftest:narrative:verdict:start -->", "核心上传链路通过，SC-02 待补异常场景。", "<!-- selftest:narrative:verdict:end -->",
    ].join("\n");
    const filledDetails = [
      rendered.detailsMarkdown,
      "<!-- selftest:narrative:api-db:start -->", "- POST /videos 返回 200 且入库 videos:101。", "<!-- selftest:narrative:api-db:end -->",
      "<!-- selftest:narrative:ui-view:start -->", "- 页面无控制台报错，上传提示清晰。", "<!-- selftest:narrative:ui-view:end -->",
    ].join("\n");
    writeFileSync(rendered.reportPath, filledReport, "utf8");
    writeFileSync(rendered.detailsPath, filledDetails, "utf8");

    const forcedRender = reportRenderCommand({
      cwd,
      runId,
      round: "R1",
      write: true,
      force: true,
    });
    expect(forcedRender.reportMarkdown).toContain("核心上传链路通过，SC-02 待补异常场景。");
    expect(forcedRender.reportMarkdown).toContain("<summary>人工说明</summary>");
    expect(forcedRender.reportMarkdown).not.toContain("selftest:narrative:defects");
    expect(forcedRender.detailsMarkdown).toContain("POST /videos 返回 200 且入库 videos:101。");

    const verify = evidenceVerifyCommand({
      cwd,
      runId,
      round: "R1",
      requireActions: true,
    });
    expect(verify.ok).toBe(true);
    expect(verify.gates.files.ok).toBe(true);
    expect(verify.gates.report.ok).toBe(true);
    expect(verify.gates.assertions.ok).toBe(true);
    expect(verify.gates.sanitize.ok).toBe(true);
    expect(verify.reqCoverage?.verified?.ids).toEqual(["REQ-01"]);
    expect(rendered.reportMarkdown).not.toContain("耗时构成");

    const configPath = join(cwd, "timing.yaml");
    writeFileSync(configPath, "project: {name: demo}\nexecution: {metrics: {detailed_timing: true}}\n");
    const p = { cwd, configPath, runId, round: "R1" };
    const log = { ...p, phase: "exec", ok: true, durationMs: 0 };
    runLogStepCommand({ ...log, activity: true, action: "start" });
    runLogStepCommand({ ...log, action: "click" });
    cleanupGenCommand(p);
    expect(loadRunFile(runDir).rounds[0]?.status).toBe("closed");
    const timed = reportRenderCommand({ ...p, write: true, force: true });
    expect(timed.detailsMarkdown).toContain("最终耗时以[主报告末尾的耗时构成]");
    expect(timed.detailsMarkdown).not.toContain("确认后墙钟");
    expect(timed.reportMarkdown).toContain("<summary>耗时构成</summary>");
    expect(timed.reportMarkdown).toContain("Token（截至渲染时的桥接用量）：未知");
    writeFileSync(timed.reportPath, timed.reportMarkdown + "人工备注");
    const events = () => readStepLog(runDir, "R1").filter(e => e.action === "verify");
    expect(() => runLogStepCommand({ ...log, action: "verify", category: "report" })).toThrow(/require-actions/);
    evidenceVerifyCommand({ ...p, requireActions: true, groupActions: true });
    expect(events()).toHaveLength(0);
    writeFileSync(timed.reportPath, "unfinished");
    expect(evidenceVerifyCommand({ ...p, requireActions: true }).ok).toBe(false);
    writeFileSync(timed.reportPath, timed.reportMarkdown + "人工备注");
    const checked = evidenceVerifyCommand({ ...p, requireActions: true });
    expect(checked.ok).toBe(true);
    const sealed = events();
    expect(sealed.map(e => [e.kind, e.ok])).toEqual([["cmd", false], ["cmd", true]]);
    expect(loadRunFile(runDir).rounds[0]?.status).toBe("closed");
    expect(runMetricsCommand({ ...p, fromLog: true }).metrics.timing?.reportStageSec).toBeGreaterThanOrEqual(0);
    const refreshed = reportRenderCommand({ ...p, write: true, timingOnly: true });
    const parsed = parseStructuredReport({ ...refreshed, roundName: "R1" });
    expect(parsed.timingMarkdown).toContain("耗时构成");
    expect(parsed.cleanupProseMarkdown).not.toContain("耗时构成");
    expect(parsed.cleanupProseMarkdown).toContain("执行明细");
    expect(refreshed.written).toEqual([timed.reportPath]);
    expect(readFileSync(timed.detailsPath, "utf8")).toBe(timed.detailsMarkdown);
    expect(readFileSync(timed.reportPath, "utf8")).toContain("人工备注");
    expect(refreshed.reportMarkdown).toMatch(/报告阶段.*：\d/);
    expect(evidenceVerifyCommand({ ...p, requireActions: true }).ok).toBe(true);
    expect(events()).toEqual(sealed);
    writeFileSync(timed.reportPath, "手写报告");
    expect(evidenceVerifyCommand({ ...p, requireActions: true }).ok).toBe(false);
    expect(events()).toEqual(sealed);
    expect(() => reportRenderCommand({ ...p, write: true, timingOnly: true })).toThrow(/timing block/);
    expect(readFileSync(timed.reportPath, "utf8")).toBe("手写报告");

    runResumeCommand(p);
    expect(runMetricsCommand({ ...p, fromLog: true }).metrics.timing?.reportStageSec).toBeUndefined();
    runLogStepCommand({ ...log, action: "click" });
    cleanupGenCommand(p);
    writeFileSync(timed.reportPath, timed.reportMarkdown);
    expect(evidenceVerifyCommand({ ...p, requireActions: true }).ok).toBe(true);
    expect(events()).toHaveLength(3);
  });
});

it("previews and atomically corrects independent assertion bindings",()=>{
  const cwd=makeTempDir();
  runInit({cwd,projectName:"bindings",blackbox:true});
  const {runId}=runStartCommand({cwd,slug:"bindings"});
  const p={cwd,runId,round:"R1",id:"SC-01"};
  const plan={...p,bindings:["week=REQ-01","month=REQ-02"]};
  const preview=runRecordCaseCommand({...plan,dryRun:true});
  expect(existsSync(preview.filePath)).toBe(false);
  expect(preview.changes).toHaveLength(2);
  runRecordCaseCommand(plan);
  runRecordCaseCommand({...p,checks:["week=fail","month=pass"]});
  const fix={...p,bindings:["week=REQ-03","month=REQ-04"]};
  const before=readFileSync(preview.filePath,"utf8");
  expect(()=>runRecordCaseCommand(fix)).toThrow(/binding-reason/);
  expect(()=>runRecordCaseCommand({...fix,bindingReason:"PRD",bindings:["week=REQ-03","typo=REQ-04"]})).toThrow();
  expect(readFileSync(preview.filePath,"utf8")).toBe(before);
  const {item}=runRecordCaseCommand({...fix,bindingReason:"PRD"});
  expect(item.failedReqs).toEqual(["REQ-03"]);
  expect(item.verifiedReqs).toEqual(["REQ-04"]);
  expect(item.checks?.every(c=>c.bindingHistory?.length===1)).toBe(true);
});
