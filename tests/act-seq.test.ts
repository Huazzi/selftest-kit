import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { assetCommand } from "../src/commands/assets.js";
import { readAssets } from "../src/core/assets.js";
import { loadConfig } from "../src/core/config.js";
import { runExecCommand } from "../src/commands/exec.js";
import { actSequence } from "../src/commands/act-seq.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { runStartCommand } from "../src/commands/run.js";
import { readStepLog } from "../src/core/step-log.js";

const browser = vi.hoisted(() => vi.fn());
vi.mock("../src/utils/child.js", () => ({
  runForwarded: async (cmd: string, args: string[]) => {
    if (cmd !== "agent-browser") throw new Error("Unexpected forwarded command");
    browser(...args.slice(4));
    return { status: 0, bytes: 0 };
  },
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: (cmd: string, args: string[], opts: object) => {
    if (cmd !== "agent-browser") return actual.spawnSync(cmd, args, opts);
    return { status: 0, stdout: browser(...args.slice(4)) ?? "" };
  }};
});

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "kit-seq-"));
  writeFileSync(join(cwd, "state.json"), "{}");
  writeFileSync(join(cwd, "config.yaml"), [
    "project: { name: seq, repo_mode: none }",
    "browser: { roles: { student: { state_file: './state.json' } } }",
    "env: { frontend_base_url: 'https://demo.test' }",
    "execution: { metrics: { detailed_timing: true } }",
  ].join("\n"));
  browser.mockReset();
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

function setup(steps: unknown[], page = "ok") {
  const configPath = join(cwd, "config.yaml");
  const { runId, runDir } = runStartCommand({ cwd, configPath, slug: "seq" });
  const file = join(cwd, "flow.json");
  writeFileSync(file, JSON.stringify(steps));
  browser.mockImplementation((cmd, op) => {
    if (cmd === "get" && op === "url") return "https://demo.test/" + page;
    if (cmd === "get" && op === "text") return page === "blank" ? "" : "Tasks";
    if (cmd === "get" && op === "count") return page === "ambiguous" ? "2" : page === "missing" ? "0" : "1";
    if (cmd === "is" && op === "visible") return page === "hidden" ? "false" : "true";
    if (cmd === "snapshot") return '- button "secret" [ref=e1]';
  });
  return { runId, runDir, configPath, execute: () => actSequence({ cwd, configPath, runId, round: "R1", role: "student",
    params: ["name=demo"], testCase: "SC-01", file, json: true }) };
}

const click = { action: "click", target: ".card", write: false };
it.each(["ambiguous", "missing", "hidden", "login", "blank"])("stops on %s before clicking", async page => {
  const { execute } = setup([click, { action: "screenshot" }], page);
  const result = await execute();
  expect(result.failure?.step).toBe(1);
  expect(result.failure?.snapshot).toEqual(["button @e1"]);
  if (page === "hidden") expect(result.failure?.expected).toBe("visible element");
  if (page === "missing") expect(result.failure?.candidates).toBe(0);
  if (page === "ambiguous") expect(result.failure?.candidates).toBe(2);
  expect(browser.mock.calls.some(([cmd]) => cmd === "click" || cmd === "screenshot")).toBe(false);
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(Buffer.byteLength(JSON.stringify(result, null, 2))).toBeLessThan(8192);
});

it("validates all steps before dispatch", async () => {
  const { execute } = setup([click, { ...click, write: true, writeTable: "tasks" }]);
  await expect(execute()).rejects.toThrow(/waitApi/);
  expect(browser).not.toHaveBeenCalled();
});

it("uses one bounded receipt, with individual timings and no input values", async () => {
  const { execute, runDir } = setup([
    { action: "open", target: "/tasks" }, { action: "fill", target: "#name", value: "{{param:name}}", write: false },
    { action: "select", target: "#kind", value: "one", write: false }, click,
    { action: "wait" }, { action: "expectText", text: "Tasks" }, { action: "screenshot" },
  ]);
  const result = await execute();
  expect(result).toMatchObject({ ok: true, completed: 7 });
  expect(browser).toHaveBeenCalledWith("fill", "#name", "demo");
  expect(JSON.parse(readFileSync(join(runDir, result.evidence), "utf8")).steps).toHaveLength(7);
  const log = readStepLog(runDir, "R1");
  expect(JSON.stringify(log)).not.toContain("demo");
  const bytes = Buffer.byteLength(JSON.stringify(result, null, 2)) + 1;
  expect(bytes).toBeLessThan(2048);
  expect(log.filter(e => e.outputBytes).map(e => e.outputBytes)).toEqual([bytes]);
});

