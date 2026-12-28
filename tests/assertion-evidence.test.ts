import { chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { runVerdictCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runPaceCommand, runResumeCommand, runStartCommand } from "../src/commands/run.js";

let runDir: string;
let p: { cwd: string; runId: string; round: string; id: string };
const missing = { id: "req-1", method: "GET", path: "/list", status: 200, bodyStatus: "unavailable" };

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "selftest-proof-"));
  runInit({ cwd, blackbox: true });
  const started = runStartCommand({ cwd, slug: "tasks" });
  runDir = started.runDir;
  p = { cwd, runId: started.runId, round: "R1", id: "SC-01" };
  mkdirSync(join(runDir, "evidence/R1"), { recursive: true });
  writeFileSync(join(runDir, "charter.md"), [
    "# 产品验收自测清单：任务列表", "## 需求点", "| 编号 | 需求要点 |", "| --- | --- |",
    "| REQ-01 | 两项均可见 |", "## 场景清单",
    "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01 | FUNC | PRD §1 | G1 | 核心 | 学生已有两项 |",
  ].join("\n"));
});

afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

function save(body: unknown, name = "response.json") {
  const path = "evidence/R1/" + name;
  writeFileSync(join(runDir, path), JSON.stringify(body));
  return path;
}

function render() {
  cleanupGenCommand(p);
  const r = reportRenderCommand({ ...p, write: true, force: true });
  writeFileSync(r.detailsPath, r.detailsMarkdown.replace(/<按需补充[^>]+>/g, "合成数据"));
  writeFileSync(r.reportPath, r.reportMarkdown.replace(/<请用[^>]+>/g, "已对照合成样例"));
  return r;
}

const verify = () => evidenceVerifyCommand({ ...p, requireActions: true });

it("rejects an unavailable response even when its file, scenario and manual verdict all look complete", () => {
  const record = runRecordCaseCommand({ ...p, checks: ["响应列表包含两项=pass"], reqs: "REQ-01",
    source: "PRD §1", summary: "列表两项均可见", evidence: [save(missing)] });
  runVerdictCommand({ ...p, recommendation: "pass", headline: "列表两项均可见" });
  render();
  const original = readFileSync(record.filePath, "utf8");
  const check = verify();
  expect(check.gates.files.ok).toBe(true);
  expect(check.ok).toBe(false);
  expect(check.gates.assertions.ok).toBe(false);
  expect(check.decision?.recommendation).toBe("pending");
  expect(check.gates.coverage).toMatchObject({ coreClosed: 0, reqVerifiedPercent: 0 });
  expect(check.assertionCoverage).toMatchObject({ passed: 0, pending: 1, completed: 0,
    supplements: [{ caseId: "SC-01", assertionId: "A01", reason: expect.stringMatching(/req-1.*正文/) }] });
  expect(readFileSync(record.filePath, "utf8")).toBe(original);
});

it("keeps stable IDs and requirements across preview, text edits, binding corrections and a status-only 204", () => {
  const plan = { ...p, plan: "删除成功;页面不可见", reqs: "REQ-01", requirements: ["删除成功=http", "页面不可见=page"] };
  const preview = runRecordCaseCommand({ ...plan, dryRun: true });
  expect(preview.totalRecordedCases).toBe(0);
  expect(preview.item.checks).toMatchObject([{ id: "A01", requirements: ["http"] }, { id: "A02", requirements: ["page"] }]);
  const first = runRecordCaseCommand(plan);
  expect(first.item.checks).toEqual(preview.item.checks);
  runRecordCaseCommand({ ...p, renameCheck: "@A01=请求返回 204" });
  runRecordCaseCommand({ ...p, bindings: ["@A01=REQ-02"], bindingReason: "修正归属" });
  const updated = runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence: [save({ ...missing, status: 204 })] });
  expect(updated.item.checks).toMatchObject([
    { id: "A01", text: "请求返回 204", reqs: ["REQ-02"], requirements: ["http"], status: "pass",
      bindingHistory: [{ before: ["REQ-01"], after: ["REQ-02"] }] },
    { id: "A02", status: "pending" },
  ]);
  expect(updated.assertionCoverage?.passed).toBe(1);
  const before = readFileSync(updated.filePath, "utf8");
  for (const bad of [
    { checks: ["@A99=pass"] }, { renameCheck: "@A01=页面不可见" }, { bindings: ["@A99=REQ-01"] },
    { requirements: ["@A01=array:data..list"] }, { requirements: ["@A01=httpp"] },
    { requirements: ["unknown=http"] }, { requirements: ["@A01=http", "请求返回 204=page"] },
  ]) expect(() => runRecordCaseCommand({ ...p, ...bad })).toThrow();
  expect(readFileSync(updated.filePath, "utf8")).toBe(before);
});

