import { ActivityCategorySchema, type RoundMetrics, type StepCategory, type StepLogEntry } from "./schemas.js";
import { computeRoundPace, stepInterval } from "./step-log.js";
import { CliError } from "../utils/output.js";

export interface StepContext {
  worker?: string;
  group?: string;
  testCase?: string;
  category?: string;
}

export function stepContext(params: StepContext, fallback?: StepCategory) {
  const { worker, group, testCase, category } = params;
  if (category === "external" && fallback !== "external") throw new CliError("Use --activity --action external for global waits", 2);
  if (category !== undefined && !ActivityCategorySchema.safeParse(category).success) {
    throw new CliError("Expected --category " + ActivityCategorySchema.options.join("|"), 2);
  }
  return { worker, group, case: testCase, category: (category as StepCategory | undefined) ?? fallback };
}

export function categoryOf(e: Pick<StepLogEntry, "category" | "kind" | "phase" | "action">): StepCategory | undefined {
  if (e.category) return e.category;
  if (e.kind === "cmd") {
    if (e.action === "verify") return "report";
    if (e.action === "fixture") return "data";
    if (e.action === "recovery" || e.action.startsWith("db-")) return "env";
    return ActivityCategorySchema.safeParse(e.action).data;
  }
  if (e.phase === "recover") return "env";
  if (e.phase === "evidence") return "evidence";
  return e.kind === "api" ? "api" : "ui";
}

type Timing = NonNullable<RoundMetrics["timing"]>;
type Window = NonNullable<Timing["after"]>;
type Span = { start: number; end: number };
type Activity = Span & { category: StepCategory; worker: string; command: boolean };

// Sweep each execution segment separately. On one worker a specific command owns
// its time inside a longer activity. Across workers each category counts once.
function summarizeWindows(windows: Span[], activities: Activity[]): Window {
  const categoryMs = new Map<StepCategory, number>();
  let wall = 0, missing = 0;
  const gaps: Window["longestGaps"] = [];
  for (const { start, end } of windows) {
    wall += end - start;
    const edges = activities.filter(a => a.start < end && a.end > start).flatMap(a => [
      { at: Math.max(start, a.start), begin: true, a },
      { at: Math.min(end, a.end), begin: false, a },
    ]).sort((x, y) => x.at - y.at);
    const active = new Set<Activity>();
    let prev = start;
    function advance(at: number) {
      if (at <= prev) return;
      const owners = new Map<string, Activity>();
      for (const a of active) {
        const b = owners.get(a.worker);
        if (!b || (a.command !== b.command ? a.command : a.end - a.start < b.end - b.start)) {
          owners.set(a.worker, a);
        }
      }
      // A global external wait is deducted once, consistent with run pace.
      const categories = [...active].some(a => a.category === "external")
        ? new Set<StepCategory>(["external"])
        : new Set([...owners.values()].map(a => a.category));
      if (!categories.size) {
        missing += at - prev;
        gaps.push({ from: new Date(prev).toISOString(), to: new Date(at).toISOString(), seconds: (at - prev) / 1000 });
      }
      for (const c of categories) categoryMs.set(c, (categoryMs.get(c) ?? 0) + at - prev);
      prev = at;
    }
    for (const { at, begin, a } of edges) {
      advance(at);
      if (begin) active.add(a);
      else active.delete(a);
    }
    advance(end);
  }
  return {
    wallSec: wall / 1000, netSec: (wall - (categoryMs.get("external") ?? 0)) / 1000,
    categorySec: Object.fromEntries([...categoryMs].map(([c, ms]) => [c, ms / 1000])),
    unaccountedSec: missing / 1000,
    longestGaps: gaps.sort((a, b) => b.seconds - a.seconds).slice(0, 5),
  };
}

// Never copy arbitrary command arguments, paths, or notes into reports.
function commandName(e: StepLogEntry) {
  if (e.kind === "api") return "api request " + (/^(GET|POST|PUT|DELETE|PATCH)\b/.exec(e.action)?.[0] ?? "");
  if (e.kind === "cmd") return "api batch";
  const verb = /^agent-browser (?:\[[^\]]+\] )?([a-z-]+)\b/.exec(e.action)?.[1];
  return verb ? "agent-browser " + verb : "exec";
}

export function detailedTiming(entries: StepLogEntry[], startedAt: string): Timing {
  const activities: Activity[] = [];
  const outputs: Timing["largestOutputs"] = [];
  const pending = new Set<string>();
  let lastBusiness: number | undefined, verified: number | undefined;
  for (const e of entries) {
    const { start, end } = stepInterval(e);
    const category = categoryOf(e);
    if (e.operationId && e.event === "begin") pending.add(e.operationId);
    if (e.operationId && e.event === "end") pending.delete(e.operationId);
    if (e.outputBytes !== undefined && Number.isFinite(Date.parse(e.ts))) {
      outputs.push({ command: commandName(e), bytes: e.outputBytes, ts: new Date(e.ts).toISOString() });
    }
    if (e.kind === "cmd" && (e.action === "resume" || e.action === "start")) verified = undefined;
    if (e.kind === "cmd" && e.action === "verify") verified = e.ok ? end : undefined;
    if (e.action !== "api-batch" && category && ["ui", "api", "data", "db"].includes(category) && e.event !== "begin") {
      lastBusiness = Math.max(lastBusiness ?? end, end);
    }
    if (category && end > start) {
      activities.push({ start, end, category, worker: e.worker ?? "", command: e.kind !== "cmd" });
    }
  }
  const result: Timing = {
    unfinished: pending.size,
    outputBytes: outputs.length ? outputs.reduce((sum, o) => sum + o.bytes, 0) : undefined,
    largestOutputs: outputs.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
  };
  const marker = entries.find(e => e.kind === "cmd" && (e.action === "start" || e.action === "resume"));
  const pace = computeRoundPace(entries, { live: false });
  if (!marker || !pace) return result;
  result.boundary = pace.segments[0]!.kind;
  const confirmed = Date.parse(marker.ts);
  const start = Math.min(Date.parse(startedAt), Date.parse(pace.timeline.firstStart));
  if (Number.isFinite(start)) result.before = summarizeWindows([{ start, end: confirmed }], activities);
  const segments = pace.segments.map(s => ({ start: Date.parse(s.start), end: Date.parse(s.end) }));
  result.after = summarizeWindows(segments, activities);
  result.interSegmentWaitSec = pace.interSegmentWaitSec;
  if (verified !== undefined && lastBusiness !== undefined && lastBusiness >= confirmed && verified >= lastBusiness) {
    const reporting = segments.map(s => ({ start: Math.max(lastBusiness, s.start), end: Math.min(verified, s.end) }));
    result.reportStageSec = summarizeWindows(reporting.filter(s => s.end > s.start), activities).netSec;
  }
  return result;
}
