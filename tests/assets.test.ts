import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bootstrap } from "../src/commands/assets-bootstrap.js";
import { loadConfig } from "../src/core/config.js";
import { candidate, findAssets, readAssets, saveAsset } from "../src/core/assets.js";
import { runPreflight } from "../src/commands/preflight.js";

import { apiBatchCommand } from "../src/commands/api-batch.js";
import { assetCommand } from "../src/commands/assets.js";
import { runStartCommand } from "../src/commands/run.js";
import { reportRenderCommand } from "../src/commands/report.js";
import { loadRunFile } from "../src/core/run-store.js";

let cwd: string, root: string;
beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "assets-"));
  root = join(cwd, "selftest");
  mkdirSync(join(root, "auth"), { recursive: true });
  writeFileSync(
    join(root, "config.yaml"),
    [
      "project: { name: demo, repo_mode: none }",
      "execution: { assets: { enabled: true, capture: true } }",
      "env: { api_base_url: 'https://demo.test', frontend_base_url: 'https://demo.test' }",
      "browser: { roles: { teacher: { state_file: './selftest/auth/teacher.json' } } }",
    ].join("\n"),
  );
  writeFileSync(join(root, "auth/teacher.json"), '{"cookies":[],"origins":[]}');
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it("keeps bootstrap offline, repeatable, and respects none mode and previously verified contents", async () => {
  writeFileSync(join(cwd, "router.ts"), "const route={path:'/tasks'}");
  writeFileSync(
    join(cwd, "Demo.java"),
    '@RequestMapping("/tasks") class Test { @PostMapping("/create") void action() {} }',
  );
  writeFileSync(join(root, "auth/demo.json"), "do not copy this secret");
  const cfg = loadConfig(cwd);
  expect(bootstrap(cfg, { repoScan: true, dryRun: true }).created).toEqual(["accounts"]);
  expect(existsSync(join(root, "assets"))).toBe(false);
  cfg.config.project.repo_mode = "single";
  expect(bootstrap(cfg, { repoScan: true }).created).toContain("routes");
  expect(findAssets(root, { api: "/tasks/create" })).toHaveLength(1);
  expect(findAssets(root, { route: "/tasks" })[0]?.id).toBe("routes");
  expect(findAssets(root, { role: "demo" })[0]?.id).toBe("accounts");
  expect(bootstrap(cfg, { repoScan: true }).created).toEqual([]);
  const verified = candidate("knowledge", "routes", "manual", "入口", "/custom");
  verified.meta.status = "verified";
  saveAsset(root, verified);
  expect(bootstrap(cfg, { repoScan: true }).skipped).toContain("routes");
  expect(readAssets(root).find((a) => a.meta.id === "routes")?.content).toBe("/custom");
  expect((await runPreflight({ cwd, capabilities: [], skipHttp: true })).assets?.verified).toBe(1);
  expect(readFileSync(join(root, "assets/catalog.md"), "utf8")).toContain("verified");
});

