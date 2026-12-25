import { ActivityCategorySchema, type RoundMetrics, type StepCategory, type StepLogEntry } from "./schemas.js";
import { computeRoundPace, stepInterval, windowOverlapMs } from "./step-log.js";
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
type Endpoint = NonNullable<Window["longestGaps"][number]["left"]>;
type Activity = Span & { category: StepCategory; worker: string; command: boolean; endpoint: Endpoint; ui: boolean };

function gapEndpoint(e: StepLogEntry, step: number, category: StepCategory): Endpoint {
  const command = e.kind === "cmd" ? (e.action === "verify" ? "verify" : category) : commandName(e);
  const testCase = e.case && /^(?:SC|TC|API|UI)-\d{1,6}$/i.test(e.case) ? e.case : undefined;
  return { step, command, ...(testCase ? { case: testCase } : {}) };
}

// Sweep each execution segment separately. On one worker a specific command owns
// its time inside a longer activity. Across workers each category counts once.
function summarizeWindows(windows: Span[], activities: Activity[]): Window {
  const categoryMs = new Map<StepCategory, number>();
  let wall = 0, missing = 0;
  const gaps: Window["longestGaps"] = [];
  const bucket = () => ({ count: 0, ms: 0 });
  const under5 = bucket(), from5To30 = bucket(), atLeast30 = bucket(), sameCaseUi = bucket();
  const total = (b: ReturnType<typeof bucket>) => ({ count: b.count, seconds: b.ms / 1000 });
  for (const { start, end } of windows) {
    wall += end - start;
    const edges = activities.filter(a => a.start < end && a.end > start).flatMap(a => [
      { at: Math.max(start, a.start), begin: true, a },
      { at: Math.min(end, a.end), begin: false, a },
    ]).sort((x, y) => x.at - y.at);
    const active = new Set<Activity>();
    let prev = start;
    let left: Activity | undefined;
    function advance(at: number, right?: Activity) {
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
        const ms = at - prev;
        missing += ms;
        const band = ms < 5000 ? under5 : ms < 30000 ? from5To30 : atLeast30;
        band.count++;
        band.ms += ms;
        if (left?.ui && right?.ui && left.endpoint.case && left.endpoint.case === right.endpoint.case &&
            left.worker === right.worker) {
          sameCaseUi.count++;
          sameCaseUi.ms += ms;
        }
        gaps.push({
          from: new Date(prev).toISOString(), to: new Date(at).toISOString(), seconds: ms / 1000,
          left: left?.endpoint, right: right?.endpoint,
        });
      }
      for (const c of categories) categoryMs.set(c, (categoryMs.get(c) ?? 0) + at - prev);
      prev = at;
    }
    for (const { at, begin, a } of edges) {
      advance(at, begin ? a : undefined);
      if (begin) active.add(a);
      else {
        active.delete(a);
        left = a;
      }
    }
    advance(end);
  }
  return {
    wallSec: wall / 1000, netSec: (wall - (categoryMs.get("external") ?? 0)) / 1000,
    categorySec: Object.fromEntries([...categoryMs].map(([c, ms]) => [c, ms / 1000])),
    unaccountedSec: missing / 1000,
    gapStats: {
      under5: total(under5), from5To30: total(from5To30), atLeast30: total(atLeast30),
      sameCaseUi: total(sameCaseUi),
    },
    longestGaps: gaps.sort((a, b) => b.seconds - a.seconds).slice(0, 5),
  };
}

// Never copy arbitrary command arguments, paths, or notes into reports.
function commandName(e: StepLogEntry) {
  if (e.action.startsWith("agent-browser act-seq ")) return "exec act-seq";
  if (e.kind === "api") return "api request " + (/^(GET|POST|PUT|DELETE|PATCH)\b/.exec(e.action)?.[0] ?? "");
  if (e.kind === "cmd") return e.action === "act-seq" ? "exec act-seq" : "api batch";
  const verb = /^agent-browser (?:\[[^\]]+\] )?([a-z-]+)\b/.exec(e.action)?.[1];
  return verb ? "agent-browser " + verb : "exec";
}

export function detailedTiming(entries: StepLogEntry[], startedAt: string): Timing {
  const activities: Activity[] = [];
  const outputs: Timing["largestOutputs"] = [];
  const pending = new Set<string>();
  let lastBusiness: number | undefined, verified: number | undefined;
  for (const [index, e] of entries.entries()) {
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
      activities.push({
        start, end, category, worker: e.worker ?? "", command: e.kind !== "cmd",
        endpoint: gapEndpoint(e, index + 1, category), ui: e.kind !== "cmd" && e.kind !== "api" && category === "ui",
      });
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

// These are diagnostics, never corrections to the recorded time.
export function shortActivity(e: Pick<StepLogEntry, "event" | "category" | "durationMs">) {
  return e.event === "end" && (e.category === "db" || e.category === "data") && e.durationMs < 1000;
}

export function executionDiagnostics(entries: StepLogEntry[], sealedAt?: string) {
  const marker = entries.reduce((last,e,i) => e.kind === "cmd" && ["start", "resume"].includes(e.action) ? i : last, -1);
  const segment = marker < 0 ? [] : entries.slice(marker);
  const verified = segment.find(e => e.kind === "cmd" && e.action === "verify" && e.ok);
  const firstVerifiedAt = verified?.ts;
  const start = Date.parse(firstVerifiedAt ?? "");
  const end = Date.parse(sealedAt ?? "");
  const validSeal = Number.isFinite(end) && end >= start && segment.every(e => stepInterval(e).end <= end);
  const archives = entries.flatMap(e => e.archive ? [e.archive] : []);
  const proofs = archives.flatMap(a => a.proofs);
  const waits = segment.filter(e => e.kind === "cmd" && e.action === "external" && e.event === "end" &&
    segment.some(b => b.event === "begin" && b.action === "external" && b.operationId === e.operationId &&
      Date.parse(b.ts) === stepInterval(e).start));
  const short = segment.filter(shortActivity);
  return {
    firstVerifiedAt,
    ...(validSeal && {
      sealedAt, postVerifyWallSec: (end - start) / 1000,
      pairedExternalSec: windowOverlapMs(waits, start, end) / 1000,
    }),
    shortActivities: { db: short.filter(e => e.category === "db").length, data: short.filter(e => e.category === "data").length },
    ...(archives.length && {network: {
      attempts: archives.length, noMatch: archives.filter(a => !a.proofs.length).length,
      missing: archives.reduce((n,a) => n + a.missing, 0),
      matched: proofs.length, saved: proofs.filter(p => p.file).length,
      available: proofs.filter(p => p.bodyStatus === "available").length,
    }}),
  };
}