it("distinguishes a real empty array, missing body, wrong path, normal list and HTTP 204 without inventing a business verdict", () => {
  runRecordCaseCommand({ ...p, plan: "列表可读", reqs: "REQ-01", requirements: ["列表可读=array:data.tasks"] });
  const record = (data: unknown, result = "pass") => runRecordCaseCommand({ ...p, checks: ["@A01=" + result],
    evidence: [save({ ...missing, bodyStatus: "available", response: { data } })] });
  const empty = record({ tasks: [] }, "fail");
  expect(empty.assertionCoverage).toMatchObject({ failed: 1, completed: 1, supplements: [], reviews: [],
    observations: [{ assertionId: "A01", outcome: "empty", requestId: "req-1", requirement: "array:data.tasks" }] });
  expect(empty.reqCoverage?.verified?.failedIds).toEqual(["REQ-01"]);
  expect(record({ tasks: [] }).assertionCoverage?.passed).toBe(1);
  const gap = runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence: [save(missing, "missing.json")] });
  expect(gap.assertionCoverage).toMatchObject({ completed: 0, supplements: [{ assertionId: "A01" }], reviews: [] });
  expect(gap.reqCoverage?.verified?.count).toBe(0);
  for (const data of [{ items: [] }, { tasks: null }, { tasks: "[]" }]) {
    const wrong = record(data);
    expect(wrong.assertionCoverage).toMatchObject({ passed: 0, failed: 0, supplements: [],
      reviews: [{ reason: expect.stringContaining("data.tasks"), next: expect.stringContaining("契约") }] });
    expect(wrong.coreCoverage?.unfinished).toEqual(["SC-01"]);
  }
  const full = record({ tasks: [{ name: "PRIVATE_VALUE" }] });
  expect(full.assertionCoverage).toMatchObject({ passed: 1, supplements: [], reviews: [],
    observations: [{ outcome: "ok", requestId: "req-1", target: "evidence/R1/response.json" }] });
  expect(JSON.stringify(full.assertionCoverage)).not.toContain("PRIVATE_VALUE");
  expect(full.coreCoverage?.passed).toBe(1);
  render();
  expect(verify().ok).toBe(true);
  save({ ...missing, status: 204 });
  expect(verify().gates.assertions.ok).toBe(false);
  const http = runRecordCaseCommand({ ...p, requirements: ["@A01=http"], bindingReason: "204 只核对响应状态" });
  expect(http.assertionCoverage).toMatchObject({ passed: 1, observations: [{ requirement: "http", reason: expect.stringContaining("204") }] });
  expect(verify().ok).toBe(true);
});

it("requires both response and page for one assertion without borrowing its sibling's evidence", () => {
  const req = save({ ...missing, bodyStatus: "available", response: { data: { list: [] } } });
  const page = "evidence/R1/page.txt";
  writeFileSync(join(runDir, page), "列表为空");
  runRecordCaseCommand({ ...p, plan: "响应可读;展示一致", reqs: "REQ-01",
    requirements: ["响应可读=array:data.list", "展示一致=array:data.list,page"] });
  runRecordCaseCommand({ ...p, checks: ["响应可读=pass"], evidence: [req, page] });
  for (const evidence of [[], [req], [page]]) {
    const partial = runRecordCaseCommand({ ...p, checks: ["展示一致=pass"], evidence });
    expect(partial.assertionCoverage).toMatchObject({ passed: 1, pending: 1, supplements: [{ assertionId: "A02" }] });
    expect(partial.reqCoverage?.verified?.partialIds).toEqual(["REQ-01"]);
    expect(partial.coreCoverage?.partial).toBe(1);
  }
  const done = runRecordCaseCommand({ ...p, checks: ["展示一致=pass"], evidence: [req, page] });
  expect(done.assertionCoverage).toMatchObject({ passed: 2, pending: 0, supplements: [], reviews: [] });
  expect(done.reqCoverage?.verified?.passedIds).toEqual(["REQ-01"]);
  expect(done.coreCoverage?.passed).toBe(1);
  const later = runRecordCaseCommand({ ...p, checks: ["@A02=pass"], evidence: [save(missing, "new.json"), page] });
  expect(later.assertionCoverage).toMatchObject({ passed: 1, pending: 1, supplements: [{ assertionId: "A02" }] });
  expect(later.item.evidence.map(e => e.path)).toContain(req);
});

