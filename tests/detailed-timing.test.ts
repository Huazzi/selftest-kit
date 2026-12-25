import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runLogStepCommand, runMetricsCommand, runStartCommand } from "../src/commands/run.js";
import { runExecCommand } from "../src/commands/exec.js";
import { apiRequestCommand } from "../src/commands/api.js";
import { activityOverlap, readStepLog, summarizeStepLog } from "../src/core/step-log.js";
import { timingBlock } from "../src/core/timing-report.js";
import { detailedTiming, executionDiagnostics } from "../src/core/timing.js";
import type { StepLogEntry } from "../src/core/schemas.js";

const dirs: string[] = [];
function project(enabled = true) {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-timing-"));
  dirs.push(cwd);
  const configPath = join(cwd, "config.yaml");
  writeFileSync(configPath, "project: { name: demo, repo_mode: none }\n" +
    (enabled ? "execution: { metrics: { detailed_timing: true } }\n" : ""));
  const { runDir, runId } = runStartCommand({ cwd, configPath, slug: "test" });
  return { cwd, configPath, runId, runDir, round: "R1" };
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ts = (s: number) => new Date(1700000000000 + s * 1000).toISOString();
function step(at: number, duration: number, action: string, kind: StepLogEntry["kind"] = "cmd", worker?: string): StepLogEntry {
  return { ts: ts(at), round: "R1", phase: "exec", action, kind, worker, ok: true, durationMs: duration * 1000, retry: false };
}

it("splits at confirmation, clips nested activities, unions workers, and excludes resume gaps", () => {
  const timing = detailedTiming([
    step(5, 5, "plan"), step(12, 7, "external"), step(10, 0, "start"),
    step(22, 10, "fixture"), step(14, 4, "GET /private", "api"),
    step(18, 4, "click", "ui", "W2"), step(19, 3, "click", "ui", "W3"),
    step(100, 0, "resume"), step(105, 1, "analysis"), step(107, 2, "report"), step(108, 1, "verify"),
  ], ts(0));
  expect(timing.before).toMatchObject({ wallSec: 10, netSec: 5, categorySec: { plan: 5, external: 5 } });
  expect(timing.after).toMatchObject({
    wallSec: 20, netSec: 18, unaccountedSec: 4,
    categorySec: { external: 2, data: 6, api: 4, ui: 5, analysis: 1, report: 3 },
    longestGaps: [{ from: ts(100), to: ts(104), seconds: 4 }],
  });
  expect(timing.interSegmentWaitSec).toBe(78);
  expect(timing.reportStageSec).toBe(8);
});

it("recognizes a legacy resume boundary, unions global waits and reports only verified endpoints", () => {
  const entries = [step(10, 0, "resume"), step(11, 1, "click", "ui"),
    step(16, 5, "external"), step(17, 4, "external"), step(18, 1, "verify")];
  const timing = detailedTiming(entries, ts(0));
  expect(timing).toMatchObject({ boundary: "resume", before: { wallSec: 10 },
    after: { wallSec: 8, netSec: 2, categorySec: { external: 6 } }, reportStageSec: 1 });
  expect(timingBlock(timing, { totalTokens: 42, inputTokens: 30, outputTokens: 12 })).toContain("42（输入 30，输出 12）");
  entries.push({ ...step(19, 1, "verify"), ok: false });
  expect(detailedTiming(entries, ts(0)).reportStageSec).toBeUndefined();
});

it("does not count legacy manual verification as a click or delivery", () => {
  const entries: StepLogEntry[] = [
    step(10, 0, "start"), step(11, 1, "click", "ui"),
    { ...step(12, 1, "verify"), kind: undefined, category: "report" },
  ];
  expect(summarizeStepLog(entries).uiStepsTotal).toBe(1);
  expect(detailedTiming(entries, ts(0)).reportStageSec).toBeUndefined();
});

it("buckets gaps at 5s and 30s, respects resume and never copies raw arguments", () => {
  const ui = (s: number) => ({ ...step(s, 1, "agent-browser [teacher] click secret", "ui"), case: "SC-04" });
  const result = detailedTiming([
    step(0, 0, "start"), ui(2), step(4, 0, "db"), ui(8),
    { ...step(38, 1, "GET /secret", "api"), case: "private" },
    step(200, 0, "resume"), ui(202),
  ], ts(0));
  expect(result.after?.gapStats).toEqual({
    under5: { count: 2, seconds: 2 }, from5To30: { count: 1, seconds: 5 },
    atLeast30: { count: 1, seconds: 30 }, sameCaseUi: { count: 1, seconds: 5 },
  });
  expect(result.after?.longestGaps[0]).toMatchObject({
    left: { step: 4, case: "SC-04", command: "agent-browser click" },
    right: { step: 5, command: "api request GET" },
  });
  expect(timingBlock(result, undefined)).toContain("#4 SC-04 agent-browser click → #5 api request GET");
  expect(JSON.stringify(result)).not.toMatch(/secret|private|teacher/);
});

it("keeps the five longest gaps even under 120s and never guesses a confirmation", () => {
  const steps = [1, 3, 6, 10, 15, 21, 28].map(n => step(n, 1, "db"));
  expect(detailedTiming(steps, ts(0)).after).toBeUndefined();
  const timing = detailedTiming([step(0, 0, "start"), ...steps], ts(0));
  expect(timing.after?.longestGaps.map(g => g.seconds)).toEqual([6, 5, 4, 3, 2]);
  expect(timing.reportStageSec).toBeUndefined();
  expect(timing.outputBytes).toBeUndefined();
});

it("pairs by operation ID, preserves attribution, rejects mismatches and leaves incomplete work unknown", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ts(0));
  const p = project();
  const base = { ...p, phase: "prep", activity: true, action: "plan", ok: true, durationMs: 0 };
  const begin = { ...base, event: "begin", operationId: "prd", worker: "W1", group: "A", testCase: "SC-01" };
  runLogStepCommand(begin);
  expect(() => runLogStepCommand(begin)).toThrow(/Duplicate/);
  const end = { ...base, event: "end", operationId: "prd" };
  expect(() => runLogStepCommand({ ...end, action: "db" })).toThrow(/matching/);
  vi.setSystemTime(ts(7));
  expect(runLogStepCommand(end).entry).toMatchObject({
    durationMs: 7000, category: "plan", worker: "W1", group: "A", case: "SC-01",
  });
  expect(() => runLogStepCommand(end)).toThrow(/matching/);
  runLogStepCommand({ ...base, action: "start" });
  runLogStepCommand({ ...begin, action: "analysis", operationId: "open" });
  vi.setSystemTime(ts(20));
  runLogStepCommand({ ...base, action: "report" });
  const { metrics } = runMetricsCommand({ ...p, fromLog: true });
  expect(metrics.timing).toMatchObject({ unfinished: 1, before: { netSec: 7 }, after: { unaccountedSec: 13 } });
  expect(metrics.uiStepsTotal).toBe(0);
});

