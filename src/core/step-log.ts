import { observeTool } from "./tool-fingerprint.js";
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

// Planning and approval timers can exist before the first execution step.
export function isExecutionStep(e: StepLogEntry): boolean {
  return !(e.kind === "cmd" && (e.category === "plan" || e.category === "external"));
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

export function windowOverlapMs(entries: StepLogEntry[], start: number, end: number) {
  return overlapMs(mergeIntervals(entries.map(stepInterval)), start, end);
}

// The API logger timestamps requests at start, exec and log-step at completion.
export function stepInterval({ ts, durationMs, kind }: StepLogEntry): Interval {
  const start = Date.parse(ts) - (kind === "api" ? 0 : durationMs);
  return { start, end: start + durationMs };
}

// Intersect with the manual window and union nested browser/API spans.
export function activityOverlap(entries: StepLogEntry[], start: number, end: number, worker?: string) {
  const spans = entries.filter(e => e.worker === worker && e.kind !== "cmd")
    .map(stepInterval).filter(s => s.end > start && s.start < end && s.end > s.start)
    .sort((a,b)=>a.start-b.start);
  let cursor=start, overlapMs=0;
  for (const span of spans) {
    overlapMs += Math.max(0,Math.min(end,span.end)-Math.max(cursor,span.start));
    cursor=Math.max(cursor,span.end);
  }
  return { commands: spans.length, wallMs:end-start, overlapMs, exclusiveMs:end-start-overlapMs };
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
    if (e.kind !== "cmd" || e.action==="api-batch" || e.action==="act-seq") continue;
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

export const activityNames = ["start", "resume", "plan", "data", "env", "db", "db-down", "db-probe", "db-ready", "fixture", "recovery", "external", "analysis", "report"];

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

export interface PaceSegment {
  index: number;
  kind: "start" | "resume";
  start: string;
  end: string;
  targetMin: number;
  elapsedSec: number;
  rawElapsedSec: number;
  externalWaitSec: number;
  remainingSec: number;
  action: PaceAction;
}

export interface PaceHint {
  coreWarning?: string;
  dbRecovery?: ReturnType<typeof dbRecovery>;
  segmentIndex?: number;
  totalSegments?: number;
  totalActiveMin?: number;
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
  segmentIndex: number;
  segments: PaceSegment[];
  totalActiveSec: number;
  interSegmentWaitSec: number;
  timeline: NonNullable<RoundMetrics["timeline"]>;
}

function extractTargetMinFromMarker(entry?: StepLogEntry): number | undefined {
  const match = entry?.note?.match(/\btargetMin=(\d+)\b/);
  if (!match?.[1]) return undefined;
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 5 && n <= 120 ? n : undefined;
}

export function extractTargetMinFromStartMarker(
  entries: StepLogEntry[],
): number | undefined {
  // Prefer the latest start/resume marker with an explicit targetMin, falling back to start
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    if (e.kind === "cmd" && (e.action === "resume" || e.action === "start")) {
      const n = extractTargetMinFromMarker(e);
      if (n !== undefined) return n;
    }
  }
  return undefined;
}

/**
 * Detects whether an incoming action is an automatic retry of the same command
 * that failed within the recent window (default 60s).
 */
export function detectImplicitRetry(
  entries: StepLogEntry[],
  action: string,
  nowMs: number,
  windowMs = 60_000,
): boolean {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]!;
    const tsMs = Date.parse(e.ts);
    if (!Number.isFinite(tsMs)) continue;
    if (nowMs - tsMs > windowMs) break;
    if (e.action === action) {
      return !e.ok;
    }
  }
  return false;
}

function classifyPaceAction(elapsedSec: number, targetSec: number): PaceAction {
  const overLimitSec = Math.max(50 * 60, targetSec);
  return elapsedSec >= overLimitSec
    ? "over-limit"
    : elapsedSec >= targetSec * 0.85
      ? "report"
      : elapsedSec >= targetSec * 0.5
        ? "core-only"
        : "continue";
}