it("accepts the API command's archived JSON and status while refusing a filtered list as the original", async () => {
  const call = async (label: string, status = 200, filtered = false) => {
    const response = status === 204 ? null : JSON.stringify({ data: { list: [{ id: 1, enabled: false }] } });
    const result = await apiRequestCommand({ ...p, label, testCase: p.id, method: "GET",
      pathOrUrl: "http://localhost:8080/list", expectHttp: status, noDefaultAssertions: true,
      ...(filtered ? { pick: ["data.list"], where: ["enabled=true"] } : { brief: true }),
      fetchImpl: async () => new Response(response, { status }) });
    expect(result.evidencePath).toBe(join(runDir, "evidence/R1", label + ".json"));
    return label + ".json";
  };
  const normal = runRecordCaseCommand({ ...p, checks: ["接口列表=pass"], reqs: "REQ-01",
    requirements: ["接口列表=array:data.list,json:data.list.0.enabled"], evidence: [await call("normal")] });
  expect(normal.assertionCoverage).toMatchObject({ passed: 1, observations: [{ outcome: "ok" }, { outcome: "ok" }] });
  const projected = runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence: [await call("filtered", 200, true)] });
  expect(projected.assertionCoverage?.passed).toBe(0);
  const noBody = runRecordCaseCommand({ ...p, checks: ["@A01=pass"], requirements: ["@A01=http"],
    bindingReason: "空正文样例改核对响应状态", evidence: [await call("no-body", 204)] });
  expect(noBody.assertionCoverage).toMatchObject({ passed: 1, observations: [{ reason: expect.stringContaining("204") }] });
});

it("fails closed on ambiguous, unreadable, cross-round or untrusted proof without disclosing payloads", () => {
  const proof = { ...missing, bodyStatus: "available", response: [{ enabled: false }] };
  const inspect = (path: string, rule = "array:$") => runRecordCaseCommand({ ...p,
    checks: ["列表=pass"], reqs: "REQ-01", requirements: ["列表=" + rule],
    bindingReason: "按样例核对不同响应字段", evidence: [path] }).assertionCoverage!;
  expect(inspect(save(proof)).passed).toBe(1);
  expect(inspect(save([proof, missing])).reviews).toHaveLength(1);
  expect(inspect(save(proof), "json:0.enabled").passed).toBe(1);
  for (const path of ["0x.enabled", "0.toString", "length"]) {
    expect(inspect(save(proof), "json:" + path).reviews).toHaveLength(1);
  }
  for (const bodyStatus of [undefined, "unavailable", "capture-failed", "non-json"]) {
    expect(inspect(save({ ...proof, bodyStatus })).supplements).toHaveLength(1);
  }
  expect(inspect(save({ ...proof, status: 0 }), "http").passed).toBe(0);
  expect(inspect(save({ ...proof, round: "R2" })).passed).toBe(0);
  writeFileSync(join(runDir, "evidence/R1/broken.json"), "{");
  expect(inspect("broken.json").passed).toBe(0);
  mkdirSync(join(runDir, "evidence/R2"));
  const other = "evidence/R2/other.json";
  writeFileSync(join(runDir, other), JSON.stringify(proof));
  expect(inspect(other).passed).toBe(0);
  const outside = join(p.cwd, "outside.json");
  writeFileSync(outside, JSON.stringify({ ...proof, id: "DO_NOT_READ" }));
  for (const [name, target] of [["foreign", outside], ["previous", join(runDir, other)]] as const) {
    symlinkSync(target, join(runDir, "evidence/R1", name + ".json"));
    const result = inspect(name + ".json");
    expect(result.passed).toBe(0);
    expect(JSON.stringify(result)).not.toContain("DO_NOT_READ");
  }
});

