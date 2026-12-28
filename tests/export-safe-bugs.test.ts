import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { exportBugsCommand, runBugCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { runLogStepCommand, runStartCommand } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";
import { buildBugsExport } from "../src/core/export-bugs.js";
import { validatedEvidence } from "../src/core/export-delivery.js";

let cwd: string, runDir: string;
let p: { cwd: string; runId: string; round: string };
const save = (name: string, value: string | Buffer) => writeFileSync(join(runDir, name), value);
const preview = (bugIds?: string[], layout?: "flat" | "split") => buildBugsExport({
  runDir, round: "R1", config: loadConfig(cwd).config, bugIds, layout, failOnSafetyError: false,
});

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "selftest-prune-"));
  runInit({ cwd, blackbox: true });
  const run = runStartCommand({ cwd, slug: "tasks" });
  runDir = run.runDir;
  p = { cwd, runId: run.runId, round: "R1" };
  save("charter.md", [
    "## 需求点", "- REQ-01", "## 场景清单",
    "| 用例 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01 | PRD §1 | G1 | 核心 | 学生已有任务 |",
  ].join("\n"));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

it.each(["flat", "split"] as const)("labels optional suggestions without inventing a required fix in %s", layout => {
  runBugCommand({ ...p, id: "BUG-01", title: "可增加快捷入口", severity: "P3", impactKind: "advice" });
  runBugCommand({ ...p, id: "BUG-02", title: "保存丢失", severity: "P1" });
  const advice = preview(["BUG-01"], layout);
  expect(advice.allDefects).toMatchObject([{ id: "BUG-02" }, { id: "BUG-01", impactKind: "advice" }]);
  expect(advice.bugsMarkdown).toMatch(/体验建议.*可增加快捷入口/);
  expect(advice.bugsMarkdown).not.toMatch(/修复验收标准|按上述预期复测通过|BUG-02|保存丢失/);
  expect(advice.bugsMarkdown).toContain("本轮发现 1 个待修复缺陷，其中 P1 1 个。");
  const mixed = preview(undefined, layout).bugsMarkdown;
  expect(mixed).toContain("体验建议");
  expect(mixed.match(/按上述预期复测通过/g)).toHaveLength(1);
  runBugCommand({ ...p, id: "BUG-01", acceptance: ["入口可达"] });
  expect(preview(["BUG-01"], layout).bugsMarkdown).toContain("入口可达");
});

it.each(["flat", "split"] as const)("exports only evidence of the chosen failure and its retest condition in %s", layout => {
  const good = "evidence/R1/wrong-user.json", passed = "evidence/R1/pass.json";
  save(good, '{"userId":1}');
  save(passed, '{"unrelated":2}');
  runBugCommand({ ...p, id: "BUG-01", title: "批阅定位错误", severity: "P1", cases: "SC-01",
    dataNote: "内部备注 PRIVATE_DATA", codeHint: "PRIVATE_HINT", codeFiles: ["src/PRIVATE_SOURCE.ts"],
    steps: ["点击乙的批阅入口"], actual: "打开了甲的答卷", acceptance: ["打开乙的第一题"] });
  runBugCommand({ ...p, id: "BUG-02", title: "另一缺陷", evidence: [passed] });
  const c = { ...p, id: "SC-01", reqs: "REQ-01" };
  runRecordCaseCommand({ ...c, checks: ["入口=pass"], evidence: [passed] });
  runRecordCaseCommand({ ...c, checks: ["定位=fail", "批阅保存=blocked"], evidence: [good] });
  runRecordCaseCommand({ ...p, id: c.id, forCheck: "@A03", blockedBy: "BUG-01" });
  runLogStepCommand({ ...p, phase: "exec", action: "click", testCase: c.id, note: "PRIVATE_TOOL", ok: true, durationMs: 1 });
  const result = preview(["BUG-01"], layout);
  expect(result.safety.ok).toBe(true);
  expect(result.evidenceFiles.map(e => e.sourceRelPath)).toEqual([good]);
  expect(result.bugsMarkdown).toContain("点击乙的批阅入口");
  expect(result.bugsMarkdown).toContain("打开乙的第一题");
  expect(result.bugsMarkdown).toContain("批阅保存");
  expect(result.bugsMarkdown).not.toMatch(/PRIVATE|BUG-02|另一缺陷|未执行/);
  expect(JSON.stringify(result.allDefects)).not.toContain("PRIVATE");
  expect(result.zipBuffer.length).toBeGreaterThan(0);
});

