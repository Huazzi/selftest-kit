// One format marker identifies the generated report, even when it has no optional sections.
export const deliveryMarker = "<!-- selftest:delivery:v3 -->";
export const decisionHeading = "## 1. 结论摘要";
export const legacyDecisionMarker = "<!-- selftest:decision -->";

export function hasGeneratedDecision(markdown: string) {
  return markdown.includes("<!-- selftest:delivery:") || markdown.includes(legacyDecisionMarker);
}

export function currentReportFormat(markdown: string) {
  // Supplemental evidence and hand-written notes may follow the generated footer.
  const footer = markdown.indexOf("## 数据清理与附件索引");
  return footer >= 0 && markdown.indexOf(deliveryMarker) > footer && markdown.split("<!-- selftest:delivery:").length === 2;
}