it("keeps old scenario-only evidence visibly unbound and never lets a new assertion borrow it", () => {
  const file = join(runDir, "case-results-R1.json");
  const legacy = JSON.stringify({ round: "R1", cases: [{ id: p.id, status: "通过", verifiedReqs: ["REQ-01"],
    checks: [{ text: "旧断言", reqs: ["REQ-01"], status: "pass" }], evidence: [save({ ok: true })] }] });
  writeFileSync(file, legacy);
  render();
  const old = verify();
  expect(old.assertionCoverage).toMatchObject({ passed: 1, observations: [{ outcome: "legacy" }] });
  expect(readFileSync(file, "utf8")).toEqual(legacy);
  const added = runRecordCaseCommand({ ...p, checks: ["新断言=pass"], reqs: "REQ-01" });
  expect(added.assertionCoverage).toMatchObject({ passed: 1, pending: 1, supplements: [{ assertionId: "A01" }] });
  expect(added.reqCoverage?.verified?.passedIds).toEqual([]);
  expect(added.item.checks?.[0]?.id).toBeUndefined();
  expect(reportRenderCommand(p).detailsMarkdown).toContain("未精确绑定");
});

it("never interprets malformed requirement metadata as satisfied", () => {
  const record = runRecordCaseCommand({ ...p, checks: ["列表=pass"], reqs: "REQ-01", requirements: ["列表=array:$"],
    evidence: [save({ ...missing, bodyStatus: "available", response: [] })] });
  render();
  expect(verify().ok).toBe(true);
  const file = JSON.parse(readFileSync(record.filePath, "utf8"));
  for (const invalid of [[], "array:$", ["typo:$"], [null]]) {
    file.cases[0].checks[0].requirements = invalid;
    writeFileSync(record.filePath, JSON.stringify(file));
    expect(verify().ok).toBe(false);
    expect(verify().decision?.recommendation).not.toBe("pass");
  }
});

it("keeps evidence diagnostics in details and requires only the cause and next step for core gaps", () => {
  runRecordCaseCommand({ ...p, plan: "响应状态;列表项;页面字段", reqs: "REQ-01",
    requirements: ["响应状态=http", "列表项=array:data.list", "页面字段=json:data.title"] });
  runRecordCaseCommand({ ...p, checks: ["@A01=pass", "@A02=pass"], evidence: [save(missing)] });
  runRecordCaseCommand({ ...p, checks: ["@A03=pass"], evidence: [save({ ...missing, id: "req-2",
    bodyStatus: "available", response: { data: { name: "PRIVATE_VALUE" } } }, "detail.json")] });
  const report = render();
  expect(report.stats.counts.partial).toBe(1);
  expect(report.detailsMarkdown).toContain("断言 1/3");
  expect(report.detailsMarkdown).not.toContain("PRIVATE_VALUE");
  expect(report.detailsMarkdown).toMatch(/A02.*列表项.*req-1.*正文/);
  expect(report.detailsMarkdown).toMatch(/A03.*页面字段.*data.title/);
  expect(report.reportMarkdown).not.toMatch(/req-1|data.title|按角色和前后状态|待指定负责人/);
  const rejected = verify();
  expect(rejected.gates.assertions.ok).toBe(false);
  expect(rejected.gates.assertions.issues.join()).toMatch(/SC-01.*A02.*req-1/);
  expect(rejected.gates.assertions.issues.join()).toMatch(/A03.*契约/);
  expect(rejected.decision?.recommendation).toBe("conditional");

  runRecordCaseCommand({ ...p, checks: ["@A02=pending", "@A03=pending"] });
  render();
  expect(verify().gates.assertions.issues.join()).toContain("--reason");
  runRecordCaseCommand({ ...p, reason: "样本尚未返回完整数据", next: "更换有列表和详情的样本核对" });
  const updated = render();
  expect(updated.reportMarkdown).not.toMatch(/样本尚未返回完整数据|更换有列表和详情|核心验证受阻/);
  expect(updated.detailsMarkdown).toMatch(/SC-01\/A02.*样本尚未返回完整数据.*更换有列表和详情/);
  expect(updated.detailsMarkdown).toMatch(/SC-01\/A03.*样本尚未返回完整数据.*更换有列表和详情/);
  const limited = verify();
  expect(limited.gates.assertions.issues).toEqual([]);
  expect(limited.ok).toBe(true);
  expect(limited.assertionCoverage?.supplements).toHaveLength(1);
  expect(limited.assertionCoverage?.reviews).toHaveLength(1);
  expect(limited.decision?.recommendation).toBe("conditional");
});

