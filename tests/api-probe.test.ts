import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isMatchingVerifyRoute, observedRoutes } from "../src/core/role-browser.js";
import { recordAddCommand } from "../src/commands/record.js";
import { planCleanup } from "../src/core/cleanup-planner.js";
import { runExecCommand } from "../src/commands/exec.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { apiBatchCommand } from "../src/commands/api-batch.js";
import { appendStepLog, readStepLog } from "../src/core/step-log.js";
import {
  runMetricsCommand,
  runStartCommand,
} from "../src/commands/run.js";
import { loadRunFile } from "../src/core/run-store.js";
import { sanitizeScan } from "../src/core/sanitizer.js";

const tempDirs: string[] = [];
let server: Server;
let baseUrl = "";
let lastReceivedCookie = "";
let lastReceivedOrigin = "";
let lastReceivedBody = "";

function readReqBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    lastReceivedCookie = req.headers.cookie ?? "";
    lastReceivedOrigin = req.headers.origin ?? "";
    lastReceivedBody = await readReqBody(req);

    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    // Add both diagnostic and noisy headers to verify lean evidence filtering
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("X-Trace-Id", "trace-abc-999");
    res.setHeader("Server", "nginx/1.25.0");
    res.setHeader("X-Powered-By", "Express");
    res.setHeader("Vary", "Accept-Encoding");
    res.setHeader("ETag", '"abc123"');

    if (url.pathname === "/api/v1/folder/create" && req.method === "POST") {
      const body = JSON.parse(lastReceivedBody || "{}") as {
        displayName?: string;
      };
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          code: 200,
          success: true,
          msg: "ok",
          data: {
            nodeId: 590,
            displayName: body.displayName,
            versionToken: "vt-optimistic-lock-001",
            accessToken: "super-secret-access-token-xyz",
            password: "raw-password-should-redact",
          },
        }),
      );
      return;
    }

    if (url.pathname === "/api/v1/folder/rename" && req.method === "PUT") {
      const body = JSON.parse(lastReceivedBody || "{}") as {
        nodeId?: string;
        versionToken?: string;
      };
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          code: 400,
          success: false,
          msg: `无权限操作节点 ${body.nodeId} (ver=${body.versionToken})`,
        }),
      );
      return;
    }

    if (url.pathname === "/api/v1/folder/list" && req.method === "GET") {
      const items = Array.from({ length: 45 }, (_, i) => ({
        nodeId: 100 + i,
        displayName: i === 3 || i === 18 ? `261210demo_item_${i}` : `old_item_${i}`,
      }));
      res.statusCode = 200;
      res.end(JSON.stringify({ code: 200, success: true, data: { nodes: items } }));
      return;
    }

    if (url.pathname === "/api/v1/protected/expired") {
      res.statusCode = 302;
      res.setHeader("Location", "https://login.example.com/sso?next=/api");
      res.end();
      return;
    }

    if (url.pathname === "/api/v1/error500") {
      res.statusCode = 500;
      res.end(
        JSON.stringify({
          code: 500,
          msg: "NullPointerException at OrderService.java:42",
          detail: "orderId must not be null",
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ code: 404, msg: "not found" }));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setupTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-api-probe-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "selftest", "auth"), { recursive: true });
  mkdirSync(join(dir, "selftest", "runs"), { recursive: true });

  // browser.enabled is FALSE — proves API probe works with zero browser dependency!
  writeFileSync(
    join(dir, "selftest", "config.yaml"),
    `project:
  name: api-demo
env:
  frontend_base_url: ${baseUrl}
  api_base_url: ${baseUrl}/api/v1
browser:
  enabled: false
  roles:
    teacher_a:
      state_file: ./selftest/auth/teacher_a.json
      expired_indicator: login.example.com
`,
    "utf8",
  );

  // Storage state with valid, expired, wrong-domain, wrong-path, and secure-only cookies
  const futureSec = Math.floor(Date.now() / 1000) + 3600;
  const pastSec = Math.floor(Date.now() / 1000) - 60;
  writeFileSync(
    join(dir, "selftest", "auth", "teacher_a.json"),
    JSON.stringify({
      cookies: [
        { name: "SID", value: "secret_sid_val_123456", domain: "127.0.0.1", path: "/", expires: futureSec },
        { name: "API_CK", value: "secret_api_cookie", domain: "127.0.0.1", path: "/api", expires: -1 },
        { name: "EXPIRED_CK", value: "old", domain: "127.0.0.1", path: "/", expires: pastSec },
        { name: "OTHER_HOST", value: "nope", domain: "other.example.com", path: "/", expires: futureSec },
        { name: "WRONG_PATH", value: "nope", domain: "127.0.0.1", path: "/admin", expires: futureSec },
        { name: "HTTPS_ONLY", value: "nope", domain: "127.0.0.1", path: "/", secure: true, expires: futureSec },
      ],
      origins: [],
    }),
    "utf8",
  );

  return dir;
}

