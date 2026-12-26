import { createHash } from "node:crypto";
import type { RoundMetrics, StepCategory } from "./schemas.js";
import { CliError } from "../utils/output.js";

const start = "<!-- selftest:timing:start -->";
const end = "<!-- selftest:timing:end -->";
const labels: Record<StepCategory, string> = {
  plan: "规划", data: "造数与准备", db: "数据库", env: "环境与恢复",
  analysis: "分析", report: "报告活动", ui: "浏览器", api: "接口",
  evidence: "证据", external: "全局外部等待",
};

function duration(seconds?: number, total?: number) {
  if (seconds === undefined) return "未知";
  const ratio = total ? `（${(100 * seconds / total).toFixed(1)}%）` : "";
  return `${Number(seconds.toFixed(3))} 秒${ratio}`;
}

export function timingBlock(timing: NonNullable<RoundMetrics["timing"]>, usage: RoundMetrics["tokenUsage"]) {
  const { before, after, outputBytes, largestOutputs, unfinished } = timing;
  const lines = [start, "<details>", "<summary>耗时构成</summary>", ""];
  if (before && after) {
    lines.push(
      "| 项目 | 确认前 | 确认后 |", "| --- | ---: | ---: |",
      `| 墙钟 | ${duration(before.wallSec)} | ${duration(after.wallSec)} |`,
      `| 有效时间 | ${duration(before.netSec)} | ${duration(after.netSec)} |`,
    );
    for (const [key, name] of Object.entries(labels)) {
      const a = before.categorySec[key], b = after.categorySec[key];
      if (a === undefined && b === undefined) continue;
      const external = key === "external";
      lines.push(`| ${name} | ${duration(a ?? 0, external ? undefined : before.netSec)} | ${duration(b ?? 0, external ? undefined : after.netSec)} |`);
    }
    lines.push(
      `| 未归因间隔 | ${duration(before.unaccountedSec, before.netSec)} | ${duration(after.unaccountedSec, after.netSec)} |`, "",
      `按建轮或更早的首条记录、${timing.boundary === "resume" ? "首次 resume（代替确认标记）" : "首次 start"} 和最后一条日志分段，段间等待另计 ${duration(timing.interSegmentWaitSec)}。占比按各段有效时间计算，跨 Worker 分类可能重叠。`,
      "",
      `- 报告阶段（最后一次业务操作至严格核证通过，含期间未归因时间）：${duration(timing.reportStageSec, after.netSec)}`,
    );
    if (after.gapStats) {
      const { under5, from5To30, atLeast30, sameCaseUi } = after.gapStats;
      const summary = (band: typeof under5) => band.count + " 段 / " + duration(band.seconds);
      lines.push(
        "- 确认后未归因间隔按时长分布（相邻操作只供定位，不推断原因）",
        "  - 不足 5 秒：" + summary(under5),
        "  - 5 秒至不足 30 秒：" + summary(from5To30),
        "  - 30 秒及以上：" + summary(atLeast30),
        "  - 其中同一执行者、同场景 UI 操作之间：" + summary(sameCaseUi),
      );
    }
    for (const [name, window] of [["确认前", before], ["确认后", after]] as const) {
      if (!window.longestGaps.length) continue;
      lines.push(`- ${name}最长未归因间隔（前 5 名，UTC）`);
      for (const gap of window.longestGaps) {
        const label = (e: typeof gap.left) => e
          ? ["#" + e.step, e.case, e.command].filter(Boolean).join(" ") : "段边界";
        lines.push(`  - ${gap.from} → ${gap.to}（${duration(gap.seconds)}） ${label(gap.left)} → ${label(gap.right)}`);
      }
    }
  } else {
    lines.push("确认前后耗时未知。缺少有效日志或 start / resume 标记。", "");
  }
  if (unfinished) lines.push(`- 未闭合活动 ${unfinished} 项，时长未知。`);
  lines.push(
    `- Token（截至渲染时的桥接用量）：${usage ? `${usage.totalTokens}（输入 ${usage.inputTokens}，输出 ${usage.outputTokens}）` : "未知"}`,
    `- 已测回执字节数：${outputBytes ?? "未知"}${largestOutputs.length ? "，最大 5 条如下" : ""}`,
    ...largestOutputs.map(o => `  - ${o.command} · ${o.bytes} B · ${o.ts}`),
    "",
  );
  lines.push("</details>");
  const body = lines.join("\n");
  return [body, timingDigest(body), end, ""].join("\n");
}

function timingDigest(body: string) {
  return "<!-- selftest:timing:sha256=" + createHash("sha256").update(body).digest("hex") + " -->";
}

// Exempt only one intact generated block. Free edits between the delimiters still change the report.
export function stableReportText(report: string) {
  const i = report.indexOf(start), j = report.indexOf(end);
  if (i < 0 || j < i || i !== report.lastIndexOf(start) || j !== report.lastIndexOf(end)) return report;
  const lines = report.slice(i, j).trimEnd().split("\n");
  const digest = lines.pop();
  return digest === timingDigest(lines.join("\n"))
    ? report.slice(0, i) + start + end + report.slice(j + end.length)
    : report;
}

export function replaceTimingBlock(report: string, block: string): string {
  const i = report.indexOf(start), j = report.indexOf(end);
  if (i < 0 || j < i || i !== report.lastIndexOf(start) || j !== report.lastIndexOf(end)) {
    throw new CliError("Expected exactly one generated timing block. Existing report left intact.", 2);
  }
  return report.slice(0, i) + block.trimEnd() + report.slice(j + end.length);
}