it("records structured browser counts only on confirmed success", async () => {
  const { runId, runDir, configPath } = setup([]);
  const query = (cmd: string) => runExecCommand({ cwd, configPath, runId, round: "R1",
    role: "student", brief: true, label: cmd, commandArgs: ["agent-browser", cmd] });
  const proof = (cmd: string) => readFileSync(join(runDir, "evidence", "R1", cmd + ".json"), "utf8");
  for (const raw of ["", '{"success":false,"data":{"errors":[]}}', '{"success":true,"data":{}}']) {
    browser.mockReturnValueOnce(raw);
    await expect(query("errors")).rejects.toThrow();
    expect(() => proof("errors")).toThrow();
  }
  browser.mockReturnValueOnce('{"success":true,"data":{"errors":[]}}');
  await query("errors");
  expect(JSON.parse(proof("errors"))).toMatchObject({ command: "agent-browser errors", exitCode: 0, count: 0 });
  await expect(query("errors")).rejects.toThrow(/Duplicate/);
  browser.mockReturnValueOnce('{"success":true,"data":{"messages":["secret"]}}');
  await query("console");
  expect(JSON.parse(proof("console")).count).toBe(1);
  expect(proof("console")).not.toContain("secret");
});

it("rejects snapshot references before any action is dispatched", async () => {
  const { execute } = setup([click, { ...click, target: "@e13" }]);
  await expect(execute()).rejects.toThrow(/Step 2:.*CSS.*@ref/);
  expect(browser).not.toHaveBeenCalled();
});

it("captures the exact successful input and runs it in a fresh round context",async()=>{
  const file=join(cwd,"flow.json");
  const {runId,configPath,execute}=setup([click,{action:"screenshot"}]);
  const capture={kind:"flow",run:runId,round:"R1",id:"filter",file};
  const disabled=loadConfig(cwd,{configPath});
  expect(()=>assetCommand(disabled,capture)).toThrow(/Enable/);
  writeFileSync(configPath,readFileSync(configPath,"utf8").replace("metrics:","assets: { enabled: true, capture: true }, metrics:"));
  const cfg=loadConfig(cwd,{configPath});
  expect((await execute()).ok).toBe(true);
  expect(assetCommand(cfg,capture).status).toBe("candidate");
  writeFileSync(file,JSON.stringify([{...click,target:"#different"}]));
  expect(()=>assetCommand(cfg,capture)).toThrow(/matching successful/);
  const next=runStartCommand({cwd,configPath,slug:"replay"});
  const replay={cwd,configPath,runId:next.runId,round:"R1",asset:"filter",role:"student"};
  expect((await actSequence(replay)).ok).toBe(true);
  expect(readAssets(cfg.workspaceRoot)[0]?.meta.status).toBe("verified");
  browser.mockImplementation((cmd,op)=>op==="url"?"https://demo.test":op==="count"?"0":"Tasks");
  expect((await actSequence(replay)).ok).toBe(false);
  expect(readAssets(cfg.workspaceRoot)[0]?.meta.status).toBe("stale");
});

it("archives the exact completed request before navigation, without query or headers",async()=>{
  const {runId,runDir,configPath}=setup([]);
  let reads=0;
  const match={id:"1.2",url:"https://demo.test/tasks?secret=foo",status:200,resourceType:"xhr",timestamp:123456};
  browser.mockImplementation((cmd,op,verb)=>{
    if(cmd==="get")return "https://demo.test/";
    if(cmd==="--json")return JSON.stringify({success:true,data:verb==="requests"?{requests:[match]}:
      ++reads===1?match:{...match,headers:{cookie:"secret"},responseBody:'{"list":[],"token":"secret"}'}});
  });
  const res=await runExecCommand({cwd,configPath,runId,round:"R1",role:"student",saveNetwork:true,
    commandArgs:["agent-browser","wait-ready","--wait-api","/tasks","--request-id","1.2"]});
  expect(reads).toBe(2);
  expect(res.network?.[0]?.bodyStatus).toBe("available");
  const raw=readFileSync(join(runDir,"evidence/R1",res.network![0]!.file!),"utf8");
  expect(raw).not.toContain("secret");
  const saved = JSON.parse(raw);
  expect(saved.response.list).toEqual([]);
  expect(saved).toMatchObject({
    id: "1.2", role: "student", round: "R1", runId, timestamp: 123456, capturedAt: expect.any(String),
  });
  expect(new Date(saved.capturedAt).toISOString()).toBe(saved.capturedAt);
});

it("keeps capture metadata on individual requests in both brief archive formats", async () => {
  const { runId, runDir, configPath } = setup([]);
  const first = { requestId: "1.2", url: "https://demo.test/tasks", status: 204, timestamp: 123456 };
  const second = { id: "1.3", url: "https://demo.test/tasks", status: 200, responseBody: '{"list":[]}' };
  const save = async (label: string, data: unknown, ...args: string[]) => {
    browser.mockReturnValueOnce(JSON.stringify({ success: true, data }));
    await runExecCommand({ cwd, configPath, runId, round: "R1", role: "student", brief: true, label,
      commandArgs: ["agent-browser", "network", ...args] });
    return JSON.parse(readFileSync(join(runDir, "evidence/R1", label + ".json"), "utf8"));
  };
  const context = { round: "R1", role: "student", capturedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/) };
  const noBody = { ...context, id: "1.2", status: 204, bodyStatus: "unavailable", timestamp: 123456 };
  expect(await save("one", first, "request", "1.2")).toMatchObject(noBody);
  expect(await save("all", { requests: [first, second] }, "requests")).toMatchObject([
    noBody, { ...context, id: "1.3", bodyStatus: "available", response: { list: [] } },
  ]);
});