it("selects existing candidates with AND filters before truncation and does not capture an unrelated ID", async () => {
  const cwd = setupTempProject();
  const request = { cwd, role: "teacher_a", pathOrUrl: "/folder/list", pick: ["data.nodes"], maxItems: 1,
    where: ["displayName~261210demo", "nodeId=118"], expectJson: ["code=200"] };
  const result = await apiRequestCommand(request);
  expect(result.responseBody).toEqual({ "data.nodes": {
    _totalCount: 45, _matchedCount: 1, _shownCount: 1, items: [{ nodeId: 118, displayName: "261210demo_item_18" }],
  } });
  expect((await apiRequestCommand({ ...request, pick: ["data.missing"] })).ok).toBe(false);
  await expect(apiRequestCommand({ ...request, capture: ["id=data.nodes.0.nodeId"] })).rejects.toThrow(/capture/);
});

it("preflights the entire batch, registers before sending child requests and never automatically replays", async () => {
  const cwd = setupTempProject();
  const { runDir, runId } = runStartCommand({ cwd, slug: "batch" });
  const file = join(cwd, "batch.json");
  const parent = { label: "create", path: "/folder/create", expectHttp: 200, expectJson: ["code=200"],
    body: { name: "sample" }, recordTable: "folder", recordIdPath: "data.id", capture: ["parent=data.id"] };
  const child = { ...parent, label: "child", recordTable: "task", recordParent: "folder:{{var:parent}}",
    body: { parent: "{{var:parent}}" }, capture: [] };
  let calls = 0;
  const batch = (steps: unknown[]) => {
    writeFileSync(file, JSON.stringify(steps));
    return apiBatchCommand({ cwd, runId, round: "R1", role: "teacher_a", file, fetchImpl: async (_input, init) => {
      calls++;
      if (calls === 2) {
        expect(loadRunFile(runDir).records[0]?.id).toBe("1");
        expect(JSON.parse(String(init?.body))).toEqual({ parent: "1" });
      }
      return Response.json({ code: 200, data: { id: calls } });
    } });
  };
  await expect(batch([parent, { ...child, path: "/test/../other" }])).rejects.toThrow(/field/);
  await expect(batch([parent, { ...child, body: { id: "{{var:missing}}" } }])).rejects.toThrow(/Undefined/);
  expect(calls).toBe(0);
  const out = await batch([parent, child, { ...child, label: "bad", recordIdPath: "data.missing" }, { ...child, label: "skipped" }]);
  expect(out).toMatchObject({ ok: false, stoppedAt: "bad" });
  expect(calls).toBe(3);
  expect(readStepLog(runDir, "R1").map(e => e.ok)).toEqual([true, true, false]);
  expect(loadRunFile(runDir).records.map(r => r.parent)).toEqual([null, "folder:1"]);
  await expect(batch([parent])).rejects.toThrow(/Duplicate/);
  appendStepLog(runDir, { ts: new Date().toISOString(), round: "R1", kind: "cmd", phase: "exec", action: "db-down", durationMs: 0, retry: false, ok: true });
  await expect(batch([{ ...parent, label: "paused" }])).rejects.toThrow(/DB/);
  expect(calls).toBe(3);
});

