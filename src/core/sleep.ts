import { execFileSync } from "node:child_process";
import type { StepLogEntry } from "./schemas.js";

export type Interval = { start: number; end: number };

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const { start, end } of intervals.sort((a, b) => a.start - b.start)) {
    if (end <= start) continue;
    const prev = merged.at(-1);
    if (prev && start <= prev.end) prev.end = Math.max(prev.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

export function overlapMs(intervals: Interval[], start: number, end: number): number {
  return intervals.reduce((sum, i) =>
    sum + Math.max(0, Math.min(end, i.end) - Math.max(start, i.start)), 0);
}

// Only completed Sleep records. DarkWake is a period when the agent can run.
export function parsePowerLog(log: string, from: number, to: number): Interval[] {
  const intervals: Interval[] = [];
  for (const line of log.split("\n")) {
    const m = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) ([+-]\d{4})\s+Sleep\s+Entering Sleep state\b.*?\s(\d+) secs?\s*$/.exec(line);
    if (!m) continue;
    const start = Date.parse(`${m[1]}T${m[2]}${m[3]}`);
    const end = start + Number(m[4]) * 1000;
    if (start < to && end > from) {
      intervals.push({ start: Math.max(from, start), end: Math.min(to, end) });
    }
  }
  return mergeIntervals(intervals);
}

// Never infer sleep from an idle gap. Query the large power log only after a wake.
export function recentSleep(entries: StepLogEntry[], now: number): Interval[] {
  const marker = entries.find(e => e.kind === "cmd" && e.action === "start");
  if (process.platform !== "darwin" || !marker?.monitorSleep) return [];
  const last = entries.reduce((t, e) => e.kind === "cmd" && e.action === "sleep" ? t :
    Math.max(t, Date.parse(e.ts) + (e.kind === "api" ? e.durationMs : 0)), Date.parse(marker.ts));
  try {
    const wake = execFileSync("/usr/sbin/sysctl", ["-n", "kern.waketime"], {
      encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"],
    });
    const seconds = /sec\s*=\s*(\d+)/.exec(wake)?.[1];
    if (seconds && Number(seconds) * 1000 <= last) return [];
    const log = execFileSync("/usr/bin/pmset", ["-g", "log"], {
      encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parsePowerLog(log, last, now);
  } catch {
    // Timing diagnostics must never interrupt a write or expose system log contents.
    process.stderr.write("[selftest] 无法读取系统睡眠记录，保留墙钟时间，请核对后补记 sleep。\n");
    return [];
  }
}