it("keeps a timed-out sequence distinct from a later same-route request", async () => {
  const {runId,runDir,configPath} = setup([{...click,waitApi:"/tasks",timeoutMs:500},click]);
  let clicks = 0;
  const request = {id:"1.4",url:"https://demo.test/tasks",status:200,responseBody:"{}"};
  browser.mockImplementation((cmd,op,verb)=>{
    if (cmd==="get") return op==="count"?"1":"https://demo.test/";
    if (cmd==="is") return "true";
    if (cmd==="click") clicks++;
    if (cmd==="--json") return JSON.stringify({success:true,data:verb==="requests"
      ? {requests:clicks>=2?[request]:clicks===1?[{...request,id:"1.3",status:0}]:[]} : request});
  });
  const opts = {cwd,configPath,runId,round:"R1",role:"student",saveNetwork:true};
  const first = await actSequence({...opts,file:"flow.json"});
  expect(first.ok).toBe(false);
  expect(clicks).toBe(1);
  const next = await runExecCommand({...opts,commandArgs:["agent-browser","act","click",".card","--wait-api","/tasks"]});
  const logs = readStepLog(runDir,"R1").filter(x=>x.archive);
  expect(logs).toHaveLength(2);
  expect(logs[0]?.archive).toMatchObject({role:"student",sequenceStep:1,scope:"new",reason:"timeout",missing:1,pendingIds:["1.3"],proofs:[]});
  expect(JSON.parse(readFileSync(join(runDir,first.evidence),"utf8")).steps[0].archive).toEqual(logs[0]?.archive);
  expect(logs[1]?.archive?.proofs[0]).toMatchObject({id:"1.4",bodyStatus:"available",file:expect.stringMatching(/^network\//)});
  expect(next.entry.archive?.actionId).not.toEqual(logs[0]?.archive?.actionId);
  const stale = await runExecCommand({...opts,commandArgs:["agent-browser","wait-ready","--wait-api","/tasks","--after-id","gone","--timeout-ms","500"]});
  expect(stale.entry.archive).toMatchObject({reason:"timeout",proofs:[]});
  expect(clicks).toBe(2);
});

it("waits for a unique visible upload marker before the next interaction",async()=>{
  const {execute}=setup([{action:"expectVisible",target:".question-2 .uploaded",timeoutMs:500},click],"hidden");
  expect((await execute()).failure?.expected).toBe("unique visible marker");
  expect(browser.mock.calls.some(([cmd])=>cmd==="click")).toBe(false);
  const ready=setup([{action:"expectVisible",target:".question-2 .uploaded"},click]);
  expect((await ready.execute()).ok).toBe(true);
});

it("records screenshot roles and ordering for an action, an individual shot and a sequence", async () => {
  const { runId, runDir, configPath } = setup([{ action: "screenshot" }]);
  const opts = { cwd, configPath, runId, round: "R1", role: "student" };
  const root = join(runDir, "evidence/R1");
  let clicked = false;
  const request = { id: "1.4", url: "https://demo.test/tasks/42", status: 200, responseBody: "{}" };
  browser.mockImplementation((cmd, op, verb) => {
    if (cmd === "get") return "https://demo.test/";
    if (cmd === "click") clicked = true;
    if (cmd === "screenshot") writeFileSync(op, Buffer.from("89504e470d0a1a0a", "hex"));
    if (cmd === "--json") return JSON.stringify({ success: true, data: verb === "requests"
      ? { requests: clicked ? [request] : [] } : request });
  });
  await actSequence({ ...opts, file: "flow.json", screenshotDir: "sequence" });
  const run = (path: string) => runExecCommand({ ...opts, commandArgs: ["agent-browser", "screenshot", path] });
  await run(join(root, "one.png"));
  const result = await runExecCommand({ ...opts, saveNetwork: true,
    commandArgs: ["agent-browser", "act", "click", ".task", "--wait-api", "/tasks", "--screenshot", join(root, "two.png")] });
  expect(result.entry.pageCapture).toEqual({ role: "student", file: "two.png" });
  expect((await run(join(cwd, "elsewhere.png"))).entry.pageCapture).toBeUndefined();
  expect(readStepLog(runDir, "R1").flatMap(s => s.pageCapture ?? [])).toEqual(
    ["sequence/1.png", "one.png", "two.png"].map(file => ({ file, role: "student" })));
  const recorded = runRecordCaseCommand({ ...opts, id: "SC-01", checks: ["操作=pass"],
    requirements: ["操作=http,path:/tasks/42,role:student,page:before@student,page:after@student,action:" + result.entry.archive!.actionId],
    evidence: ["before=one.png", "after=two.png", "evidence/R1/" + result.network![0]!.file] });
  expect(recorded.assertionCoverage?.completed).toBe(1);
});
