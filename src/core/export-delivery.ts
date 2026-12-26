import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { CliError } from "../utils/output.js";
import { readDelivery } from "./delivery.js";
import { isForbiddenExportRelPath } from "./sanitizer.js";
import type { SelftestConfig } from "./schemas.js";

export type ExportDelivery = ReturnType<typeof readDelivery>;

export interface ExportRequest {
  runDir: string;
  round: string;
  config: SelftestConfig;
  expectedRevision?: string;
}

export class ExportRevisionError extends CliError {
  constructor() {
    super("报告版本已变化，请刷新预览后重试。", 2);
  }
}

// The archive also contains private review receipts. Check the destination of evidence symlinks.
export function isExportableEvidence(runDir: string, target: string): boolean {
  try {
    const rel = relative(realpathSync(runDir), realpathSync(target));
    return !isAbsolute(rel) && !isForbiddenExportRelPath(rel) &&
      !/^(?:delivery|charter-review)-R\d+\.json$/i.test(rel);
  } catch {
    return false;
  }
}

// One check before and after rendering, including previews that render all three formats.
export function withExportDelivery<T>(
  { runDir, round, config, expectedRevision }: ExportRequest,
  render: (delivery: ExportDelivery) => T,
): T {
  const delivery = readDelivery(runDir, round, config);
  if (expectedRevision !== undefined && delivery.revision !== expectedRevision) {
    throw new ExportRevisionError();
  }
  const output = render(delivery);
  if (readDelivery(runDir, round, config).revision !== delivery.revision) {
    throw new ExportRevisionError();
  }
  return output;
}

// External documents must not include internal reasons, review notes or reviewer identity.
export function deliveryStamp({ status, reportReview, label, revision }: Pick<
  ExportDelivery, "status" | "reportReview" | "label" | "revision"
>): string {
  const reviewed = reportReview === "current";
  const ready = reviewed && (status === "verified" || status === "limited");
  const review = reviewed ? "报告已审阅" : reportReview === "stale" ? "报告需重审" : "报告未审阅";
  return `${ready ? "" : "仅供预览 · "}${label} · ${review} · 报告版本 ${revision.slice(0, 12)}`;
}