it("preflights three roles, preserves typed references, resumes only reconciled writes", async () => {
  const cwd = setupTempProject();
  const config = join(cwd, "selftest", "config.yaml");
  for (const role of ["teacher_b", "student"]) {
    writeFileSync(config, readFileSync(config, "utf8") + "    " + role + ":\n      state_file: ./selftest/auth/" + role + ".json\n");
    const auth = join(cwd, "selftest", "auth");
    writeFileSync(join(auth, role + ".json"), readFileSync(join(auth, "teacher_a.json"), "utf8").replace("secret_sid_val_123456", role));
  }
  const { runId, runDir } = runStartCommand({ cwd, slug: "flow" });
  const file = join(cwd, "batch.json");
  const step = { expectHttp: 200, expectJson: ["code=200"] };
  const steps = [
    { ...step, role: "teacher_a", label: "create", path: "/create", body: { name: "{{param:name}}" },
      recordTable: "classes", recordIdPath: "data.id" },
    { ...step, role: "teacher_b", label: "publish", path: "/publish", body: {
      id: "{{step:create.data.id}}", flags: "{{step:create.data.flags}}" }, recordTable: "tasks", recordIdPath: "data.id" },
    { ...step, role: "student", label: "check", method: "GET", path: "/task/{{step:publish.data.id}}" },
  ];
  writeFileSync(file, JSON.stringify(steps));
  const calls: string[] = [];
  const run = (resume = false, name = "demo") => apiBatchCommand({ cwd, runId, round: "R1", file, resume,
    params: ["name=" + name], fetchImpl: async (url, init) => {
      calls.push(new URL(String(url)).pathname);
      if (calls.length === 1) {
        expect(JSON.parse(String(init?.body))).toEqual({ name: "demo" });
        return Response.json({ code: 200, data: { id: 22, flags: [true, false] } });
      }
      if (calls.length === 2) {
        expect(new Headers(init?.headers).get("cookie")).toContain("teacher_b");
        expect(JSON.parse(String(init?.body))).toEqual({ id: 22, flags: [true, false] });
        throw new Error("response lost");
      }
      expect(new Headers(init?.headers).get("cookie")).toContain("student");
      return Response.json({ code: 200 });
    } });
  expect((await run()).results[0]?.states).toEqual(["intent","sent","observed","registered"]);
  expect((await run(true)).results[1]?.status).toBe("RECONCILE_REQUIRED");
  await expect(run(true, "different")).rejects.toThrow(/changed/);
  expect(calls).toHaveLength(2);
  recordAddCommand({ cwd, runId, round: "R1", table: "tasks", testCase: "publish", createdBy: "verified",
    resolveEntry: 2, recordId: "77" });
  expect((await run(true)).ok).toBe(true);
  expect((await run(true)).results.every(r => r.status === "SKIPPED")).toBe(true);
  expect(calls).toEqual(["/api/v1/create", "/api/v1/publish", "/api/v1/task/77"]);
  expect(loadRunFile(runDir).records).toHaveLength(2);
});

