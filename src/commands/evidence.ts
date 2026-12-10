import { resolve } from "node:path";
import { sanitizeScan, type SanitizeReport } from "../core/sanitizer.js";

export function evidenceSanitizeCommand(params: {
  cwd: string;
  targetPath: string;
}): SanitizeReport {
  const abs = resolve(params.cwd, params.targetPath);
  return sanitizeScan(abs);
}
