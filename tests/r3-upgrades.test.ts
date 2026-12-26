import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { recordAddBatchCommand } from "../src/commands/record.js";
import {
  reportRenderCommand,
  runRecordCaseCommand,
} from "../src/commands/report.js";
import { runResumeCommand, runStartCommand } from "../src/commands/run.js";
import { lintCharterMarkdown } from "../src/core/charter-linter.js";
import { coverageText, reviewCore } from "../src/core/core-coverage.js";
import {
  findMissingApiPatterns,
  parseWaitReadyArgs,
} from "../src/core/role-browser.js";
import { loadRunFile, saveRunFile } from "../src/core/run-store.js";
import { appendStepLog, computeRoundPace } from "../src/core/step-log.js";
import { resolveCoverageMatrix } from "../src/ui-server/report-parser.js";

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-r3-upgrades-"));
  tempDirs.push(dir);
  runInit({ cwd: dir, blackbox: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("R3 upgrades: failedReqs, resume segments, charter lint, wait-api, and record add-batch", () => {
  it("separates passedReqs and failedReqs with failed-wins cross-case priority and renders clearly", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "failed-req-split",
      title: "讲解视频需求",
    });

    const charter = `# 产品验收自测清单：讲解视频需求

## 调度与测试范围
- 执行至交付目标：30 分钟
- G1 6分钟；G2 6分钟

## PRD 需求点清单（REQ）
| 需求点 | 来源章节 | 产品要求摘要 |
| --- | --- | --- |
| REQ-01 | PRD §1 | 普通任务展示视频 |
| REQ-02 | PRD §2 | 收藏夹展示视频 |
| REQ-03 | PRD §3 | 学情汇总范围正确 |

## 业务场景用例
| 用例 | 业务场景与步骤要点 | 对应需求点 | 维度标签 | 期望结果 | 预期来源 | 涉及能力 | 写操作 | 执行组 | 安排 | 前提或暂缓原因 | 数据安排 | 可独立验证 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SC-01 | 普通任务查看与汇总入口验证 | REQ-01, REQ-02 | FUNC, CONS | 均正常展示 | PRD §1-2 | ui | 否 | G1 | 核心 | 账号就绪 | 新建任务 | 可独立验证 |
| SC-02 | 收藏夹与学情汇总跨入口复核 | REQ-01, REQ-02, REQ-03 | RULE, CONS | 范围与视频一致 | PRD §2-3 | ui, api | 否 | G2 | 核心 | 账号就绪 | 复用任务 | 可独立验证 |
`;
    writeFileSync(join(started.runDir, "charter.md"), charter, "utf8");
    const evDir = join(started.runDir, "evidence", "R1");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "sc01.png"), "png-bytes", "utf8");
    writeFileSync(join(evDir, "sc02.png"), "png-bytes", "utf8");

    // SC-01 passes REQ-01 and partially covers REQ-02
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-01",
      status: "部分覆盖",
      source: "PRD §1-2",
      passedReqs: "REQ-01",
      partialReqs: "REQ-02",
      summary: "普通任务通过，收藏夹待复核",
      evidence: ["普通任务截图=evidence/R1/sc01.png"],
      reason: "收藏夹待另一组验证",
      owner: "测试",
      next: "在 SC-02 中核对收藏夹",
      done: "收藏夹展示视频",
    });

    // SC-02 fails REQ-01 & REQ-02, passes REQ-03 -> REQ-01 MUST NOT be washed away by SC-01's pass
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-02",
      status: "失败",
      source: "PRD §2-3",
      passedReqs: "REQ-03",
      failedReqs: "REQ-01, REQ-02",
      summary: "收藏夹缺视频入口",
      reason: "缺视频", owner: "测试", next: "重新检查收藏夹入口", done: "显示视频",
      evidence: ["收藏夹缺陷=evidence/R1/sc02.png"],
    });

    const reviewed = reviewCore(started.runDir, "R1");
    expect(reviewed.reqCoverage?.issues).toEqual([]);
    expect(reviewed.reqCoverage?.verified?.passedIds).toEqual(["REQ-03"]);
    expect(reviewed.reqCoverage?.verified?.failedIds).toEqual(["REQ-01", "REQ-02"]);
    expect(reviewed.reqCoverage?.verified?.partialIds).toEqual([]);
    expect(reviewed.reqCoverage?.verified?.count).toBe(3);
    expect(coverageText(reviewed.reqCoverage)).toContain("（通过 1 / 失败 2）");

    const rendered = reportRenderCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      write: true,
    });
    expect(rendered.detailsMarkdown).toContain("| 完整通过REQ | 失败REQ | 部分验证REQ |");
    expect(rendered.detailsMarkdown).toContain("REQ-01、REQ-02");
    expect(rendered.detailsMarkdown).toContain("完整通过：REQ-03");
    expect(rendered.detailsMarkdown).toContain("已证实失败：REQ-01、REQ-02");

    // Markdown parser should round-trip failedReqs from details-R1.md cleanly
    const parsedFromMd = resolveCoverageMatrix({
      runDir: started.runDir,
      roundName: "R1",
      detailsMarkdown: rendered.detailsMarkdown,
      reportMarkdown: rendered.reportMarkdown,
    });
    const sc02Row = parsedFromMd.rows.find((r) => r.caseId === "SC-02");
    expect(sc02Row?.failedReqs).toEqual(["REQ-01", "REQ-02"]);

    expect(reviewed.reqCoverage?.warnings).toEqual([]);
    const update = { cwd, runId: started.runId, round: "R1", id: "SC-02",
      status: "通过", verifiedReqs: "REQ-02,REQ-03", summary: "补测通过",
      evidence: ["复核=evidence/R1/sc02.png"] };
    const fixed = runRecordCaseCommand(update);
    expect(fixed.reqCoverage?.warnings).toEqual([expect.stringMatching(/REQ-02.*SC-02.*SC-01/)]);
    expect(fixed.reqCoverage?.verified?.passedIds).toContain("REQ-02");
    expect(fixed.item.followUp).toBeDefined();
    const report = reportRenderCommand(update);
    expect(report.detailsMarkdown).toContain("覆盖复核");
    expect(report.reportMarkdown).not.toContain("覆盖复核");
    expect(report.reportMarkdown).not.toContain(fixed.item.followUp!.next);

    // Sanity check: marking a case "通过" while attaching failedReqs triggers an annotation issue
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-02",
      status: "通过",
      source: "PRD §2-3",
      failedReqs: "REQ-02",
      summary: "矛盾标注测试",
      evidence: ["收藏夹缺陷=evidence/R1/sc02.png"],
    });
    const badReview = reviewCore(started.runDir, "R1");
    expect(badReview.reqCoverage?.issues.some((i) => i.includes("标为通过但存在失败 REQ"))).toBe(
      true,
    );
  });

  it("computes multi-segment pace cleanly across resume boundaries and renders multi-segment summary", () => {
    const entries = [
      {
        ts: "2026-12-16T09:00:00.000Z",
        kind: "cmd" as const,
        round: "R1",
        phase: "exec" as const,
        action: "start",
        ok: true,
        durationMs: 0,
        retry: false,
        note: "targetMin=30",
      },
      {
        ts: "2026-12-16T09:20:00.000Z",
        kind: "ui" as const,
        round: "R1",
        phase: "exec" as const,
        action: "click @e1",
        ok: true,
        durationMs: 2000,
        retry: false,
      },
      // 35 minutes inter-segment idle gap (09:20 -> 09:55), then resume with fresh 30m target
      {
        ts: "2026-12-16T09:55:00.000Z",
        kind: "cmd" as const,
        round: "R1",
        phase: "exec" as const,
        action: "resume",
        ok: true,
        durationMs: 0,
        retry: false,
        note: "targetMin=30; 补测条件组",
      },
      {
        ts: "2026-12-16T10:05:00.000Z",
        kind: "ui" as const,
        round: "R1",
        phase: "exec" as const,
        action: "click @e9",
        ok: true,
        durationMs: 1500,
        retry: false,
      },
    ];

    const pace = computeRoundPace(entries, { live: false });
    expect(pace).not.toBeNull();
    expect(pace!.segments).toHaveLength(2);
    expect(pace!.segmentIndex).toBe(2);
    // Current segment (seg 2) is 10 minutes (600s) -> continue (NOT over-limit!)
    expect(pace!.elapsedSec).toBe(600);
    expect(pace!.action).toBe("continue");
    // Total active = seg 1 (20m) + seg 2 (10m) = 30m (1800s)
    expect(pace!.totalActiveSec).toBe(1800);
    // Inter-segment wait = 35m (2100s)
    expect(pace!.interSegmentWaitSec).toBe(2100);
  });

  it("executes run resume command, reopens closed round, prioritizes remaining work, and renders multi-segment report", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "resume-flow",
      title: "分段续测测试",
    });

    const charter = `# 产品验收自测清单：分段续测测试

## 调度与测试范围
- 执行至交付目标：30 分钟
- G1 10分钟

## PRD 需求点清单（REQ）
| 需求点 | 来源章节 | 产品要求摘要 |
| --- | --- | --- |
| REQ-01 | PRD §1 | 核心流程 |
| REQ-02 | PRD §2 | 跨入口汇总 |
| REQ-03 | PRD §3 | 历史迁移 |

## 业务场景用例
| 用例 | 业务场景与步骤要点 | 对应需求点 | 维度标签 | 期望结果 | 预期来源 | 涉及能力 | 写操作 | 执行组 | 安排 | 前提或暂缓原因 | 数据安排 | 可独立验证 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SC-01 | 核心主流程验证 | REQ-01 | FUNC, CONS | 正常通过 | PRD §1 | ui | 否 | G1 | 核心 | 账号就绪 | 新建数据 | 可独立验证 |
| SC-02 | 条件组跨入口验证 | REQ-02 | RULE, CONS | 正常展示 | PRD §2 | ui | 否 | C1 | 条件 | 剩余预算 | 复用数据 | 可独立验证 |
| SC-03 | 历史迁移样例 | REQ-03 | RULE | 保持旧状态 | PRD §3 | ui | 否 | D1 | 暂缓 | 缺历史样例 | 暂无 | 无 |
`;
    writeFileSync(join(started.runDir, "charter.md"), charter, "utf8");
    const evDir = join(started.runDir, "evidence", "R1");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "sc01.png"), "ok", "utf8");

    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-01",
      status: "通过",
      source: "PRD §1",
      passedReqs: "REQ-01",
      summary: "已通过",
      evidence: ["截图=evidence/R1/sc01.png"],
    });

    // Seed segment 1 start + step, then close round to verify resume reopens it
    appendStepLog(started.runDir, {
      ts: "2026-12-16T09:00:00.000Z",
      kind: "cmd",
      round: "R1",
      phase: "exec",
      action: "start",
      ok: true,
      durationMs: 0,
      retry: false,
      note: "targetMin=30",
    });
    appendStepLog(started.runDir, {
      ts: "2026-12-16T09:15:00.000Z",
      kind: "ui",
      round: "R1",
      phase: "exec",
      action: "click @e1",
      ok: true,
      durationMs: 1000,
      retry: false,
    });
    const runFile = loadRunFile(started.runDir);
    runFile.rounds[0]!.status = "closed";
    saveRunFile(started.runDir, runFile);

    const resumed = runResumeCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      targetMin: 40,
      note: "补测条件组 C1",
    });

    expect(resumed.reopened).toBe(true);
    expect(resumed.segmentIndex).toBe(2);
    expect(resumed.targetMin).toBe(40);
    expect(resumed.priorActiveMin).toBe(15);
    expect(resumed.reusableCases).toEqual([{ id: "SC-01", status: "通过" }]);
    expect(resumed.remainingCases).toEqual([]);
    expect(resumed.optionalCases.map((c) => c.id)).toEqual(["SC-02"]);
    expect(resumed.deferredCases.map((c) => c.id)).toEqual(["SC-03"]);

    const rendered = reportRenderCommand({
      cwd,
      runId: started.runId,
      round: "R1",
    });
    expect(rendered.detailsMarkdown).toContain("共 2 段执行（当前段目标 40 分钟）");
    expect(rendered.detailsMarkdown).toContain("段间等待");
  });

  it("flags core budget filling 85% exec window, coarse scenarios (>6 REQs), and unrepresented cross-entry risk", () => {
    const reqRows = Array.from({ length: 12 }, (_, i) => {
      const id = `REQ-${String(i + 1).padStart(2, "0")}`;
      return `| ${id} | PRD §${i + 1} | 需求条目 ${id} |`;
    }).join("\n");

    const charter = `# 产品验收自测清单：R3 典型风险样例

## 调度与测试范围
- 执行至交付目标：30 分钟
- G1 13分钟；G2 13分钟

## PRD 需求点清单（REQ）
| 需求点 | 来源章节 | 产品要求摘要 |
| --- | --- | --- |
${reqRows}

## 业务场景用例
| 用例 | 业务场景与步骤要点 | 对应需求点 | 维度标签 | 期望结果 | 预期来源 | 涉及能力 | 写操作 | 执行组 | 安排 | 前提或暂缓原因 | 数据安排 | 可独立验证 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| SC-01 | 主上传链路 | REQ-01, REQ-02 | FUNC | 上传成功 | PRD §1-2 | ui | 是 | G1 | 核心 | 账号就绪 | 新建 | 可独立验证 |
| SC-02 | 播放倍速与界面 | REQ-03 | VIEW | 六档正常 | PRD §3 | ui | 否 | G2 | 核心 | 账号就绪 | 复用 | 可独立验证 |
| SC-03 | 教师学情汇总、收藏夹、作答记录多入口组 | REQ-04, REQ-05, REQ-06, REQ-07, REQ-08, REQ-09, REQ-10 | RULE, CONS | 各入口正确展示 | PRD §4-10 | ui, api | 否 | C1 | 条件 | 剩余预算 | 复用 | 可独立验证 |
| SC-04 | 历史旧版终端 | REQ-11, REQ-12 | CONS | 只读展示 | PRD §11-12 | ui | 否 | D1 | 暂缓 | 缺终端 | 无 | 无 |
`;

    const lint = lintCharterMarkdown(charter, { targetMin: 30 });
    expect(lint.ok).toBe(true);
    expect(lint.plan?.estimatedCoreMin).toBe(26);
    const schedule = charter.replace("执行至交付目标：30", "目标有效测试时间 20")
      .replace("- G1 13分钟；G2 13分钟", [
        "| 执行组 | 核心场景数 | 预计耗时 | 分工 |", "| --- | --- | --- | --- |",
        "| G1 | 6 | 8 分钟 | UI |", "| G2 | 3 | 7 分钟 | API |",
        "| 前置项 | 预计成本 |", "| --- | --- |", "| 数据 | G1内约1分钟、G2内约3分钟 |",
      ].join("\n"));
    const result = lintCharterMarkdown(schedule);
    expect(result.plan).toMatchObject({ targetMin: 20, estimatedCoreMin: 15 });
    expect(result.plan?.groupEstimates.map(e => e.source)).toEqual(["table", "table"]);
    for (const bad of [schedule.replace("7 分钟", "待定"), schedule.replace("## PRD", "- G1 10分钟\n## PRD")]) {
      const check = lintCharterMarkdown(bad);
      expect(check.plan?.estimatedCoreMin).toBeUndefined();
      expect(check.warnings.some(w => w.code === "CORE_ESTIMATE_UNCLEAR")).toBe(true);
    }
    expect(lintCharterMarkdown(schedule.replace("8 分钟", "12 分钟")).warnings
      .some(w => w.code === "CORE_BUDGET_EXCEEDS_EXEC_WINDOW")).toBe(true);
    expect(lint.plan?.execWindowMin).toBe(26);
    expect(lint.plan?.conditionalOnlyReqs).toHaveLength(7);
    expect(lint.plan?.deferredOnlyReqs).toEqual(["REQ-11", "REQ-12"]);

    const warnCodes = lint.warnings.map((w) => w.code);
    expect(warnCodes).toContain("CORE_BUDGET_EXCEEDS_EXEC_WINDOW");
    expect(warnCodes).toContain("SCENARIO_TOO_COARSE");
    expect(warnCodes).toContain("RISK_CLASS_UNREPRESENTED_IN_CORE");
  });

  it("parses wait-ready --wait-api arguments and matches completed fetch/xhr business requests", () => {
    const parsed = parseWaitReadyArgs([
      "wait-ready",
      "--wait-api",
      "/answerRecord,/video/summary",
      "--wait-api",
      "/task/detail",
      "--text",
      "讲解视频",
      "--timeout-ms",
      "15000",
    ]);
    expect(parsed.waitApis).toEqual([
      "/answerRecord",
      "/video/summary",
      "/task/detail",
    ]);
    expect(parsed.textMarker).toBe("讲解视频");
    expect(parsed.timeoutMs).toBe(15000);

    expect(() =>
      parseWaitReadyArgs(["wait-ready", "--timeout-ms", "100"]),
    ).toThrow(/500 and 30000/);

    const requests = [
      {
        url: "https://test-xzt.cxlowcode.com/static/answerRecord.js",
        resourceType: "script",
        status: 200,
      },
      {
        url: "https://test-xzt.cxlowcode.com/api/precision/v1/answerRecord?id=1",
        resourceType: "xhr",
        status: 200,
      },
      {
        url: "https://test-xzt.cxlowcode.com/api/precision/v1/video/summary",
        resourceType: "fetch",
        status: 0, // still in flight
      },
    ];
    expect(
      findMissingApiPatterns(requests, ["/answerRecord", "/video/summary"]),
    ).toEqual(["/video/summary"]);

    requests[2]!.status = 200;
    expect(
      findMissingApiPatterns(requests, ["/answerRecord", "/video/summary"]),
    ).toEqual([]);
  });

  it("supports atomic record add-batch via shortcut (--table/--ids) and JSON file with deduplication", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "batch-record",
      title: "批量登记测试",
    });

    // 1. Shortcut mode for single table cascade IDs
    const res1 = recordAddBatchCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      table: "task_split",
      ids: ["58301", "58302", "58303", "58302"],
      testCase: "SC-03",
      createdBy: "cascade",
      parent: "task:7080",
    });
    expect(res1.added).toBe(3);
    expect(res1.skippedDuplicates).toBe(1);
    expect(res1.totalRoundRecords).toBe(3);
    expect(res1.byTable).toEqual({ task_split: 3 });

    // 2. JSON file mode across multiple tables, including one duplicate from step 1
    const jsonPath = join(cwd, "batch-records.json");
    writeFileSync(
      jsonPath,
      JSON.stringify({
        records: [
          {
            table: "task_split",
            id: "58301",
            case: "SC-03",
            createdBy: "cascade",
          },
          {
            table: "task",
            recordId: "7080",
            testCase: "SC-03",
            createdBy: "api:POST /task",
          },
          {
            table: "task_topic_explanation",
            id: "9001",
            case: "SC-04",
            createdBy: "api:POST /video",
            parent: "task:7080",
          },
        ],
      }),
      "utf8",
    );

    const res2 = recordAddBatchCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      filePath: jsonPath,
    });
    expect(res2.added).toBe(2);
    expect(res2.skippedDuplicates).toBe(1);
    expect(res2.totalRoundRecords).toBe(5);
    expect(res2.byTable).toEqual({ task: 1, task_topic_explanation: 1 });

    const persisted = loadRunFile(started.runDir);
    expect(persisted.records).toHaveLength(5);
  });
});
