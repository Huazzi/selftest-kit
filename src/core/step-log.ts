import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { reviewCore } from "./core-coverage.js";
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

type Interval = { start: number; end: number };

function mergeIntervals(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const { start, end } of [...intervals].sort((a, b) => a.start - b.start)) {
    if (end <= start) continue;
    const prev = merged.at(-1);
    if (prev && start <= prev.end) prev.end = Math.max(prev.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

function overlapMs(intervals: Interval[], start: number, end: number): number {
  return intervals.reduce((sum, i) =>
    sum + Math.max(0, Math.min(end, i.end) - Math.max(start, i.start)), 0);
}

// The API logger timestamps requests at start, exec and log-step at completion.
function stepInterval({ ts, durationMs, kind }: StepLogEntry): Interval {
  const start = Date.parse(ts) - (kind === "api" ? 0 : durationMs);
  return { start, end: start + durationMs };
}

// Merge intervals: concurrent role sessions must not inflate wall-clock coverage.
export function stepTimeline(entries: StepLogEntry[]): RoundMetrics["timeline"] {
  const intervals = entries.map(stepInterval).sort((a, b) => a.start - b.start);
  if (!intervals.length || intervals.some(i => !Number.isFinite(i.start))) return;

  const first = intervals[0]!.start;
  let end = first;
  let idle = 0;
  const iso = (ms: number) => new Date(ms).toISOString();
  const gaps = [];
  for (const i of intervals) {
    const gap = i.start - end;
    if (gap > 0) idle += gap;
    if (gap >= 120000) gaps.push({ from: iso(end), to: iso(i.start), seconds: gap / 1000 });
    end = Math.max(end, i.end);
  }
  const activitySec: Record<string, number> = {};
  for (const e of entries) {
    if (e.kind !== "cmd") continue;
    const label = activityNames.find(name => name === e.action) ?? "other";
    activitySec[label] = (activitySec[label] ?? 0) + e.durationMs / 1000;
  }
  return {
    firstStart: iso(first), lastEnd: iso(end), spanSec: (end - first) / 1000,
    recordedSec: (end - first - idle) / 1000, unaccountedSec: idle / 1000,
    gapsOver120Count: gaps.length,
    gapsOver120Sec: gaps.reduce((sum, gap) => sum + gap.seconds, 0),
    longestGaps: gaps.sort((a, b) => b.seconds - a.seconds).slice(0, 5),
    activitySec,
  };
}

export const activityNames = ["start", "db", "db-down", "db-probe", "db-ready", "fixture", "recovery", "external", "analysis", "report"];

// DBHub lives in the agent's MCP session. Only explicit recovery events change this state.
export function dbRecovery(entries: StepLogEntry[]) {
  let attempts = 0, paused = false, verified = false;
  for (const e of entries) {
    if (e.kind !== "cmd") continue;
    if (e.action === "db-down") {
      paused = true;
      verified = false;
    } else if (paused && e.action === "db-probe") {
      attempts++;
      verified = e.ok;
    } else if (paused && verified && e.action === "db-ready" && e.ok) {
      paused = false;
      attempts = 0;
    }
  }
  if (!paused) return undefined;
  const next = verified ? "reconcile" : attempts >= 2 ? "read-only" : "probe";
  const message = {
    probe: "暂停依赖 DB 的写入。在同一测试源复验 SELECT 1 和最小目标查询，记录 db-probe。",
    "read-only": "两轮探测失败，停止反复重试。继续独立只读断言，连接恢复后再核验。",
    reconcile: "已复验目标查询。对照在途写入和账本补登记，确认一致后记录 db-ready，勿重放写请求。",
  }[next];
  return { attempts, next, message };
}

export type PaceAction = "continue" | "core-only" | "report" | "over-limit";

export interface PaceHint {
  coreWarning?: string;
  dbRecovery?: ReturnType<typeof dbRecovery>;
  elapsedMin: number;
  targetMin: number;
  remainingMin: number;
  externalWaitMin: number;
  action: PaceAction;
}

export interface ComputedPace {
  dbRecovery?: ReturnType<typeof dbRecovery>;
  live: boolean;
  start: string;
  targetMin: number;
  elapsedSec: number;
  rawElapsedSec: number;
  externalWaitSec: number;
  targetSec: number;
  remainingSec: number;
  action: PaceAction;
  timeline: NonNullable<RoundMetrics["timeline"]>;
}

export function extractTargetMinFromStartMarker(
  entries: StepLogEntry[],
): number | undefined {
  const marker = entries.find((e) => e.kind === "cmd" && e.action === "start");
  const match = marker?.note?.match(/\btargetMin=(\d+)\b/);
  if (!match?.[1]) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 5 && n <= 120 ? n : undefined;
}

export function computeRoundPace(
  entries: StepLogEntry[],
  options: { live: boolean; targetMin?: number; nowMs?: number },
): ComputedPace | null {
  const timeline = stepTimeline(entries);
  if (!timeline) return null;

  const targetMin =
    options.targetMin ?? extractTargetMinFromStartMarker(entries) ?? 30;
  const marker = entries.find((e) => e.kind === "cmd" && e.action === "start");
  const start = marker?.ts ?? timeline.firstStart;
  const startMs = Date.parse(start);
  const endMs = options.live
    ? (options.nowMs ?? Date.now())
    : Date.parse(timeline.lastEnd);
  const rawElapsedSec = Math.max(0, endMs - startMs) / 1000;

  const external = mergeIntervals(
    entries.filter(e => e.kind === "cmd" && e.action === "external").map(stepInterval),
  );
  const externalWaitMs = overlapMs(external, startMs, endMs);
  const externalWaitSec = externalWaitMs / 1000;
  const elapsedSec = Math.max(0, endMs - startMs - externalWaitMs) / 1000;

  const targetSec = targetMin * 60;
  const overLimitSec = Math.max(50 * 60, targetSec);
  const action: PaceAction =
    elapsedSec >= overLimitSec
      ? "over-limit"
      : elapsedSec >= targetSec * 0.8
        ? "report"
        : elapsedSec >= targetSec * 0.5
          ? "core-only"
          : "continue";

  return {
    live: options.live,
    dbRecovery: dbRecovery(entries),
    start,
    targetMin,
    elapsedSec,
    rawElapsedSec,
    externalWaitSec,
    targetSec,
    remainingSec: Math.max(0, targetSec - elapsedSec),
    action,
    timeline,
  };
}

export function buildPaceHint(pace: ComputedPace, runDir: string, round: string): PaceHint {
  let coreWarning: string | undefined;
  if (pace.action === "report" || pace.action === "over-limit") {
    const reviewed = reviewCore(runDir, round);
    // Avoid noisy "0 passed" warnings during live execution before any coverage matrix is written
    if (reviewed.matrix.rows.length > 0) {
      coreWarning = reviewed.coreCoverage?.warning;
    }
  }
  return {
    dbRecovery: pace.dbRecovery,
    coreWarning,
    elapsedMin: Number((pace.elapsedSec / 60).toFixed(1)),
    targetMin: pace.targetMin,
    remainingMin: Number((pace.remainingSec / 60).toFixed(1)),
    externalWaitMin: Number((pace.externalWaitSec / 60).toFixed(1)),
    action: pace.action,
  };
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
    if (e.kind === "cmd") continue;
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
    timeline: stepTimeline(entries),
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
