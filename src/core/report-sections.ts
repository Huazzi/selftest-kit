import { isActiveDefect, renderDefectBrief, type StoredDefect } from "./defect-store.js";
import { blockedRetestNote, coreFollowUps, coreRiskTable, orderedDefects, type RoundDecision } from "./round-decision.js";

export function reportDefects(decision: RoundDecision, defects: StoredDefect[]) {
  const notes = new Map(decision.activeDefects.map(card => [card.id, blockedRetestNote(card)]));
  return orderedDefects(decision, defects).map(defect => {
    const note = notes.get(defect.id);
    return note && !defect.acceptance.includes(note)
      ? { ...defect, acceptance: [...defect.acceptance, note] } : defect;
  });
}

export function problemSection(decision: RoundDecision, defects: StoredDefect[], handCards = "") {
  const cards = [
    ...defects.filter(isActiveDefect).map(renderDefectBrief),
    ...decision.uncardedFailures.map(({ caseId, assertionIds, observation }) =>
      ["- 失败场景 " + [caseId, ...assertionIds].join("/"), observation, "待归并为缺陷"].filter(Boolean).join(" · ")),
    handCards,
    !defects.length && !handCards && decision.uncardedFailures.length &&
      "<存在失败场景，请在此按产品短卡片格式逐项列出独立缺陷 [BUG-01] 及核心证据链接>",
  ].filter(Boolean);
  return cards.length ? ["## 2. 待处理问题（产品视角）", ...cards].join("\n\n") : "";
}

export function blockerSection(decision: RoundDecision) {
  return decision.blockedRisks.length ? "## 3. 核心验证受阻\n\n" + coreRiskTable(decision).markdownTable : "";
}

export function followUpSection(decision: RoundDecision, round: string) {
  const rows = coreFollowUps(decision);
  if (!rows.length) return "";
  return [
    "### 1.2 核心验证跟进", "",
    "| 位置 | 未验证行为 | 原因 | 下一步 |",
    "| --- | --- | --- | --- |",
    ...rows.map(({ location, behavior, reason, next, defectId }) => {
      const action = defectId ? "[" + next + "](report-" + round + ".md#2-待处理问题产品视角)" : next;
      const cells = [location, behavior, reason, action].map(s => s?.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "—");
      return "| " + cells.join(" | ") + " |";
    }),
  ].join("\n");
}

// Compare only machine-owned sections. Ordering and multiplicity matter, whitespace between sections does not.
export function matchesSection(markdown: string, heading: RegExp, expected: string, level = 2) {
  const sections = markdown.replace(/\r\n/g, "\n").split(level === 2 ? /(?=^## )/m : /(?=^#{2,3} )/m);
  const found = sections.filter(section => heading.test(section));
  return expected ? found.length === 1 && found[0]!.trimEnd() === expected.trimEnd() : !found.length;
}
