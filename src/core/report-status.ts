import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../utils/fs.js";
import { currentReportFormat, decisionHeading, hasGeneratedDecision, legacyDecisionMarker } from "./report-format.js";
import {
  parseRecommendation, readRoundDecision,
  renderDecision, reportRecommendation, type RoundDecision,
} from "./round-decision.js";
import type { RoundAmendment, RunRound } from "./schemas.js";

export const STATUS_START_MARKER = "<!-- selftest:status:start -->";
export const STATUS_END_MARKER = "<!-- selftest:status:end -->";
const STALE_NOTICE = "> - 正文待刷新，以下为上次生成的报告。";
const HISTORY_NOTICE = "> - 本次更正取代下方原结论，原报告正文保留。";

export function renderStatusBlock(
  roundObj: RunRound,
  decision: RoundDecision,
  mode: "current" | "stale" | "amend" = "current",
): string {
  const amendments: RoundAmendment[] = roundObj.amendments ?? [];
  if (amendments.length === 0) {
    if (mode !== "stale") return "";
    return [
      STATUS_START_MARKER,
      `> - **当前最新结论**：**${decision.headline}**`,
      `> - **判定依据**：${decision.businessReason}`,
      STALE_NOTICE,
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
    ...(mode === "current" ? ["<details>", "<summary>更正记录</summary>", ""] : []),
    `> - **当前最新结论**：**${decision.headline}**（更正时间：${latest.timestamp.slice(0, 19).replace("T", " ")}）`,
    `> - **判定依据**：${decision.businessReason}`,
    ...(decision.conflict ? [`> - **需复核**　${decision.conflict}`] : []),
    ...(mode === "stale" ? [STALE_NOTICE] : []),
    ...(mode === "amend" ? [HISTORY_NOTICE] : []),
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
  if (mode === "current") lines.push("", "</details>");
  lines.push(STATUS_END_MARKER);
  return lines.join("\n");
}

function matchesBody(content: string, decision: RoundDecision): boolean {
  if (hasGeneratedDecision(content)) {
    // Check the actual summary, never a matching copy in the notes or a historical card.
    const sections = content.split("\n" + decisionHeading + "\n");
    if (sections.length !== 2) return false;
    let summary = sections[1]!.split(/^## /m, 1)[0]!.trim();
    if (summary.startsWith(legacyDecisionMarker + "\n")) {
      // Older renders without an issues section left a notes slot after the decision.
      summary = summary.slice(legacyDecisionMarker.length + 1)
        .replace(/<!-- selftest:narrative:defects:start -->[\s\S]*?<!-- selftest:narrative:defects:end -->$/, "").trimEnd();
    }
    return summary === renderDecision(decision).trimEnd();
  }
  const recorded = reportRecommendation(content);
  return !recorded || recorded === decision.recommendation;
}

/** Older reports can contain only a hand-written verdict or an amendment over historical text. */
export function reportDecisionIssues(markdown: string, round: RunRound, decision: RoundDecision): string[] {
  const issues = decision.conflict ? [decision.conflict] : [];
  const content = markdown.replace(/\r\n/g, "\n");
  const status = content.match(/<!-- selftest:status:start -->([\s\S]*?)<!-- selftest:status:end -->/)?.[1] ?? "";
  const latest = round.amendments.at(-1);
  const basis = [...status.matchAll(/^> - \*\*判定依据\*\*：(.*)$/gm)];
  const historical = latest && !status.includes("<summary>更正记录</summary>") &&
    (status.includes(HISTORY_NOTICE) || (!currentReportFormat(content) && !basis.length));
  if (basis.length > 1 || (basis.length && basis[0]![1] !== decision.businessReason) ||
      (latest && !historical && !basis.length)) {
    issues.push("报告顶部判定依据与当前判定不一致，请刷新并复核");
  }
  const current = status.match(/\*\*当前最新结论\*\*：\*\*(.+?)\*\*/)?.[1];
  if ((latest || current) && (!current || parseRecommendation(current) !== decision.recommendation)) {
    issues.push("报告顶部结论与当前提测建议不一致，请核对最新更正");
  }
  if (latest && (!status.includes("`" + latest.id + "`") || !status.includes(latest.note))) {
    issues.push(`报告缺少最新更正 ${latest.id} 或更正理由，请核对记录`);
  }
  if (status.includes(STALE_NOTICE) || (!historical && !matchesBody(content, decision))) {
    issues.push(`报告提测建议或理由与当前判定不一致，应为「${decision.headline}」，请刷新并复核`);
  }
  return issues;
}

/**
 * Insert the status only when needed. Preserve the cleanup warning above it and
 * leave the historical body untouched when updating or removing the notice.
 */
export function syncReportStatusBlock(
  runDir: string,
  roundObj: RunRound,
  mode: "amend" | "facts" = "amend",
): { reportPath: string; updated: boolean } {
  const reportPath = join(runDir, `report-${roundObj.round}.md`);
  if (!existsSync(reportPath)) {
    return { reportPath, updated: false };
  }

  const content = readFileSync(reportPath, "utf8");
  const startIdx = content.indexOf(STATUS_START_MARKER);
  const endIdx = content.indexOf(STATUS_END_MARKER);
  const hasBlock = startIdx >= 0 && endIdx > startIdx;
  if (mode === "facts" && !hasGeneratedDecision(content) &&
      !(hasBlock && content.includes("<!-- selftest:narrative:verdict:start -->"))) {
    return { reportPath, updated: false };
  }
  const decision = readRoundDecision({ runDir, round: roundObj, reportMarkdown: content });
  const block = renderStatusBlock(roundObj, decision, mode === "amend" ? "amend"
    : matchesBody(content.replace(/\r\n/g, "\n"), decision) ? "current" : "stale");

  // Don't rewrite a previously signed empty slot on a no-op facts sync.
  if (!block && (!hasBlock || !content.slice(startIdx + STATUS_START_MARKER.length, endIdx).trim())) {
    return { reportPath, updated: false };
  }
  let nextContent: string;
  if (hasBlock) {
    const after = content.slice(endIdx + STATUS_END_MARKER.length);
    nextContent = content.slice(0, startIdx) + (block ? block + after : after.replace(/^(?:\r?\n){1,2}/, ""));
  } else if (hasGeneratedDecision(content) && content.includes("\n" + decisionHeading)) {
    const offset = content.indexOf("\n" + decisionHeading) + 1;
    nextContent = content.slice(0, offset) + block + "\n\n" + content.slice(offset);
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

  if (nextContent === content) return { reportPath, updated: false };
  atomicWriteFile(reportPath, nextContent);
  return { reportPath, updated: true };
}