it("prioritizes only the affected core assertion on resume while preserving out-of-plan diagnostics", () => {
  runRecordCaseCommand({ ...p, checks: ["删除状态=pass", "响应可读=pass"], reqs: "REQ-01",
    requirements: ["删除状态=http", "响应可读=json:data"], evidence: [save(missing)] });
  runRecordCaseCommand({ ...p, id: "SC-02", checks: ["另一分支=pass"], evidence: [save(missing)] });
  const resume = runResumeCommand(p);
  expect(resume.reusableCases).toEqual([]);
  expect(resume.remainingCases).toMatchObject([
    { id: "SC-01", status: "部分覆盖", pendingAssertions: ["响应可读"], next: expect.stringMatching(/A02.*req-1.*补采/) },
  ]);
  expect(resume.optionalCases).toMatchObject([
    { id: "SC-02", status: "未执行", pendingAssertions: ["另一分支"] },
  ]);
  expect(runPaceCommand(p).assertionCoverage?.supplements).toHaveLength(2);
  runRecordCaseCommand({ ...p, checks: ["@A02=pass"], evidence: [save({
    ...missing, id: "req-2", bodyStatus: "available", response: { data: [] },
  }, "fixed.json")] });
  expect(runResumeCommand(p).reusableCases).toEqual([{ id: "SC-01", status: "通过" }]);
});

it("keeps recorded failures blocking when proof is lost, without counting them as closed", () => {
  const file = save(missing);
  runRecordCaseCommand({ ...p, checks: ["状态可读=pass"], requirements: ["状态可读=http"], reqs: "REQ-01", evidence: [file] });
  for (const result of [
    { checks: ["列表可读=pass"], status: "失败", failedReqs: "REQ-01" },
    { checks: ["列表可读=fail"] },
  ]) {
    const record = runRecordCaseCommand({ ...p, ...result, reqs: "REQ-01", requirements: ["列表可读=array:$"], evidence: [file] });
    expect(record.reqCoverage?.validVerified?.count).toBe(0);
    expect(record.coreCoverage?.failed).toBe(0);
    render();
    const rejected = verify();
    expect(rejected.decision?.recommendation).toBe("block");
    expect(rejected.gates.assertions.ok).toBe(false);
  }
});

it("does not accept a charter, blank DOM text or a JSON file renamed as a screenshot as page proof", () => {
  writeFileSync(join(runDir, "evidence/R1/blank.txt"), "   \n");
  for (const path of ["charter.md", "blank.txt", save(missing, "not-page.png")]) {
    const record = runRecordCaseCommand({ ...p, checks: ["页面可见=pass"], reqs: "REQ-01",
      requirements: ["页面可见=page"], evidence: [path] });
    expect(record.assertionCoverage?.passed, path).toBe(0);
  }
});

it("does not mistake an API response saved with a text extension for local page or generic proof", () => {
  const path = save({ meta: { round: "R1" }, request: { method: "POST" },
    response: { status: 204, bodyStatus: "unavailable", body: "" } }, "result.txt");
  const record = runRecordCaseCommand({ ...p, checks: ["页面=pass", "列表=pass", "状态=pass"],
    requirements: ["页面=page", "状态=http"], reqs: "REQ-01", evidence: [path] });
  expect(record.assertionCoverage).toMatchObject({ passed: 1, pending: 2,
    supplements: [{ text: "页面" }, { text: "列表" }] });
});

it("does not allow a forced pass to hide an unbound evidence gap or an open check", () => {
  const current = { ...p, status: "通过", passedReqs: "REQ-01" };
  runRecordCaseCommand({ ...current, checks: ["状态=pass"], requirements: ["状态=http"], evidence: [save(missing)] });
  for (const status of ["pass", "pending"]) {
    const result = runRecordCaseCommand({ ...current, checks: ["列表=" + status],
      requirements: ["列表=array:$"], evidence: [save(missing)] });
    expect(result.coreCoverage?.passed).toBe(0);
    expect(result.reqCoverage?.validVerified?.passedIds).toEqual([]);
  }
});

it("requires an explicit proof when reversing a verdict while keeping the old evidence for review", () => {
  const first = save({ ...missing, bodyStatus: "available", response: [] });
  runRecordCaseCommand({ ...p, checks: ["列表有数据=fail"], requirements: ["列表有数据=array:$"],
    reqs: "REQ-01", evidence: [first] });
  const reversed = runRecordCaseCommand({ ...p, checks: ["@A01=pass"] });
  expect(reversed.assertionCoverage?.passed).toBe(0);
  expect(reversed.item.evidence.map(e => e.path)).toContain(first);
  const second = save({ ...missing, bodyStatus: "available", response: [1] }, "again.json");
  const corrected = runRecordCaseCommand({ ...p, checks: ["@A01=pass"], evidence: [second] });
  expect(corrected.assertionCoverage?.passed).toBe(1);
  expect(corrected.item.evidence.map(e => e.path)).toEqual([first, second]);
  expect(runRecordCaseCommand({ ...p, checks: ["@A01=pass"] }).assertionCoverage?.passed).toBe(1);
});