it("measures UTF-8 JSON receipts including their newline, preserves exit codes and omits output content", async () => {
  const p = project();
  const res = await runExecCommand({ ...p, json: true, worker: "W2", category: "env",
    commandArgs: [process.execPath, "-e", "process.exit(7)"] });
  expect(res.exitCode).toBe(7);
  const api = await apiRequestCommand({ ...p, json: true, testCase: "SC-02",
    pathOrUrl: "http://localhost/example", fetchImpl: async () => Response.json({ message: "中文" }) });
  const log = readStepLog(p.runDir, p.round);
  expect(log[0]).toMatchObject({ worker: "W2", category: "env", outputBytes: Buffer.byteLength(JSON.stringify(res, null, 2)) + 1 });
  expect(log[1]).toMatchObject({ case: "SC-02", category: "api", outputBytes: Buffer.byteLength(JSON.stringify(api, null, 2)) + 1 });
  expect(JSON.stringify(log)).not.toContain("中文");
  const { metrics } = runMetricsCommand({ ...p, fromLog: true });
  expect(metrics.timing?.largestOutputs).toHaveLength(2);
  expect(JSON.stringify(metrics)).not.toContain("/example");
});

it("keeps legacy config, steps and metrics free of opt-in data", async () => {
  const p = project(false);
  await apiRequestCommand({ ...p, testCase: "SC-02", pathOrUrl: "http://localhost/example",
    fetchImpl: async () => Response.json({ ok: true }) });
  const [entry] = readStepLog(p.runDir, p.round);
  expect(entry).not.toHaveProperty("outputBytes");
  expect(entry).not.toHaveProperty("case");
  expect(runMetricsCommand({ ...p, fromLog: true }).metrics).not.toHaveProperty("timing");
});

it("unions auto activity within the same worker without counting batch summaries",()=>{
  const e:StepLogEntry={round:"R1",ts:new Date(1000).toISOString(),phase:"exec",ok:true,action:"act",durationMs:700,retry:false};
  expect(activityOverlap([e,{...e,kind:"api"},{...e,worker:"other",durationMs:900},
    {...e,kind:"cmd",action:"act-seq",durationMs:900}],100,1200)).toEqual({commands:2,wallMs:1100,overlapMs:900,exclusiveMs:200});
});

it("warns and preserves the initial build when the next process detects drift",()=>{
  const p=project();
  const file=join(p.runDir,"tool-fingerprint-R1.json");
  const history=JSON.parse(readFileSync(file,"utf8"));
  expect(history[0].skillSha256).toHaveLength(64);
  history[0].cliSha256="old";
  writeFileSync(file,JSON.stringify(history));
  const log=vi.spyOn(process.stderr,"write").mockImplementation(()=>true);
  try {
    runLogStepCommand({...p,phase:"exec",action:"start",ok:true,durationMs:0,activity:true,targetMin:20});
    expect(log).toHaveBeenCalledWith(expect.stringContaining("changed during"));
    expect(JSON.parse(readFileSync(file,"utf8"))).toHaveLength(2);
  } finally { log.mockRestore(); }
});

it("separates seal wall time from strict verification and unions only paired waits", () => {
  const entries = [step(1,0,"start"),{...step(2,0.3,"data"),category:"data" as const,event:"end" as const},
    step(4,1,"verify"), ...["a","b"].flatMap((operationId,i)=>[
      {...step(5+i,0,"external"),operationId,event:"begin" as const},
      {...step(8+i,3,"external"),operationId,event:"end" as const},
    ]),step(11,1,"external")];
  expect(executionDiagnostics(entries,ts(18))).toMatchObject({
    firstVerifiedAt:ts(4),postVerifyWallSec:14,pairedExternalSec:4,shortActivities:{db:0,data:1},
  });
  expect(executionDiagnostics(entries,ts(6)).sealedAt).toBeUndefined();
  expect(executionDiagnostics([...entries,step(19,0,"resume")],ts(18)).firstVerifiedAt).toBeUndefined();
});