it("resumes the gap after ledger registration even if the private journal lacks its final event", async () => {
  const cwd = setupTempProject();
  const { runId, runDir } = runStartCommand({ cwd, slug: "interrupted" });
  const file = join(cwd, "batch.json");
  writeFileSync(file, JSON.stringify([{ label: "one", path: "/create", expectHttp: 200,
    expectJson: ["code=200"], body: {}, recordTable: "tasks", recordIdPath: "id" }]));
  let calls = 0;
  const p = { cwd, runId, round: "R1", role: "teacher_a", file,
    fetchImpl: async () => Response.json({ code: 200, id: ++calls }) };
  await apiBatchCommand(p);
  const path = join(cwd, "selftest", ".vars", runId + "-R1-batch", "one.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  saved.states.pop();
  delete saved.done;
  writeFileSync(path, JSON.stringify(saved));
  expect((await apiBatchCommand({ ...p, resume: true })).results[0]?.status).toBe("SKIPPED");
  expect(loadRunFile(runDir).records).toHaveLength(1);
  expect(calls).toBe(1);
});

it("counts one batch receipt without changing evidence purpose or request counts", async () => {
  const cwd = setupTempProject();
  const config = join(cwd, "selftest", "config.yaml");
  writeFileSync(config, readFileSync(config, "utf8") + "execution: { metrics: { detailed_timing: true } }\n");
  const { runId, runDir } = runStartCommand({ cwd, slug: "measure" });
  const file = join(cwd, "create.json");
  writeFileSync(file, JSON.stringify(["one", "two"].map(label => ({
    label, path: "/create", expectHttp: 200, expectJson: ["code=200"], body: {},
    recordTable: "items", recordIdPath: "id",
  }))));
  let id = 0;
  const result = await apiBatchCommand({ cwd, runId, round: "R1", role: "teacher_a", file, json: true,
    testCase: "SC-02", fetchImpl: async () => Response.json({ code: 200, id: ++id }) });
  expect(result.ok).toBe(true);
  const logs = readStepLog(runDir, "R1");
  expect(logs.filter(e => e.kind === "api")).toHaveLength(2);
  expect(logs.every(e => e.category === "data" && e.case === "SC-02")).toBe(true);
  expect(logs.filter(e => e.outputBytes !== undefined).map(e => e.outputBytes))
    .toEqual([Buffer.byteLength(JSON.stringify(result, null, 2)) + 1]);
  expect(JSON.parse(readFileSync(result.results[0]!.evidencePath!, "utf8")).meta.purpose).toBe("explore");
});

it("stops on expired state, a business failure or a missing capture", async () => {
  for (const failure of ["expired", "business", "capture"]) {
    const cwd = setupTempProject();
    const { runId, runDir } = runStartCommand({ cwd, slug: "stop" });
    const file = join(cwd, "create.json");
    const first = { label: "first", path: "/create", expectHttp: 200, expectJson: ["code=200"], body: {},
      recordTable: "items", recordIdPath: "id", capture: ["name=missing"] };
    writeFileSync(file, JSON.stringify([first, { ...first, label: "second" }]));
    const result = await apiBatchCommand({ cwd, runId, round: "R1", role: "teacher_a", file,
      fetchImpl: async () => Response.json({ code: failure === "business" ? 400 : 200, id: 1 },
        { status: failure === "expired" ? 401 : 200 }) });
    expect(result.results).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(loadRunFile(runDir).records).toHaveLength(failure === "capture" ? 1 : 0);
  }
});

it("blocks replay and cleanup after a lost API body until the actual ID is registered", async () => {
  const cwd = setupTempProject();
  const { runId, runDir } = runStartCommand({ cwd, slug: "lost" });
  const p = { cwd, runId, round: "R1", testCase: "SC-02" };
  let sent = 0;
  const send = () => apiRequestCommand({ ...p, pathOrUrl: "/create", method: "POST",
    recordTable: "tasks", recordIdPath: "data.id", timeoutMs: 50,
    fetchImpl: async (_, init) => {
      sent++;
      expect(loadRunFile(runDir).unregistered[0]?.write).toBeDefined();
      return new Response(new ReadableStream({
        start(controller) {
          init!.signal!.addEventListener("abort", () => controller.error(new Error("timeout")));
        },
      }));
    } });
  await expect(send()).rejects.toThrow(/RECONCILE_REQUIRED entry=1/);
  await expect(send()).rejects.toThrow(/Do not replay/);
  expect(sent).toBe(1);
  expect(planCleanup(loadRunFile(runDir), p.round).blocked).toBe(true);
  const add = { ...p, table: "tasks", recordId: "8477", createdBy: "DB read", resolveEntry: 1 };
  expect(() => recordAddCommand({ ...add, testCase: "SC-03" })).toThrow(/same round/);
  recordAddCommand(add);
  expect(planCleanup(loadRunFile(runDir), p.round)).toMatchObject({ blocked: false, totalRows: 1 });
});

it.skipIf(process.platform === "win32")("tracks a delayed browser write by exact ID, without another click", async () => {
  const cwd = setupTempProject();
  const { runId, runDir } = runStartCommand({ cwd, slug: "delayed" });
  const p = { cwd, runId, round: "R1", role: "teacher_a", testCase: "SC-04" };
  const original = process.env.PATH;
  writeFileSync(join(cwd, "agent-browser"), `#!/usr/bin/env node
const fs = require("fs");
if (process.argv.includes("click")) fs.appendFileSync("clicks", "1");
if (process.argv.includes("requests")) {
  const requests = [{id:"old",url:"/publish",status:200}];
  if (fs.existsSync("clicks")) requests.push({id:"42.1",url:"/publish",status:fs.existsSync("done")?201:0});
  console.log(JSON.stringify({success:true,data:{requests}}));
}`, { mode: 0o755 });
  process.env.PATH = cwd + delimiter + original;
  try {
    const act = () => runExecCommand({ ...p, writeTable: "tasks",
      commandArgs: ["agent-browser", "act", "click", "@e1", "--wait-api", "/publish", "--timeout-ms", "500"] });
    expect(await act()).toMatchObject({ exitCode: 1,
      write: { status: "RECONCILE_REQUIRED", entry: 1, requestIds: ["42.1"] } });
    expect((await act()).entry.note).toContain("Do not replay");
    const wait = () => runExecCommand({ ...p, commandArgs: ["agent-browser", "wait-ready",
      "--wait-api", "/publish", "--request-id", "42.1", "--timeout-ms", "500"] });
    expect((await wait()).exitCode).toBe(1);
    writeFileSync(join(cwd, "done"), "1");
    expect((await wait()).exitCode).toBe(0);
    expect(readFileSync(join(cwd, "clicks"), "utf8")).toBe("1");
    expect(loadRunFile(runDir).unregistered[0]?.write?.requestIds).toEqual(["42.1"]);
    expect(planCleanup(loadRunFile(runDir), p.round).blocked).toBe(true);
    recordAddCommand({ ...p, table: "tasks", recordId: "8477", createdBy: "UI", resolveEntry: 1 });
    expect(loadRunFile(runDir).records).toHaveLength(1);
  } finally {
    process.env.PATH = original;
  }
});

it("keeps role-bound sessions isolated and discovers only matching service routes", async () => {
  const cwd = setupTempProject();
  const { runId } = runStartCommand({ cwd, slug: "role" });
  const run = (...args: string[]) => runExecCommand({
    cwd, runId, round: "R1", driver: "agent-browser", role: "teacher_a", commandArgs: ["agent-browser", ...args],
  });
  await expect(run("--session=other", "snapshot")).rejects.toThrow(/role session/);
  await expect(run("open", "--state", "other")).rejects.toThrow(/role session/);
  await expect(run("state", "load", "other")).rejects.toThrow(/role session/);
  await expect(run("verify", "Teacher")).rejects.toThrow(/verify_url/);
  const request = { method: "GET", resourceType: "Fetch", headers: { Cookie: "secret" } };
  expect(observedRoutes("https://demo.test/api/v1", [
    ...["/api/v1/tasks/12?q=abc", "/api/v1/tasks/13", "/api/v10/other"].map(path => ({ ...request, url: "https://demo.test" + path })),
    { ...request, url: "https://another.test/api/v1/tasks" },
    { ...request, resourceType: "Image", url: "https://demo.test/api/v1/image" },
  ])).toEqual(["GET /tasks/:id"]);

  // Preserves static alphanumeric segments like v2/k12/mp4 while collapsing UUIDs & hex tokens
  expect(observedRoutes("https://demo.test/api", [
    { ...request, url: "https://demo.test/api/v2/k12/mp4/550e8400-e29b-41d4-a716-446655440000" },
    { ...request, url: "https://demo.test/api/v2/orders/65f1a2b3c4d5e6f7a8b9c0d1" },
  ])).toEqual(["GET /v2/k12/mp4/:id", "GET /v2/orders/:id"]);

  // Allows trailing slashes, SPA sub-routes, and hash query params while reporting diagnostic reasons
  expect(isMatchingVerifyRoute("https://demo.test/front/teacher/task/list?tab=1", "https://demo.test/front/teacher/task", "/login")).toEqual({ ok: true });
  expect(isMatchingVerifyRoute("https://demo.test/#/task/list?tab=2", "https://demo.test/#/task", "/login")).toEqual({ ok: true });
  expect(isMatchingVerifyRoute("https://demo.test/login?redirect=/front", "https://demo.test/front/teacher/task", "/login")).toMatchObject({
    ok: false,
    reason: expect.stringContaining("expired_indicator"),
  });
  expect(isMatchingVerifyRoute("https://demo.test/other/page", "https://demo.test/front/teacher/task")).toMatchObject({
    ok: false,
    reason: expect.stringContaining("route mismatch"),
  });

  // exec --role works even when round.browserDriver is undefined (browser.enabled=false in config)
  await expect(runExecCommand({
    cwd, runId, round: "R1", role: "teacher_a", commandArgs: ["agent-browser", "verify", "Teacher"],
  })).rejects.toThrow(/verify_url/);
});

it("supports {{var:...}} inside api batch REST paths, != in --where, and pre-redaction --where matching", async () => {
  const cwd = setupTempProject();
  const { runId } = runStartCommand({ cwd, slug: "batch-path-var" });
  const file = join(cwd, "batch-vars.json");
  const steps = [
    {
      label: "create_book",
      path: "/books",
      expectHttp: 200,
      expectJson: ["code=200"],
      body: { name: "book" },
      recordTable: "books",
      recordIdPath: "data.id",
      capture: ["bookId=data.id"],
    },
    {
      label: "create_chapter",
      path: "/books/{{var:bookId}}/chapters",
      expectHttp: 200,
      expectJson: ["code=200"],
      body: { title: "ch1" },
      recordTable: "chapters",
      recordIdPath: "data.id",
      recordParent: "books:{{var:bookId}}",
      capture: [],
    },
  ];
  const seenPaths: string[] = [];
  writeFileSync(file, JSON.stringify(steps));
  const res = await apiBatchCommand({
    cwd, runId, round: "R1", role: "teacher_a", file,
    fetchImpl: async (input) => {
      const u = new URL(String(input));
      seenPaths.push(u.pathname);
      return Response.json({ code: 200, data: { id: seenPaths.length === 1 ? "77" : "88" } });
    },
  });
  expect(res.ok).toBe(true);
  expect(seenPaths).toEqual(["/api/v1/books", "/api/v1/books/77/chapters"]);

  // Pre-validation catches undefined var in path before any HTTP call
  writeFileSync(file, JSON.stringify([{ ...steps[1], label: "bad_var_path", path: "/books/{{var:missing}}/chapters" }]));
  await expect(apiBatchCommand({
    cwd, runId, round: "R1", role: "teacher_a", file,
    fetchImpl: async () => Response.json({ code: 200 }),
  })).rejects.toThrow(/Undefined/);

  // --where supports != and filters raw objects before redacting matched output
  const whereRes = await apiRequestCommand({
    cwd, role: "teacher_a", pathOrUrl: "/items", pick: ["data.list"], maxItems: 5,
    where: ["status!=DELETED", "accessToken~tok_987"],
    fetchImpl: async () => Response.json({
      code: 200,
      data: {
        list: [
          { id: 1, status: "DELETED", accessToken: "secret_tok_987654" },
          { id: 2, status: "ACTIVE", accessToken: "secret_tok_987654" },
        ],
      },
    }),
  });
  expect(whereRes.ok).toBe(true);
  const picked = (whereRes.responseBody as Record<string, { _matchedCount: number; items: Array<Record<string, unknown>> }>)["data.list"]!;
  expect(picked._matchedCount).toBe(1);
  expect(picked.items[0]?.id).toBe(2);
  expect(picked.items[0]?.accessToken).toBe("[REDACTED]");
});

describe("selftest api request (direct HTTP probe)", () => {
  it("runs without browser, filters RFC 6265 cookies in memory, auto-records, captures vars, produces lean precision-redacted evidence, and keeps API metrics separate from UI", async () => {
    const repo = setupTempProject();
    const started = runStartCommand({ cwd: repo, slug: "share-api" });

    // 1. POST create + dual assertions + auto-record + variable capture
    const r1 = await apiRequestCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      testCase: "API-01",
      label: "API-01_create",
      role: "teacher_a",
      method: "POST",
      pathOrUrl: "/folder/create",
      body: `{"displayName":"${started.runId}_A"}`,
      expectHttp: 200,
      expectJson: ["code=200", "success=true", "data.nodeId!=null"],
      recordTable: "material_node",
      recordIdPath: "data.nodeId",
      recordMarker: `${started.runId}_A`,
      capture: ["folderA=data.nodeId", "verTok=data.versionToken"],
    });

    expect(r1.ok).toBe(true);
    expect(r1.httpStatus).toBe(200);
    expect(r1.ledger).toEqual({
      registered: true,
      table: "material_node",
      id: "590",
    });
    expect(r1.capturedKeys).toEqual(["folderA", "verTok"]);

    // Verify RFC 6265 filtering: ONLY SID & API_CK sent
    expect(lastReceivedCookie).toContain("SID=secret_sid_val_123456");
    expect(lastReceivedCookie).toContain("API_CK=secret_api_cookie");
    expect(lastReceivedCookie).not.toContain("EXPIRED_CK");
    expect(lastReceivedCookie).not.toContain("OTHER_HOST");
    expect(lastReceivedCookie).not.toContain("WRONG_PATH");
    expect(lastReceivedCookie).not.toContain("HTTPS_ONLY");
    expect(lastReceivedOrigin).toBe(baseUrl);

    // Verify evidence JSON is lean, preserves business/debug fields (versionToken, trace-id), and redacts true secrets
    expect(r1.evidencePath).toBeTruthy();
    const evText = readFileSync(r1.evidencePath!, "utf8");
    const evJson = JSON.parse(evText);
    expect(evText).not.toContain("secret_sid_val_123456");
    expect(evText).not.toContain("super-secret-access-token-xyz");
    expect(evText).not.toContain("raw-password-should-redact");
    expect(evJson.response.headers).toEqual({
      "content-type": "application/json; charset=utf-8",
      "x-trace-id": "trace-abc-999",
    });
    // Noisy Nginx/ETag/Vary headers excluded
    expect(evJson.response.headers.server).toBeUndefined();
    expect(evJson.response.headers.etag).toBeUndefined();
    // Business field versionToken preserved (NOT over-redacted!)
    expect(evJson.response.body.data.versionToken).toBe("vt-optimistic-lock-001");
    expect(evJson.response.body.data.accessToken).toBe("[REDACTED]");
    expect(evJson.response.body.data.password).toBe("[REDACTED]");
    // Variables stored outside runs/ in <workspaceRoot>/.vars/
    expect(
      existsSync(join(repo, "selftest", ".vars", `${started.runId}-R1.json`)),
    ).toBe(true);

    // 2. PUT rename using {{var:folderA}} and {{var:verTok}} + Spring Boot business-error assertion
    const r2 = await apiRequestCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      testCase: "API-03",
      label: "API-03_denied",
      role: "teacher_a",
      method: "PUT",
      pathOrUrl: "/folder/rename",
      body: '{"nodeId":"{{var:folderA}}","versionToken":"{{var:verTok}}"}',
      expectHttp: 200,
      expectJson: ["code=400", "success=false", "msg~无权限操作节点 590"],
    });
    expect(r2.ok).toBe(true);
    expect(JSON.parse(lastReceivedBody)).toEqual({
      nodeId: "590",
      versionToken: "vt-optimistic-lock-001",
    });

    // 3. List endpoint with --filter-text compacts 45 items down to only 2 matching items
    const r3 = await apiRequestCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      testCase: "API-04",
      label: "API-04_list",
      role: "teacher_a",
      method: "GET",
      pathOrUrl: "/folder/list",
      filterText: "261210demo",
      expectHttp: 200,
    });
    expect(r3.ok).toBe(true);
    const listEv = JSON.parse(readFileSync(r3.evidencePath!, "utf8"));
    expect(listEv.response.body.data.nodes._totalCount).toBe(45);
    expect(listEv.response.body.data.nodes._matchedCount).toBe(2);
    expect(listEv.response.body.data.nodes.items).toHaveLength(2);

    // 4. Verify run.json ledger has auto-registered record & metrics separate API from UI
    const runFile = loadRunFile(started.runDir);
    expect(runFile.records).toHaveLength(1);
    expect(runFile.records[0]?.id).toBe("590");

    const metricsRes = runMetricsCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      fromLog: true,
    });
    expect(metricsRes.metrics.uiStepsTotal).toBe(0);
    expect(metricsRes.metrics.apiStepsTotal).toBe(3);
    expect(metricsRes.metrics.apiStepsFailed).toBe(0);

    // 5. Entire runDir passes strict sanitize scan with 0 leaks!
    expect(sanitizeScan(started.runDir).clean).toBe(true);
  });

  it("detects 302 SSO session expiry and preserves full error body on HTTP 500 failure even when --pick is set", async () => {
    const repo = setupTempProject();
    const started = runStartCommand({ cwd: repo, slug: "err-check" });

    // 302 redirect to login -> sessionExpired: true, ok: false
    const expired = await apiRequestCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      label: "AUTH_expired",
      role: "teacher_a",
      method: "GET",
      pathOrUrl: "/protected/expired",
    });
    expect(expired.ok).toBe(false);
    expect(expired.sessionExpired).toBe(true);
    expect(expired.httpStatus).toBe(302);

    // HTTP 500 with --pick -> preserves full error payload for debugging
    const err500 = await apiRequestCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      label: "ERR_500",
      method: "GET",
      pathOrUrl: "/error500",
      expectHttp: 200,
      pick: ["code"],
    });
    expect(err500.ok).toBe(false);
    const errEv = JSON.parse(readFileSync(err500.evidencePath!, "utf8"));
    expect(errEv.response.body.msg).toContain("NullPointerException");
    expect(errEv.response.body.detail).toBe("orderId must not be null");
  });
});