// A creation receipt is evidence for a shared prerequisite, not for downstream list contents.
it("keeps a single publication follow-up across blocked list checks without auditing the wrong response", () => {
  const receipt = save({ meta: { round: "R1" }, request: { method: "POST" },
    response: { status: 200, body: { data: { id: 42 } } } });
  const followUp = { reason: "新任务尚未发布", owner: "测试", next: "只读核对发布状态后再验证", done: "两个区间均已验证" };
  for (const id of [p.id, "SC-02"]) {
    runRecordCaseCommand({ ...p, id, checks: ["原页=blocked", "刷新=blocked"], reqs: id === p.id ? "REQ-01" : undefined,
      requirements: ["原页=array:data.list,page", "刷新=array:data.list,page"], evidence: [receipt], ...followUp });
  }
  const report = render();
  expect(report.reportMarkdown.match(/新任务尚未发布/g)).toHaveLength(1);
  expect(report.reportMarkdown).not.toContain("核对接口契约");
  const check = verify();
  expect(check.assertionCoverage).toMatchObject({ blocked: 4, completed: 0, reviews: [], supplements: [] });
  expect(check.assertionCoverage?.observations.map(o => o.outcome)).toEqual(Array(4).fill("blocked"));
  expect(check.decision?.recommendation).not.toBe("pass");
  expect(runResumeCommand(p).remainingCases[0]).toMatchObject({ next: followUp.next, pendingAssertions: ["原页", "刷新"] });
  // Once unblocked the list is still unverified. Never recycle the receipt.
  const next = runRecordCaseCommand({ ...p, checks: ["@A01=pending"] });
  expect(next.assertionCoverage).toMatchObject({ blocked: 3, reviews: [], supplements: [{ assertionId: "A01" }] });
  expect(next.item.evidence.map(e => e.path)).toContain(receipt);
  const verdict = runRecordCaseCommand({ ...p, checks: ["@A02=pass"] });
  expect(verdict.assertionCoverage).toMatchObject({ passed: 0, blocked: 2, pending: 2 });
});

function page(name: string) {
  const path = "evidence/R1/" + name + ".txt";
  writeFileSync(join(runDir, path), "页面快照");
  return path;
}

it("accepts several pages for a bare page rule but still binds precise page and DB snapshots by label", () => {
  const req = save({ ...missing, role: "student", path: "/tasks/42/submit" });
  const before = page("zero"), after = page("one");
  const db = save([{ submitted: 1 }], "readback.json");
  const record = (rules: string, evidence: string[]) => runRecordCaseCommand({ ...p, checks: ["提交后统计更新=pass"],
    reqs: "REQ-01", requirements: ["提交后统计更新=" + rules],
    bindingReason: "分组核对页面和数据库标签", evidence }).assertionCoverage!;
  const refs = [req, "after=" + after, "落库=" + db, "before=" + before];
  for (const input of [refs, [...refs].reverse()]) {
    const result = record("http,page", input);
    expect(result).toMatchObject({ passed: 1, reviews: [], supplements: [] });
    expect(result.observations.map(o => o.target).sort()).toEqual([req, before, after].sort());
  }
  render();
  expect(verify().ok).toBe(true);
  const rules = "http,page:before,page:after,db:落库";
  for (const input of [refs, [...refs].reverse()]) {
    const result = record(rules, input);
    expect(result.passed).toBe(1);
    expect(result.observations.map(o => o.target)).toEqual([req, before, after, db]);
  }
  expect(render().detailsMarkdown).toMatch(/page:after.*one.txt/);
  expect(verify().ok).toBe(true);
  expect(record(rules, refs.slice(0, 3)).supplements).toHaveLength(1);
  expect(record(rules, [...refs, "after=" + before]).reviews).toHaveLength(1);
  expect(record(rules, [req, "after=" + before, "before=" + before, "落库=" + db]).passed).toBe(0);
  expect(record("http,db:落库", [req, "落库=" + after]).passed).toBe(0);
  expect(record("http,db:落库", ["落库=" + req]).passed).toBe(0);
  expect(record("http,db:前,db:后", [req, "前=" + db, "后=" + db]).passed).toBe(0);
  expect(record("http,db:落库", [req, "落库=" + save([], "empty.json")]).passed).toBe(1);
});

