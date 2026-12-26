import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { exportOverviewCommand, runBugCommand, runVerdictCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { reviewRoundCommand } from "../src/commands/review.js";
import { runAmendCommand, runStartCommand } from "../src/commands/run.js";
import { loadRunFile, saveRunFile } from "../src/core/run-store.js";
import { createUiServer } from "../src/ui-server/server.js";

let p: { cwd: string; runId: string; round: string };
let dir: string;
const file = (name: string) => join(dir, name);
const read = () => reviewRoundCommand(p);
const stamp = () => evidenceVerifyCommand({ ...p, requireActions: true });
const by = { by: "reviewer", note: "已核对业务结果和风险" };
const review = (revision: string) => reviewRoundCommand({ ...p, ...by, revision, gate: "report" });
const approvePlan = () => reviewRoundCommand({ ...p, ...by, revision: read().charter.revision, gate: "charter" });
const proof = "evidence/R1/view.txt";
const receipt = "delivery-R1.json";

beforeEach(() => {
  const cwd = mkdtempSync(join(tmpdir(), "kit-delivery-"));
  runInit({ cwd, blackbox: true });
  const cfg = join(cwd, "selftest/config.yaml");
  writeFileSync(cfg, readFileSync(cfg, "utf8").replace("detailed_timing: false", "detailed_timing: true"));
  const run = runStartCommand({ cwd, slug: "tasks" });
  p = { cwd, runId: run.runId, round: "R1" };
  dir = run.runDir;
  mkdirSync(file("evidence/R1"), { recursive: true });
  writeFileSync(file("charter.md"), [
    "# 产品验收自测清单：任务列表", "## 需求点", "| 编号 | 需求要点 |", "| --- | --- |",
    "| REQ-01 | 展示任务 |", "## 场景清单",
    "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| SC-01 | REQ-01 | FUNC | PRD §1 | G1 | 核心 | 学生已有任务 |",
  ].join("\n"));
});
afterEach(() => rmSync(p.cwd, { recursive: true, force: true }));

function render(failed = false) {
  writeFileSync(file(proof), "private proof 1");
  runRecordCaseCommand({ ...p, id: "SC-01", checks: ["展示任务=" + (failed ? "fail" : "pass")],
    requirements: ["展示任务=page"], reqs: "REQ-01", evidence: [proof] });
  if (failed) runBugCommand({ ...p, id: "BUG-01", title: "未展示任务", severity: "P1", cases: "SC-01" });
  runVerdictCommand({ ...p, recommendation: failed ? "block" : "pass", headline: "已核对展示" });
  cleanupGenCommand(p);
  const r = reportRenderCommand({ ...p, write: true, force: true });
  writeFileSync(r.detailsPath, r.detailsMarkdown.replace(/<按需补充[^>]+>/g, "合成样本"));
  return r;
}

it("separates read-only previews, strict receipts and human review of a blocked release", () => {
  expect(read().status).toBe("draft");
  approvePlan();
  const r = render(true);
  expect(read().status).toBe("draft");
  for (const opts of [{}, { requireActions: true, groupActions: true }, { requireActions: true, reportFile: "report-R1.md" }]) {
    expect(evidenceVerifyCommand({ ...p, ...opts }).ok).toBe(true);
    expect(existsSync(file(receipt))).toBe(false);
  }
  expect(() => review(read().revision)).toThrow();
  const result = stamp();
  expect(result.decision?.recommendation).toBe("block");
  expect(result.delivery).toMatchObject({ status: "verified", reportReview: "unreviewed" });
  const current = read();
  expect(current.revision).toBe(result.delivery.revision);
  expect(review(current.revision).reportReview).toBe("current");
  expect(stamp().delivery.reportReview).toBe("current");
  const exported = exportOverviewCommand({ ...p, format: "text" });
  expect(exported.textSummary).toContain("不建议提测");
  expect(exported.textSummary).not.toMatch(/仅供预览|reviewer|已核对业务结果和风险/);
  const stored = readFileSync(file(receipt), "utf8");
  expect(stored).not.toContain("private proof");
  expect(stored).toContain(by.by);
  expect(stored).toContain(by.note);
  expect(readFileSync(r.reportPath, "utf8")).toBe(r.reportMarkdown);
});

it("invalidates a changed proof even with the same path, byte count and decision, then requires fresh human review", () => {
  approvePlan();
  render();
  const signed = review(stamp().delivery.revision);
  writeFileSync(file("evidence/R1/ignored.txt"), "other material");
  expect(read().revision).toBe(signed.revision);
  writeFileSync(file(proof), "private proof 2");
  const expired = read();
  expect(expired).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(expired.factsRevision).not.toBe(signed.factsRevision);
  expect(() => review(signed.revision)).toThrow();
  const next = stamp().delivery;
  expect(next.status).toBe("verified");
  expect(next.reportReview).toBe("stale");
  expect(() => review(signed.revision)).toThrow();
  expect(review(next.revision).reportReview).toBe("current");
  expect(JSON.parse(readFileSync(file(receipt), "utf8")).reviews).toHaveLength(2);
  rmSync(file(proof));
  expect(read().status).toBe("stale");
  expect(stamp().ok).toBe(false);
  expect(read().status).not.toBe("verified");
});

it("excludes generated timing and unrelated rounds but catches narrative, nested attachment and timing-block edits", () => {
  approvePlan();
  const r = render();
  appendFileSync(r.detailsPath, "\n[补充](note.md)");
  writeFileSync(file("note.md"), "[截图](evidence/R1/extra.png)");
  writeFileSync(file("evidence/R1/extra.png"), "abc");
  const current = review(stamp().delivery.revision);
  const run = loadRunFile(dir);
  run.rounds.push({ ...run.rounds[0]!, round: "R2" });
  saveRunFile(dir, run);
  expect(read().revision).toBe(current.revision);
  reportRenderCommand({ ...p, timingOnly: true, write: true });
  expect(read()).toMatchObject({ status: "verified", revision: current.revision, reportReview: "current" });
  const body = readFileSync(r.reportPath, "utf8");
  writeFileSync(r.reportPath, body.replace("耗时构成", "耗时构成与未复核结论"));
  expect(read().status).toBe("stale");
  writeFileSync(r.reportPath, body);
  writeFileSync(file("evidence/R1/extra.png"), "xyz");
  expect(read().status).toBe("stale");
  writeFileSync(file("evidence/R1/extra.png"), "abc");
  appendFileSync(r.detailsPath, "\n修正文案");
  expect(read()).toMatchObject({ status: "stale", factsRevision: current.factsRevision, reportReview: "stale" });
  expect(read().reportRevision).not.toBe(current.reportRevision);
  expect(stamp().delivery.reportReview).toBe("stale");
});

it("requires renewed plan approval on scope changes and tracks case, bug and amendment changes independently", () => {
  approvePlan();
  render();
  const original = stamp().delivery;
  appendFileSync(file("charter.md"), "\n## 新增写入范围\n允许新增一条任务");
  expect(read().charter.status).toBe("stale");
  expect(stamp().ok).toBe(false);
  approvePlan();
  expect(read().factsRevision).not.toBe(original.factsRevision);
  const afterPlan = read();
  runRecordCaseCommand({ ...p, id: "SC-01", summary: "已核对新增样例" });
  expect(read().factsRevision).not.toBe(afterPlan.factsRevision);
  const afterCase = read();
  runBugCommand({ ...p, id: "BUG-02", title: "次要问题", severity: "P2" });
  expect(read().factsRevision).not.toBe(afterCase.factsRevision);
  const afterBug = read();
  runAmendCommand({ ...p, conclusion: "有条件提测", note: "补充说明" });
  expect(read().factsRevision).not.toBe(afterBug.factsRevision);
});

it("tracks local links relative to a Markdown alias and addenda shown in the workbench", () => {
  approvePlan();
  const r = render();
  mkdirSync(file("notes"));
  writeFileSync(file("body.md"), "[附件](result.txt)");
  symlinkSync("../body.md", file("notes/alias.md"));
  writeFileSync(file("notes/result.txt"), "abc");
  appendFileSync(r.reportPath, "\n[补证](notes/alias.md)");
  const original = review(stamp().delivery.revision);
  writeFileSync(file("notes/result.txt"), "xyz");
  expect(read().status).toBe("stale");
  writeFileSync(file("notes/result.txt"), "abc");
  expect(read().revision).toBe(original.revision);
  writeFileSync(file("report-R1-scope-addendum.md"), "补充结论");
  expect(read().status).toBe("stale");
});

it("does not upgrade legacy reports or silently accept damaged receipts", () => {
  writeFileSync(file("report-R1.md"), "# 旧报告\n明确结论");
  expect(read().status).toBe("legacy");
  expect(existsSync(file(receipt))).toBe(false);
  render();
  expect(stamp().delivery.status).toBe("limited");
  writeFileSync(file(receipt), "{");
  expect(read().status).toBe("stale");
  expect(() => review(read().revision)).toThrow();
  expect(readFileSync(file(receipt), "utf8")).toBe("{");
});

it("tracks legacy matrix filenames and distinguishes an empty case ledger from no ledger", () => {
  writeFileSync(file("report-R1.md"), [
    "# R1", "## 1. 覆盖矩阵", "| 用例 | 结果 | 检查要点 | 证据 |",
    "| --- | --- | --- | --- |", "| SC-01 | 通过 | 展示任务 | view.txt |",
  ].join("\n"));
  writeFileSync(file(proof), "original");
  const first = read();
  writeFileSync(file(proof), "modified");
  expect(read().factsRevision).not.toBe(first.factsRevision);
  rmSync(file(proof));
  const missing = read();
  writeFileSync(file("case-results-R1.json"), "");
  expect(read().factsRevision).not.toBe(missing.factsRevision);
});

it("fails closed on changed screenshot ownership and corrupt logs without losing the previous review", () => {
  approvePlan();
  render();
  const path = file("step-log-R1.jsonl");
  const step = { ts: new Date().toISOString(), phase: "exec", kind: "ui", action: "screenshot",
    round: "R1", ok: true, durationMs: 2, retry: false, pageCapture: { file: proof, role: "student" } };
  appendFileSync(path, JSON.stringify(step) + "\n");
  const current = review(stamp().delivery.revision);
  const log = readFileSync(path, "utf8");
  writeFileSync(path, log.replace(JSON.stringify(step), JSON.stringify({ ...step, round: "R2" })));
  expect(read().status).toBe("stale");
  writeFileSync(path, log + "{");
  expect(read()).toMatchObject({ status: "stale", reportReview: "stale" });
  expect(stamp().ok).toBe(false);
  writeFileSync(path, log);
  expect(read().revision).toBe(current.revision);
});

it("keeps a reviewed limited report qualified and rejects missing or sensitive reviewer input", () => {
  render();
  const { revision, reason } = stamp().delivery;
  expect(reason).toContain("清单确认");
  for (const note of ["", "password=private"]) {
    expect(() => reviewRoundCommand({ ...p, ...by, gate: "report", revision, note })).toThrow();
  }
  expect(review(revision)).toMatchObject({ status: "limited", reportReview: "current" });
  const text = exportOverviewCommand({ ...p, format: "text" }).textSummary;
  expect(text).toContain("已核证受限版");
  expect(text).not.toContain("仅供预览");
});

it("checks the same revision in workbench list, detail, export preview and review submission", async () => {
  approvePlan();
  const r = render();
  const { revision } = stamp().delivery;
  const server = createUiServer({ cwd: p.cwd });
  const base = (await server.start(0)).url + "/api/runs";
  const one = base + "/" + p.runId;
  const post = (version: string) => fetch(one + "/rounds/R1/review", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ gate: "report", revision: version, ...by }) });
  try {
    const list = await (await fetch(base)).json() as { runs: { delivery: { revision: string } }[] };
    expect(list.runs[0]?.delivery.revision).toBe(revision);
    for (const url of [one, one + "/rounds/R1/export/preview"]) {
      expect(await (await fetch(url)).json()).toMatchObject({ delivery: { revision, status: "verified" } });
    }
    const ok = await post(revision);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ delivery: { reportReview: "current" } });
    const old = read().revision;
    appendFileSync(r.reportPath, "\n修订");
    expect((await post(old)).status).toBe(409);
    expect(read().status).toBe("stale");
    appendFileSync(file("step-log-R1.jsonl"), "{");
    expect(await (await fetch(one)).json()).toMatchObject({ delivery: { status: "stale", invalidLog: true } });
  } finally { await server.close(); }
});
