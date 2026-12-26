import { observeTool } from "./tool-fingerprint.js";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { type StepLogEntry, StepLogEntrySchema } from "./schemas.js";

export function stepLogPath(runDir: string, round: string): string {
  return join(runDir, `step-log-${round}.jsonl`);
}

export function appendStepLog(
  runDir: string,
  entryInput: StepLogEntry,
): { filePath: string; entry: StepLogEntry } {
  const entry = StepLogEntrySchema.parse(entryInput);
  ensureDir(runDir);
  const filePath = stepLogPath(runDir, entry.round);
  observeTool(runDir,entry.round,entry.driver);
  appendFileSync(filePath, `${JSON.stringify(entry)}\n`, "utf8");
  return { filePath, entry };
}

export function readStepLog(runDir: string, round: string): StepLogEntry[] {
  const filePath = stepLogPath(runDir, round);
  if (!existsSync(filePath)) {
    return [];
  }
  const lines = readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const entries: StepLogEntry[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    try {
      const raw = JSON.parse(lines[i]!);
      entries.push(StepLogEntrySchema.parse(raw));
    } catch (err) {
      throw new CliError(
        `Invalid step-log entry at ${filePath}:${i + 1}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        2,
      );
    }
  }
  return entries;
}