function start() {
  const { runId, runDir } = runStartCommand({ cwd, slug: "assets" });
  return { cwd, runId, runDir, round: "R1" };
}
it("captures only a registered batch, reuses with fresh parameters, differentiates contract and product failures", async () => {
  const first = start();
  const file = join(cwd, "batch.json");
  const step = {
    label: "build",
    role: "teacher",
    path: "/create",
    body: { title: "{{param:title}}", classId: 893 },
    recordTable: "task_info",
    recordIdPath: "data.id",
    expectHttp: 200,
    expectJson: ["code=200"],
  };
  writeFileSync(file, JSON.stringify([step]));
  const p = {
    ...first,
    file,
    label: "create",
    params: ["title=demo"],
    fetchImpl: async () => Response.json({ code: 200, data: { id: 1234 } }),
  };
  const capture = { run: first.runId, round: "R1", id: "tasks.create", kind: "fixture", fromLabel: "create" };
  const cfg = loadConfig(cwd);
  expect(() => assetCommand(cfg, capture)).toThrow(/Missing/);
  expect((await apiBatchCommand(p)).ok).toBe(true);
  expect(assetCommand(cfg, capture).status).toBe("candidate");
  expect(assetCommand(cfg, capture)).toHaveProperty("duplicate", true);
  expect(JSON.stringify(readAssets(root))).not.toMatch(/1234|893|demo/);
  const second = start();
  const apply = { ...second, asset: capture.id, params: ["title=next", "build.classId=99"] };
  const r = await apiBatchCommand({
    ...apply,
    fetchImpl: async (_, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ title: "next", classId: 99 });
      return Response.json({ code: 200, data: { id: 4567 } });
    },
  });
  expect(r.ok).toBe(true);
  expect(loadRunFile(second.runDir).records[0]?.id).toBe("4567");
  const verified = readAssets(root)[0]!.meta;
  expect(verified.status).toBe("verified");
  expect(verified.lastVerified).toBeTruthy();
  expect(
    (await apiBatchCommand({ ...apply, ...start(), fetchImpl: async () => Response.json({ code: 400 }) })).ok,
  ).toBe(false);
  expect(readAssets(root)[0]?.meta).toEqual(verified);
  await apiBatchCommand({
    ...apply,
    ...start(),
    fetchImpl: async () => Response.json({ code: 404 }, { status: 404 }),
  });
  expect(readAssets(root)[0]?.meta).toEqual(verified);
  const renamed = start();
  expect(
    (
      await apiBatchCommand({
        ...apply,
        ...renamed,
        fetchImpl: async () => new Response("Not Found", { status: 404 }),
      })
    ).ok,
  ).toBe(false);
  expect(readAssets(root)[0]?.meta.status).toBe("stale");
  expect(reportRenderCommand(renamed).detailsMarkdown).toContain("tasks.create · verified → stale");
  expect(bootstrap(cfg, { fromRuns: true, dryRun: true }).fixtures).toBe(1);
  writeFileSync(file, JSON.stringify([{ ...step, body: { taskId: 1234 } }]));
  await expect(apiBatchCommand({ ...p, label: "another" })).rejects.toThrow(/Historical/);
});

it("rejects unsafe probes and secrets, requires round evidence and caps unique captures", () => {
  const { runId, runDir, round } = start();
  const cfg = loadConfig(cwd),
    file = join(cwd, "probe.sql");
  const capture = (id: string) =>
    assetCommand(cfg, { file, run: runId, round, id, kind: "probe", evidence: "result.json" });
  mkdirSync(join(runDir, "evidence/R1"), { recursive: true });
  writeFileSync(join(runDir, "evidence/R1/result.json"), "{}");
  for (const sql of [
    "SELECT id FROM t WHERE id=1234",
    "SELECT id FROM t WHERE id=:id; DELETE FROM t",
    "SELECT SLEEP(:id) FROM t",
    "SELECT token FROM t WHERE id=:id",
    "SELECT id FROM t WHERE id=:id INTO OUTFILE x",
    "SELECT id FROM t WHERE id=:id -- 13800000000",
    "SELECT id FROM t WHERE id=:id AND a=123",
  ]) {
    writeFileSync(file, sql);
    expect(() => capture("check")).toThrow();
  }
  expect(readAssets(root)).toHaveLength(0);
  for (let i = 0; i <= 10; i++) {
    writeFileSync(file, "SELECT id FROM task_" + i + " WHERE id=:id;");
    if (i === 10) expect(() => capture("count" + i)).toThrow(/limit/);
    else expect(capture("count" + i).status).toBe("candidate");
  }
  expect(readAssets(root)).toHaveLength(10);
});

it("records evidence-backed knowledge reviews and keeps product failures out of stale", () => {
  const { runId, round, runDir } = start();
  const cfg = loadConfig(cwd),
    file = join(cwd, "guide.md");
  const opts = { run: runId, round, id: "tasks", kind: "knowledge", file, evidence: "sample.json" };
  writeFileSync(file, "核对当前角色");
  expect(() => assetCommand(cfg, opts)).toThrow(/evidence/);
  mkdirSync(join(runDir, "evidence/R1"), { recursive: true });
  writeFileSync(join(runDir, "evidence/R1/sample.json"), "{}");
  for (const value of ["Token=abc", "Cookie: demo", "手机号 13800000000", "姓名 张三", "id=8478"]) {
    writeFileSync(file, value);
    expect(() => assetCommand(cfg, opts)).toThrow();
  }
  writeFileSync(file, "只读核对角色与单位");
  expect(assetCommand(cfg, opts).status).toBe("candidate");
  for (const [outcome, status] of [
    ["verified", "verified"],
    ["product", "verified"],
    ["contract", "stale"],
    ["verified", "verified"],
  ]) {
    expect(assetCommand(cfg, { ...opts, outcome }).status).toBe(status);
  }
});