export function computeRoundPace(
  entries: StepLogEntry[],
  options: { live: boolean; targetMin?: number; nowMs?: number },
): ComputedPace | null {
  const timeline = stepTimeline(entries);
  if (!timeline) return null;

  const external = mergeIntervals(
    entries.filter(e => e.kind === "cmd" && e.action === "external").map(stepInterval),
  );

  // Collect segment boundaries: first `start` (if present) + every `resume`
  const markerIndices: Array<{ idx: number; kind: "start" | "resume"; entry: StepLogEntry }> = [];
  let sawStart = false;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]!;
    if (e.kind !== "cmd") continue;
    if (e.action === "start" && !sawStart) {
      sawStart = true;
      markerIndices.push({ idx: i, kind: "start", entry: e });
    } else if (e.action === "resume") {
      markerIndices.push({ idx: i, kind: "resume", entry: e });
    }
  }

  const lastEndMs = options.live
    ? (options.nowMs ?? Date.now())
    : Date.parse(timeline.lastEnd);

  const segments: PaceSegment[] = [];
  if (markerIndices.length <= 1) {
    const marker = markerIndices[0]?.entry;
    const targetMin =
      options.targetMin ?? extractTargetMinFromMarker(marker) ?? 30;
    const start = marker?.ts ?? timeline.firstStart;
    const startMs = Date.parse(start);
    const endMs = Math.max(startMs, lastEndMs);
    const rawElapsedSec = Math.max(0, endMs - startMs) / 1000;
    const externalWaitMs = overlapMs(external, startMs, endMs);
    const externalWaitSec = externalWaitMs / 1000;
    const elapsedSec = Math.max(0, endMs - startMs - externalWaitMs) / 1000;
    const targetSec = targetMin * 60;
    segments.push({
      index: 1,
      kind: markerIndices[0]?.kind ?? "start",
      start,
      end: new Date(endMs).toISOString(),
      targetMin,
      elapsedSec,
      rawElapsedSec,
      externalWaitSec,
      remainingSec: Math.max(0, targetSec - elapsedSec),
      action: classifyPaceAction(elapsedSec, targetSec),
    });
  } else {
    let prevTargetMin = 30;
    for (let s = 0; s < markerIndices.length; s += 1) {
      const cur = markerIndices[s]!;
      const next = markerIndices[s + 1];
      const isLast = !next;
      const startMs = Date.parse(cur.entry.ts);
      // For non-final segments, end at the last event before the next `resume` marker
      let segEndMs = startMs;
      if (isLast) {
        segEndMs = Math.max(startMs, lastEndMs);
      } else {
        for (let j = cur.idx; j < next.idx; j += 1) {
          const iv = stepInterval(entries[j]!);
          if (Number.isFinite(iv.end)) {
            segEndMs = Math.max(segEndMs, iv.end);
          }
        }
      }
      const markerTarget = extractTargetMinFromMarker(cur.entry);
      const targetMin = isLast
        ? (options.targetMin ?? markerTarget ?? prevTargetMin)
        : (markerTarget ?? prevTargetMin);
      prevTargetMin = targetMin;

      const rawElapsedSec = Math.max(0, segEndMs - startMs) / 1000;
      const externalWaitMs = overlapMs(external, startMs, segEndMs);
      const externalWaitSec = externalWaitMs / 1000;
      const elapsedSec = Math.max(0, segEndMs - startMs - externalWaitMs) / 1000;
      const targetSec = targetMin * 60;
      segments.push({
        index: s + 1,
        kind: cur.kind,
        start: cur.entry.ts,
        end: new Date(segEndMs).toISOString(),
        targetMin,
        elapsedSec,
        rawElapsedSec,
        externalWaitSec,
        remainingSec: Math.max(0, targetSec - elapsedSec),
        action: classifyPaceAction(elapsedSec, targetSec),
      });
    }
  }

  let interSegmentWaitSec = 0;
  for (let i = 1; i < segments.length; i += 1) {
    const prevEnd = Date.parse(segments[i - 1]!.end);
    const curStart = Date.parse(segments[i]!.start);
    if (Number.isFinite(prevEnd) && Number.isFinite(curStart) && curStart > prevEnd) {
      interSegmentWaitSec += (curStart - prevEnd) / 1000;
    }
  }

  const totalActiveSec = segments.reduce((sum, seg) => sum + seg.elapsedSec, 0);
  const active = segments[segments.length - 1]!;
  const targetSec = active.targetMin * 60;

  return {
    live: options.live,
    dbRecovery: dbRecovery(entries),
    start: active.start,
    targetMin: active.targetMin,
    elapsedSec: active.elapsedSec,
    rawElapsedSec: active.rawElapsedSec,
    externalWaitSec: active.externalWaitSec,
    targetSec,
    remainingSec: active.remainingSec,
    action: active.action,
    segmentIndex: active.index,
    segments,
    totalActiveSec,
    interSegmentWaitSec,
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
    ...(pace.segments.length > 1
      ? {
          segmentIndex: pace.segmentIndex,
          totalSegments: pace.segments.length,
          totalActiveMin: Number((pace.totalActiveSec / 60).toFixed(1)),
        }
      : {}),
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
    // Legacy manual report markers are neither browser steps nor verified endpoints.
    if (!e.kind && e.action === "verify" && e.category === "report") continue;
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