it("never borrows unselected cards' attachments through a shared failed case", () => {
  const only = "evidence/R1/only.json", other = "evidence/R1/other.json";
  save(only, '{"userId":1}');
  save(other, '{"userId":2}');
  runRecordCaseCommand({ ...p, id: "SC-01", status: "失败", failedReqs: "REQ-01", evidence: [only, other] });
  for (const [id, file] of [["BUG-01", only], ["BUG-02", other]] as const) {
    runBugCommand({ ...p, id, title: id, cases: "SC-01", evidence: [file] });
  }
  expect(preview(["BUG-01"]).evidenceFiles.map(f => f.sourceRelPath)).toEqual([only]);
});

it("never collects evidence from a different failure still lacking a card", () => {
  save("charter.md", [
    "## 需求点", "- REQ-01", "- REQ-02", "## 场景清单",
    "| 用例 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01、REQ-02 | PRD §1 | G1 | 核心 | 学生已有任务 |",
  ].join("\n"));
  const sc = { ...p, id: "SC-01" };
  const own = "evidence/R1/sort.json", other = "evidence/R1/filter.json";
  save(own, '{"ordered":false}');
  save(other, '{"filtered":false}');
  runRecordCaseCommand({ ...sc, checks: ["排序=fail"], reqs: "REQ-01", evidence: [own] });
  runRecordCaseCommand({ ...sc, checks: ["筛选=fail"], reqs: "REQ-02", evidence: [other] });
  runBugCommand({ ...p, id: "BUG-01", title: "排序错误", cases: "SC-01", reqs: "REQ-01" });
  const selected = preview(["BUG-01"]);
  expect(selected.evidenceFiles.map(e => e.sourceRelPath)).toEqual([own]);
  expect(selected.bugsMarkdown).toContain("本轮存在实测失败，待核对缺陷总数。");
  expect(selected.bugsMarkdown).not.toMatch(/filter.json|筛选|相邻业务/);
});

it("does not include raw logs even if they contain no recognized diagnostic fields", () => {
  save("evidence/R1/capture.log", "处理请求的后续记录");
  save("evidence/R1/capture.jsonl", '{"event":"处理详情"}');
  runBugCommand({ ...p, id: "BUG-01", title: "任务排序", evidence: ["capture.log", "capture.jsonl"] });
  expect(preview()).toMatchObject({ safety: { ok: false }, evidenceFiles: [], bugsMarkdown: "" });
  expect(() => exportBugsCommand(p)).toThrow(/日志/);
});

it("honors an empty selection instead of exporting every open card", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "待复测" });
  const result = buildBugsExport({ runDir, round: "R1", config: loadConfig(cwd).config, bugIds: [], allowEmpty: true });
  expect(result.includedDefects).toEqual([]);
  expect(result.zipBuffer.length).toBe(0);
});

it("keeps unsafe defect titles, evidence labels and paths out of the preview response", () => {
  save("evidence/R1/data.json", '{"rows":[]}');
  runBugCommand({ ...p, id: "BUG-01", title: "password=PRIVATE_TITLE",
    evidence: ["Bearer PRIVATE_LABEL_123456789=evidence/R1/data.json"] });
  const result = preview();
  expect(result.safety.ok).toBe(false);
  expect(JSON.stringify(result)).not.toMatch(/PRIVATE_TITLE|PRIVATE_LABEL/);
  runBugCommand({ ...p, id: "../oops", title: "文件路径被误用为编号" });
  expect(() => preview(["../oops"])).toThrow(/缺陷编号/);
});

it("does not silently select closed cards when no active card remains", () => {
  runBugCommand({ ...p, id: "BUG-01", title: "已修复", status: "fixed" });
  expect(() => preview()).toThrow(/活跃缺陷/);
  expect(preview(["BUG-01"]).includedDefects).toMatchObject([{ id: "BUG-01" }]);
});

