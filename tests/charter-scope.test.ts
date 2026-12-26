import { expect, it } from "vitest";
import { lintCharterMarkdown } from "../src/core/charter-linter.js";

const header = [
  "## PRD 需求点",
  "- REQ-01：列表排序",
  "- REQ-02：切换筛选",
  "- REQ-03：同秒排序",
  "## 业务场景用例",
  "| 用例 | 场景 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
  "| --- | --- | --- | --- | --- | --- | --- |",
];

it("R01 保留全部需求和待确认提示，仅已确定的必测场景计入核心", () => {
  const charter = [
    ...header,
    "| SC-01 | 列表排序 | REQ-01 | PRD §1 | G1 | 核心 | 已有学生账号 |",
    "| SC-02 | 切换筛选 | REQ-02 | PRD §2 | G2 | 条件 | 有样本时探索 |",
    "| SC-03 | 旧版筛选 | REQ-02 | PRD §2 | G3 | 暂缓 | 已明确排除旧版 |",
    "| SC-04 | 同秒排序 | REQ-03 | PRD §3 | G4 | 待确认 | 未约定同秒顺序 |",
    "| SC-05 | 排序提示 | REQ-03 | 待确认 | G4 | 待确认 | 提示文案未定 |",
  ].join("\n");
  const lint = lintCharterMarkdown(charter);
  expect(lint.ok).toBe(true);
  expect(lint.totalReqs).toBe(3);
  expect(lint.totalCases).toBe(5);
  expect(lint.plan).toMatchObject({
    coreCasesCount: 1, coreReqs: ["REQ-01"], conditionalCasesCount: 1, deferredCasesCount: 1, pendingCasesCount: 2,
  });
  expect(lint.pendingConfirmCases.map(row => row.caseId)).toEqual(["SC-04", "SC-05"]);
  expect(lintCharterMarkdown(charter.replace("| 待确认 | G4 | 待确认 |", "| 待确认 | G4 | 核心 |")).ok).toBe(false);
});

it.each([
  ["核心", "核心", "G1"],
  ["核心", "条件", "G2"],
  ["暂缓", "核心", "G2"],
  ["条件", "待确认", "G1"],
  ["待确认", "暂缓", "G2"],
])("R06 拒绝 %s 和 %s 的重号，保留唯一编号的映射和原文行号", (first, last, group) => {
  const charter = [
    ...header,
    `| **SC-01** 列表 | 列表排序 | REQ-01 | ${first === "待确认" ? first : "PRD §1"} | G1 | ${first} | 学生账号 |`,
    "| | | | | | | |",
    "| SC-02 | 切换筛选 | REQ-02 | PRD §2 | G1 | 核心 | 任务列表 |",
    `| SC-01 边界 | 同秒排序 | REQ-03 | ${last === "待确认" ? last : "PRD §3"} | ${group} | ${last} | 同秒样例 |`,
  ].join("\r\n");
  const lint = lintCharterMarkdown(charter);
  expect(lint.ok).toBe(false);
  expect(lint.errors).toMatchObject([{
    code: "INVALID_PLAN", caseId: "SC-01", message: expect.stringMatching(/SC-01.*第 8 行.*第 11 行/),
  }]);
  expect(lint.totalCases).toBe(3);
  expect(lint.totalReqs).toBe(3);
  expect(lint.caseReqs).toEqual({ "SC-02": ["REQ-02"] });
  expect(lint.caseMeta).toEqual({ "SC-02": { title: "切换筛选", dimensions: [], expectationSource: "PRD §2" } });
  expect(lint.plan?.allCases.map(row => row.id)).toEqual(["SC-02"]);
  expect(lint.plan?.coreReqs).toEqual(["REQ-02"]);
});

it("R13 全量或点名必测的边界缺样本且超预算时，保留核心并提示分段续测", () => {
  const charter = [
    "G1 5 分钟，G2 5 分钟，G3 5 分钟",
    ...header,
    "| SC-01 | 列表排序 | REQ-01 | PRD §1 | G1 | 核心 | 已有学生账号 |",
    "| SC-02 | 切换筛选 | REQ-02 | PRD §2 | G2 | 核心 | 已有任务 |",
    "| SC-03 | 同秒排序 | REQ-03 | PRD §3 | G3 | 核心 | 用户必测，缺同秒发布样本 |",
  ].join("\n");
  const lint = lintCharterMarkdown(charter, { targetMin: 15 });
  expect(lint.ok).toBe(true);
  expect(lint.plan?.coreReqs).toEqual(["REQ-01", "REQ-02", "REQ-03"]);
  expect(lint.plan?.allCases[2]).toMatchObject({ id: "SC-03", scope: "核心", condition: "用户必测，缺同秒发布样本" });
  for (const code of ["CORE_SCOPE_OVER_BUDGET", "CORE_BUDGET_EXCEEDS_EXEC_WINDOW"]) {
    expect(lint.warnings.find(w => w.code === code)?.message).toContain("分段续测");
  }
});
