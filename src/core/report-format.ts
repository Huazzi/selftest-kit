// One format marker identifies the generated report, even when it has no optional sections.
export const deliveryMarker = "<!-- selftest:delivery:v2 -->";
export const decisionHeading = "## 1. 结论摘要";
export const legacyDecisionMarker = "<!-- selftest:decision -->";

export function hasGeneratedDecision(markdown: string) {
  return markdown.includes(deliveryMarker) || markdown.includes(legacyDecisionMarker);
}
