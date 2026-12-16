import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type CharterLintResult,
  lintCharterMarkdown,
} from "../core/charter-linter.js";
import { loadConfig } from "../core/config.js";
import { requirementCoverage } from "../core/core-coverage.js";
import { findRunDir } from "../core/run-store.js";
import { CliError } from "../utils/output.js";

export interface CharterLintCommandResult extends CharterLintResult {
  runId: string;
  charterPath: string;
  reqCoverage: ReturnType<typeof requirementCoverage>;
}

export function charterLintCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  targetMin?: number;
}): CharterLintCommandResult {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const charterPath = join(runDir, "charter.md");

  if (!existsSync(charterPath)) {
    throw new CliError(`charter.md not found at ${charterPath}`, 1);
  }

  const content = readFileSync(charterPath, "utf8");
  const result = lintCharterMarkdown(content, { targetMin: params.targetMin });

  return {
    runId: params.runId,
    charterPath,
    reqCoverage: requirementCoverage(runDir, result),
    ...result,
  };
}