it("reserves exact pages before matching bare pages in either rule order, including file aliases", () => {
  const before = page("before"), next = page("next");
  const alias = "evidence/R1/alias.txt", link = "evidence/R1/link.txt", shot = "evidence/R1/shot.png";
  symlinkSync("before.txt", join(runDir, alias));
  linkSync(join(runDir, before), join(runDir, link));
  writeFileSync(join(runDir, shot), Buffer.from("89504e470d0a1a0a", "hex"));
  const exact = "before=" + before;
  for (const rules of ["page,page:before", "page:before,page"]) {
    const record = (...evidence: string[]) => runRecordCaseCommand({ ...p, checks: ["翻页=pass"],
      reqs: "REQ-01", requirements: ["翻页=" + rules], evidence }).assertionCoverage!;
    expect(record(exact).passed).toBe(0);
    expect(record(exact, alias).passed).toBe(0);
    expect(record(exact, link).passed).toBe(0);
    expect(record(exact, "before=" + next, shot).passed).toBe(0);
    for (const refs of [[exact, next, shot], [shot, next, exact]]) {
      const result = record(...refs);
      expect(result).toMatchObject({ passed: 1, supplements: [], reviews: [] });
      expect(result.observations.filter(o => o.requirement === "page:before")).toMatchObject([{ target: before }]);
      expect(result.observations.filter(o => o.requirement === "page").map(o => o.target).sort()).toEqual([next, shot]);
    }
  }
});

it("checks every explicit reference before matching a valid page, including blank and foreign materials", () => {
  const valid = page("valid"), blank = page("blank"), denied = page("denied");
  const empty = "evidence/R1/empty.json", old = "evidence/R2/old.txt";
  writeFileSync(join(runDir, empty), "");
  writeFileSync(join(runDir, blank), " \t\n");
  chmodSync(join(runDir, denied), 0);
  mkdirSync(join(runDir, "evidence/R2"));
  writeFileSync(join(runDir, old), "上一轮");
  const external = join(p.cwd, "outside.txt");
  writeFileSync(external, "DO_NOT_READ");
  const escape = "evidence/R1/outside.txt", previous = "evidence/R1/previous.txt";
  symlinkSync(external, join(runDir, escape));
  symlinkSync(join(runDir, old), join(runDir, previous));
  writeFileSync(join(runDir, "details-R2.md"), "旧明细");
  const bad = [blank, denied, empty, old, escape, previous, "evidence/R1/no.txt", "../outside.txt",
    "evidence/R1/%2e%2e/%2e%2e/charter.md", "charter.md", "run.json", "details-R2.md",
    save({ ...missing, round: "R2" }), save({ ...missing, runId: "other" }, "other.json")];
  const result = runRecordCaseCommand({ ...p, checks: ["页面=pass"], requirements: ["页面=page"],
    reqs: "REQ-01", evidence: [valid, ...bad] }).assertionCoverage!;
  expect(result.passed).toBe(0);
  expect(result.observations).toMatchObject(bad.map(target => ({
    target, outcome: "missing", invalidReference: true, reason: expect.stringContaining(target),
  })));
  expect(JSON.stringify(result)).not.toContain("DO_NOT_READ");
  render();
  const strict = verify();
  expect(strict.ok).toBe(false);
  for (const target of bad) expect(strict.gates.assertions.issues.join()).toContain(target);
});

it.each(["pass", "pending", "blocked"])("reports invalid %s references even when they never appeared in Markdown", status => {
  const record = runRecordCaseCommand({ ...p, checks: ["页面=" + status], requirements: ["页面=page"],
    evidence: [page("valid")], reqs: "REQ-01", reason: "下一页尚未加载", next: "加载后核对列表" });
  render();
  const data = JSON.parse(readFileSync(record.filePath, "utf8"));
  const hidden = "evidence/R1/hidden.json";
  data.cases[0].checks[0].evidence.push({ label: "遗漏", path: hidden }, { label: "空白", path: " " }, null);
  writeFileSync(record.filePath, JSON.stringify(data));
  const check = verify();
  expect(check.gates.files.ok).toBe(true);
  expect(check.gates.assertions.ok).toBe(false);
  expect(check.gates.assertions.issues.join()).toContain(hidden);
  expect(check.assertionCoverage?.observations).toMatchObject([hidden, "", ""].map(target => ({
    outcome: "missing", target, invalidReference: true, recordedStatus: status,
  })));
});

