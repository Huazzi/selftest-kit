import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import {
  type BrowserDriver,
  type PhaseMetricBucket,
  type RoundMetrics,
  type StepLogEntry,
  StepLogEntrySchema,
  type StepPhase,
} from "./schemas.js";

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

export function summarizeStepLog(entries: StepLogEntry[]): RoundMetrics {
  const phases: StepPhase[] = ["prep", "exec", "evidence", "recover"];
  const msByPhase: Record<StepPhase, number> = {
    prep: 0,
    exec: 0,
    evidence: 0,
    recover: 0,
  };
  const breakdown: Record<StepPhase, PhaseMetricBucket> = {
    prep: { steps: 0, failed: 0, retries: 0, durationSec: 0 },
    exec: { steps: 0, failed: 0, retries: 0, durationSec: 0 },
    evidence: { steps: 0, failed: 0, retries: 0, durationSec: 0 },
    recover: { steps: 0, failed: 0, retries: 0, durationSec: 0 },
  };

  let detectedDriver: BrowserDriver | undefined;
  let apiStepsTotal = 0;
  let apiStepsFailed = 0;
  let apiMs = 0;

  for (const e of entries) {
    if (e.kind === "api") {
      if (e.phase !== "prep") {
        apiStepsTotal += 1;
        if (!e.ok) apiStepsFailed += 1;
        apiMs += e.durationMs;
      }
      continue;
    }

    const bucket = breakdown[e.phase];
    bucket.steps += 1;
    if (!e.ok) bucket.failed += 1;
    if (e.retry) bucket.retries += 1;
    msByPhase[e.phase] += e.durationMs;
    if (!detectedDriver && e.driver) {
      detectedDriver = e.driver;
    }
  }

  for (const p of phases) {
    breakdown[p].durationSec = Number((msByPhase[p] / 1000).toFixed(1));
  }

  // Execution totals exclude `prep` so one-time login/setup work never skews driver efficiency comparison
  const execPhases: StepPhase[] = ["exec", "evidence", "recover"];
  const uiStepsTotal = execPhases.reduce(
    (sum, p) => sum + breakdown[p].steps,
    0,
  );
  const uiStepsFailed = execPhases.reduce(
    (sum, p) => sum + breakdown[p].failed,
    0,
  );
  const uiStepsRetries = execPhases.reduce(
    (sum, p) => sum + breakdown[p].retries,
    0,
  );
  const execMs = execPhases.reduce((sum, p) => sum + msByPhase[p], 0);

  return {
    ...(detectedDriver ? { browserDriver: detectedDriver } : {}),
    durationSec: Number((execMs / 1000).toFixed(1)),
    uiStepsTotal,
    uiStepsFailed,
    uiStepsRetries,
    ...(apiStepsTotal > 0
      ? {
          apiStepsTotal,
          apiStepsFailed,
          apiDurationSec: Number((apiMs / 1000).toFixed(1)),
        }
      : {}),
    phaseBreakdown: breakdown,
  };
}
