import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveCoverageMatrix } from "../src/ui-server/report-parser.js";

it("keeps case and assertion attribution separate from historical Markdown actions", ({ onTestFinished }) => {
  const runDir = mkdtempSync(join(tmpdir(), "kit-matrix-"));
  onTestFinished(() => rmSync(runDir, { recursive: true, force: true }));
  const followUp = { reason: "待发布", next: "发布后核对排序", owner: "教师", done: "置顶" };
  const independent = { reason: "缺同分样本", next: "补样本后验证翻页" };
  writeFileSync(join(runDir, "case-results-R1.json"), JSON.stringify({
    cases: [{
      id: "SC-01", status: "阻塞", followUp,
      checks: [
        { id: "A01", text: "新任务排序", status: "blocked" },
        { id: "A02", text: "同分翻页", status: "pending", followUp: independent },
        { id: "A03", text: "任务详情", status: "blocked", blockedBy: "BUG-01" },
      ],
    }, {
      id: "SC-02", status: "失败", followUp: { reason: "缺少下一步" },
      checks: [{ id: "A01", text: "入口", status: "fail", followUp: 42, blockedBy: [] }],
    }],
  }));
  const reportMarkdown = `## 3. 待补验证
| 关联用例 | 原因 | 建议负责人 | 下一步 | 验收标准 |
| --- | --- | --- | --- | --- |
| SC-01、SC-02 | 缺账号 | 管理员 | 授权 | 可登录 |`;
  const { rows } = resolveCoverageMatrix({ runDir, roundName: "R1", detailsMarkdown: null, reportMarkdown });
  expect(rows[0]).toMatchObject({
    followUp,
    checks: [{ id: "A01" }, { id: "A02", followUp: independent }, { id: "A03", blockedBy: "BUG-01" }],
    followUps: [{ reason: "缺账号", owner: "管理员", next: "授权", done: "可登录" }],
  });
  expect(rows[1]).toMatchObject({ normalizedStatus: "fail", checks: [{ status: "fail" }] });
  expect(rows[1]?.followUp).toBeUndefined();
  expect(rows[1]?.checks?.[0]?.followUp).toBeUndefined();
  expect(rows[1]?.checks?.[0]?.blockedBy).toBeUndefined();
});