it("executes the example fixture through both roles with a typed parent and a verified read", async () => {
  cpSync(join(process.cwd(), "docs/dev-plan/examples/p1b"), join(root, "assets"), { recursive: true });
  expect(readAssets(root)).toHaveLength(4);
  const config = join(root, "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("teacher: {", "student: { state_file: './selftest/auth/teacher.json' }, teacher: {"));
  const calls: string[] = [];
  const p = start();
  const result = await apiBatchCommand({ ...p, asset: "class.create", params: ["marker=local"],
    fetchImpl: async (url, init) => {
      calls.push(new URL(String(url)).pathname);
      if (calls.length === 2) expect(JSON.parse(String(init?.body))).toEqual({ classId: 23, name: "local" });
      return Response.json({ code: 200, data: { id: calls.length===1 ? 23 : 47 } });
    }
  });
  expect(result.ok).toBe(true);
  expect(calls).toEqual(["/demo/classes", "/demo/tasks", "/demo/tasks/47"]);
  expect(loadRunFile(p.runDir).records.map(r => r.parent)).toEqual([null, "demo_class:23"]);
  expect(findAssets(root, {api:"/demo/classes"})[0]?.status).toBe("verified");
});

it("previews effective fixture roles, checks membership before publishing and resumes without replay", async () => {
  const config = join(root,"config.yaml");
  writeFileSync(config, readFileSync(config,"utf8").replace("teacher: {",
    "publisher: { state_file: './selftest/auth/teacher.json' }, student: { state_file: './selftest/auth/teacher.json' }, teacher: {"));
  const demo = JSON.parse(readFileSync("docs/dev-plan/examples/p1b/fixtures/class.create.json","utf8"));
  demo.steps.splice(1,0,{label:"members",method:"GET",role:"teacher",ready:"members",
    path:"/demo/classes/{{step:room.data.id}}/members", expectHttp:200,expectJson:["code=200","data#len=2"]});
  demo.steps[3].ready="received";
  saveAsset(root,{kind:"fixture",meta:demo.meta,content:demo.steps});
  const calls:string[]=[];
  let ready=false;
  const p={...start(), asset:"class.create", mapRole:["teacher=publisher"],params:["marker=private-marker"],
    fetchImpl: async (url:Parameters<typeof fetch>[0])=>{
      const path=new URL(String(url)).pathname;
      calls.push(path);
      return Response.json({code:200,data:path.endsWith("members")?(ready?[1,2]:[]):{id:path.endsWith("classes")?23:47}});
    }};
  for (const mapRole of [["teacher=student"],["teacher=unknown"],["missing=publisher"],["teacher=publisher","teacher=teacher"]]) {
    await expect(apiBatchCommand({...p,mapRole})).rejects.toThrow(/roles|map-role/);
  }
  const preview=await apiBatchCommand({...p,dryRun:true});
  expect(preview).toMatchObject({dryRun:true,preview:[
    {role:"publisher",source:"teacher"},{ready:"members"},{role:"publisher"},{role:"student",ready:"received"},
  ]});
  expect(JSON.stringify(preview)).not.toContain("private-marker");
  expect(calls).toEqual([]);
  expect(loadRunFile(p.runDir).unregistered).toEqual([]);
  const blocked=await apiBatchCommand(p);
  expect(blocked).toMatchObject({ok:false,stoppedAt:"members"});
  expect(calls).toEqual(["/demo/classes","/demo/classes/23/members"]);
  expect(loadRunFile(p.runDir).records).toHaveLength(1);
  await expect(apiBatchCommand({...p,resume:true,mapRole:[]})).rejects.toThrow(/changed/);
  ready=true;
  const resumed=await apiBatchCommand({...p,resume:true});
  expect(resumed.ok).toBe(true);
  expect(resumed.results[1]?.evidencePath).not.toBe(blocked.results[1]?.evidencePath);
  expect(readFileSync(blocked.results[1]!.evidencePath!,"utf8")).toContain('"passed": false');
  expect(calls.slice(2)).toEqual(["/demo/classes/23/members","/demo/tasks","/demo/tasks/47"]);
  expect(loadRunFile(p.runDir).records).toHaveLength(2);
  expect(readAssets(root)[0]?.meta.status).toBe("candidate");
});

it("rejects readiness on writes or status-only reads before dispatch",async()=>{
  const file=join(cwd,"fixture.json");
  for(const method of ["GET","POST"]){
    writeFileSync(file,JSON.stringify([{label:"check",method,role:"teacher",path:"/demo",ready:"members",
      expectHttp:200,expectJson:["code=200"]}]));
    await expect(apiBatchCommand({...start(),file,dryRun:true})).rejects.toThrow(/Readiness/);
  }
});