it("ties a cross-role readback to the exact task, request and action and rejects swapped capture steps", () => {
  const req = save({ ...missing, role: "student", round: "R1", path: "/tasks/42/submit" });
  const before = page("before"), after = page("after");
  const capture = (file: string) => ({ pageCapture: { file, role: "teacher" } });
  const archive = { actionId: "click-1", role: "student", scope: "new", missing: 0,
    proofs: [{ file: "response.json", id: missing.id, bodyStatus: missing.bodyStatus }] };
  function log(action = archive, shot = capture("after.txt")) {
    const lines = [capture("before.txt"), { archive: action }, shot].map((v, i) => JSON.stringify({
      round: "R1", ts: new Date(i * 1000).toISOString(), phase: "exec", ok: true, durationMs: 20,
      action: "browser", ...v,
    }));
    writeFileSync(join(runDir, "step-log-R1.jsonl"), lines.join("\n") + "\n");
  }
  log();
  const rules = "http,role:student,path:/tasks/42/submit,request:req-1,action:click-1,page:before@teacher,page:after@teacher";
  const record = (spec = rules, first = before, last = after) => runRecordCaseCommand({ ...p, checks: ["提交后统计更新=pass"],
    reqs: "REQ-01", requirements: ["提交后统计更新=" + spec], bindingReason: "逐项验证跨角色请求约束",
    evidence: [req, "after=" + last, "before=" + first] }).assertionCoverage!;
  expect(record()).toMatchObject({ passed: 1, reviews: [], supplements: [] });
  for (const spec of [rules.replace("student", "another"), rules.replace("42", "4"),
    rules.replace("req-1", "req-2"), rules.replace("click-1", "click-2"), rules.replace("after@teacher", "after@student")]) {
    expect(record(spec).passed, spec).toBe(0);
  }
  expect(record(rules, after, before).passed).toBe(0);
  for (const changed of [{ scope: "history" }, { role: "other" },
    { proofs: [{ ...archive.proofs[0]!, bodyStatus: "available" }] },
    { proofs: [{ ...archive.proofs[0]!, file: "other.json" }] }]) {
    log({ ...archive, ...changed });
    expect(record().passed).toBe(0);
  }
  log(archive, capture("unknown.txt"));
  expect(record().passed).toBe(0);
  log();
  expect(record().passed).toBe(1);
  render();
  expect(verify().ok).toBe(true);
  // Substitution after recording must invalidate the decision on strict verification.
  save({ ...missing, role: "student", round: "R1", path: "/tasks/43/submit" });
  expect(verify().gates.assertions.ok).toBe(false);
});

it("matches API roles and exact URL paths without printing private request data", () => {
  const api = save({ meta: { round: "R1", auth: { role: "teacher" } },
    request: { url: "https://demo.invalid/tasks/42?private=HIDDEN" }, response: { status: 200, body: {} } });
  const record = (rules: string) => runRecordCaseCommand({ ...p, checks: ["查看任务=pass"],
    reqs: "REQ-01", requirements: ["查看任务=" + rules],
    bindingReason: "分项核对接口角色和路径", evidence: [api] }).assertionCoverage!;
  expect(record("http,role:teacher,path:/tasks/42").passed).toBe(1);
  const wrong = record("http,role:other,path:/tasks/4");
  expect(wrong.reviews).toHaveLength(1);
  expect(JSON.stringify(wrong)).not.toContain("HIDDEN");
  for (const invalid of ["role:teacher", "http,path:/tasks?x", "http,role:", "http,request:", "http,page:before@"]) {
    expect(() => record(invalid)).toThrow();
  }
  for (const meta of [{ runId: p.runId, auth: { mode: "anonymous", role: "teacher" } },
    { runId: "other-run", auth: { mode: "cookie", role: "teacher" } }]) {
    save({ meta: { ...meta, round: "R1" }, request: {}, response: { status: 200 } });
    expect(record("http,role:teacher").passed).toBe(0);
  }
  save({ ...missing, runId: "other-run", round: "R1" });
  expect(record("http").passed).toBe(0);
});
