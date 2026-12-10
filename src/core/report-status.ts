import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/fs.js";
import type { RoundAmendment, RunRound } from "./schemas.js";

export const STATUS_START_MARKER = "<!-- selftest:status:start -->";
export const STATUS_END_MARKER = "<!-- selftest:status:end -->";

export function renderStatusBlock(roundObj: RunRound): string {
  const amendments: RoundAmendment[] = roundObj.amendments ?? [];
  if (amendments.length === 0) {
    return [
      STATUS_START_MARKER,
      `> **最新状态摘要（${roundObj.round}，自动维护；历史正文保留不覆盖）**`,
      `> - **当前状态**：暂无后续更正，以下方首次执行正文为准。`,
      STATUS_END_MARKER,
    ].join("\n");
  }

  const latest = amendments[amendments.length - 1]!;
  const allResolved = Array.from(
    new Set(amendments.flatMap((a) => a.resolvedItems)),
  );
  const remaining = latest.remainingRisks;

  const lines = [
    STATUS_START_MARKER,
    `> **最新状态摘要（${roundObj.round}，自动汇总；历史正文与证据保留不覆盖）**`,
    `> - **当前最新结论**：**${latest.conclusion}**（更新时间：${latest.timestamp.slice(0, 19).replace("T", " ")}）`,
  ];

  if (allResolved.length > 0) {
    lines.push(`> - **已解除阻塞/问题**：${allResolved.join("、")}`);
  }
  if (remaining.length > 0) {
    lines.push(`> - **当前剩余风险**：${remaining.join("；")}`);
  } else {
    lines.push(`> - **当前剩余风险**：无新增声明`);
  }

  lines.push(`> - **更正记录索引**：`);
  for (const a of amendments) {
    const refPart = a.ref ? `（详见 [${a.ref}](${a.ref})）` : "";
    lines.push(
      `>   - \`${a.id}\` [${a.timestamp.slice(0, 10)}] → **${a.conclusion}**：${a.note}${refPart}`,
    );
  }
  lines.push(STATUS_END_MARKER);
  return lines.join("\n");
}

/**
 * Updates the delimited status block at the top of `report-R<n>.md` without modifying
 * any historical report body text. If markers are absent, inserts the block right after
 * the first Markdown heading.
 */
export function syncReportStatusBlock(
  runDir: string,
  roundObj: RunRound,
): { reportPath: string; updated: boolean } {
  const reportPath = join(runDir, `report-${roundObj.round}.md`);
  if (!existsSync(reportPath)) {
    return { reportPath, updated: false };
  }

  const content = readFileSync(reportPath, "utf8");
  const block = renderStatusBlock(roundObj);

  const startIdx = content.indexOf(STATUS_START_MARKER);
  const endIdx = content.indexOf(STATUS_END_MARKER);

  let nextContent: string;
  if (startIdx >= 0 && endIdx > startIdx) {
    nextContent =
      content.slice(0, startIdx) +
      block +
      content.slice(endIdx + STATUS_END_MARKER.length);
  } else {
    const lines = content.split("\n");
    const headingIdx = lines.findIndex((l) => l.startsWith("# "));
    if (headingIdx >= 0) {
      const before = lines.slice(0, headingIdx + 1).join("\n");
      const after = lines.slice(headingIdx + 1).join("\n").replace(/^\n*/, "");
      nextContent = `${before}\n\n${block}\n\n${after}`;
    } else {
      nextContent = `${block}\n\n${content}`;
    }
  }

  atomicWriteFile(reportPath, nextContent);
  return { reportPath, updated: true };
}
