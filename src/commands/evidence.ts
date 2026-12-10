import { join, resolve } from "node:path";
import { loadConfig } from "../core/config.js";
import {
  type EvidenceVerifyReport,
  verifyRunEvidence,
} from "../core/evidence-verifier.js";
import { findRunDir } from "../core/run-store.js";
import { sanitizeScan, type SanitizeReport } from "../core/sanitizer.js";

export function evidenceSanitizeCommand(params: {
  cwd: string;
  targetPath: string;
}): SanitizeReport {
  const abs = resolve(params.cwd, params.targetPath);
  return sanitizeScan(abs);
}

export function evidenceVerifyCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  reportFile?: string;
}): EvidenceVerifyReport {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  return verifyRunEvidence({
    runDir,
    round: params.round,
    reportFileName: params.reportFile,
  });
}