it("rejects mislinked, disguised, internal, foreign and missing evidence in both preview and download", () => {
  const sql = "DELETE FROM tasks WHERE id IN (42);";
  save("cleanup-R1.sql", sql);
  mkdirSync(join(runDir, "evidence/R2"));
  save("evidence/R2/legal.json", '{"ok":true}');
  for (const [name, data] of [
    ["copy.sql", sql], ["renamed.txt", sql], ["fake.png", sql], ["fake.json", sql],
    ["raw.json", JSON.stringify({ sql })], ["raw-log.txt", "内部清理\n" + sql],
    ["status.json", '{"by":"reviewer","note":"PRIVATE_REVIEW"}'],
    ["response.json", '{"round":"R2","path":"/list","status":200}'],
    ["secret.json", '{"password":"very_private_credential"}'],
    ["local.json", '{"path":"/Users/somebody/private/data"}'],
    ["snapshot.txt", "   "],
    ["trace.jsonl", '{"phase":"prep","action":"login","note":"PRIVATE_REVIEW"}'],
    ["receipt.txt", '{"by":"reviewer","note":"PRIVATE_REVIEW"}'],
    ["renamed.json", '{"schema":1,"round":"R1","cases":[{"note":"PRIVATE_REVIEW"}]}'],
    ["array.json", '[{"path":"/tasks","round":"R2","status":200,"response":{}}]'],
  ] as const) save("evidence/R1/" + name, data);
  symlinkSync(join(runDir, "cleanup-R1.sql"), join(runDir, "evidence/R1/alias.json"));
  linkSync(join(runDir, "cleanup-R1.sql"), join(runDir, "evidence/R1/alias.txt"));
  const names = ["copy.sql", "renamed.txt", "fake.png", "fake.json", "raw.json", "raw-log.txt", "status.json",
    "response.json", "secret.json", "local.json", "snapshot.txt", "alias.json", "alias.txt", "missing.png", "trace.jsonl", "receipt.txt", "renamed.json", "array.json"];
  const links = ["./cleanup-R1.sql", "./run.json", "evidence/R2/legal.json", ...names.map(n => "evidence/R1/" + n)];
  runBugCommand({ ...p, id: "BUG-01", title: "列表错误", evidence: links });
  const blocked = preview();
  expect(blocked.safety.ok).toBe(false);
  expect(blocked.zipBuffer.length).toBe(0);
  expect(blocked.evidenceFiles).toEqual([]);
  for (const link of links) expect(blocked.safety.blockedReasons.join()).toContain(link.split("/").at(-1));
  expect(JSON.stringify(blocked.safety)).not.toMatch(/PRIVATE_REVIEW|very_private_credential|DELETE FROM/);
  expect(() => exportBugsCommand(p)).toThrow(/外发安全门禁/);
  expect(existsSync(join(runDir, "exports"))).toBe(false);
});

it("keeps exact long identifiers when selecting fields from API evidence", () => {
  const path = "evidence/R1/order.json";
  save(path, '{"method":"GET","path":"/orders","status":200,"response":{"orderId":9223372036854775807}}');
  const proof = validatedEvidence(runDir, "R1", path, "api");
  if ("error" in proof) throw new Error(proof.error);
  expect(proof.bytes.toString()).toContain("9223372036854775807");
});

it("ships the readback rows and response, never DBHub SQL, local notes or the tool's ledger", () => {
  const result = (sql: string) => JSON.stringify({ content: [{ type: "text",
    text: JSON.stringify({ success: true, data: { source_id: "PRIVATE_DB", statements: [{ sql, rows: [{ task: 42 }], count: 1 }] } }) }] });
  const db = "evidence/R1/data.json";
  save(db, result("SELECT id FROM tasks"));
  const read = validatedEvidence(runDir, "R1", db, "db");
  if ("error" in read) throw new Error(read.error);
  expect(read.bytes.toString()).toContain("42");
  expect(read.bytes.toString()).not.toMatch(/SELECT|PRIVATE_DB/);
  save(db, result("DELETE FROM tasks"));
  expect(validatedEvidence(runDir, "R1", db, "db")).toHaveProperty("error");
  save("req.json", JSON.stringify({
    meta: { round: "R1", runId: p.runId, purpose: "PRIVATE_PURPOSE", auth: { role: "teacher" } },
    request: { method: "GET", url: "https://test.invalid/tasks?token=PRIVATE_QUERY" },
    response: { status: 200, body: { answer: 42 } }, ledger: { note: "PRIVATE_LEDGER" },
  }));
  const archive = validatedEvidence(runDir, "R1", "req.json", "api");
  if ("error" in archive) throw new Error(archive.error);
  expect(archive.bytes.toString()).toContain("42");
  expect(archive.bytes.toString()).not.toMatch(/PRIVATE|ledger/);
});
