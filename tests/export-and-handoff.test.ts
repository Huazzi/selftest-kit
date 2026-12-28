import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  exportBugsCommand,
  exportOverviewCommand,
  runBugCommand,
  runVerdictCommand,
} from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { reportRenderCommand, runRecordCaseCommand } from "../src/commands/report.js";
import { runStartCommand } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";
import { buildLocalFixPrompt } from "../src/core/export-bugs.js";
import { deliveryStamp, withExportDelivery } from "../src/core/export-delivery.js";
import { createZipBuffer } from "../src/core/zip-writer.js";
import { createUiServer } from "../src/ui-server/server.js";

const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-export-"));
  tmpDirs.push(dir);
  return dir;
}

/** Minimal ZIP reader for test verification (checks UTF-8 flag & decompresses entries). */
function readZipEntries(buf: Buffer): Array<{ name: string; utf8Flag: boolean; data: Buffer }> {
  const out: Array<{ name: string; utf8Flag: boolean; data: Buffer }> = [];
  let offset = 0;
  while (offset + 30 <= buf.length && buf.readUInt32LE(offset) === 0x04034b50) {
    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const compSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const name = buf.subarray(nameStart, nameStart + nameLen).toString("utf8");
    const dataStart = nameStart + nameLen + extraLen;
    const compData = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(compData) : compData;
    out.push({ name, utf8Flag: (flags & 0x0800) !== 0, data });
    offset = dataStart + compSize;
  }
  return out;
}

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function setupWorkspaceWithRun(dir: string) {
  runInit({ cwd: dir, blackbox: true });
  // Update config with frontend & api URLs
  const cfgPath = join(dir, "selftest", "config.yaml");
  const cfg = readFileSync(cfgPath, "utf8");
  writeFileSync(
    cfgPath,
    cfg
      .replace(/frontend_base_url:.*/, "frontend_base_url: https://test-demo.example.com")
      .replace(/api_base_url:.*/, "api_base_url: https://test-demo.example.com/api/v1"),
    "utf8",
  );

  const started = runStartCommand({
    cwd: dir,
    slug: "vocab-v2",
    targetRef: "frontend:feat-vocab;backend:feat-vocab-api",
    deployedVersion: "build-20261225",
  });

  const runDir = started.runDir;
  mkdirSync(join(runDir, "evidence", "R1"), { recursive: true });
  writeFileSync(
    join(runDir, "charter.md"),
    [
      "# 产品验收自测清单：学生端背单词 V2.0",
      "",
      "## 需求点",
      "| 编号 | 需求要点 |",
      "| --- | --- |",
      "| REQ-01 | 反馈页刷新后恢复原题与反馈 |",
      "| REQ-02 | 错词立即排入当前队尾 |",
      "| REQ-03 | 正常组词结算通过 |",
      "",
      "## 场景清单",
      "| 用例 | 对应需求点 | 维度标签 | 预期来源 | 执行组 | 安排 | 优先级 |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      "| SC-01 | REQ-01 | ERR | PRD §1.1 | G1 | 核心 | P0 |",
      "| SC-02 | REQ-02 | RULE | PRD §1.2 | G1 | 核心 | P0 |",
      "| SC-03 | REQ-03 | FUNC | PRD §1.3 | G2 | 核心 | P1 |",
      "| SC-04 | REQ-03 | VIEW | PRD §1.4 | G2 | 条件 | P2 |",
    ].join("\n"),
    "utf8",
  );

  writeFileSync(join(runDir, "evidence", "R1", "bug01-shot.png"), TINY_PNG);
  writeFileSync(
    join(runDir, "evidence", "R1", "bug01-api.json"),
    JSON.stringify(
      {
        meta: { role: "student_a", auth: { role: "student_a" }, case: "SC-01" },
        request: {
          method: "POST",
          url: "https://test-demo.example.com/api/v1/vocab/submit",
          headers: { Cookie: "[REDACTED]" },
          body: { taskId: 13 },
        },
        response: { status: 200, body: { code: 200, data: { nextWordId: 116 } } },
      },
      null,
      2,
    ),
    "utf8",
  );
  writeFileSync(
    join(runDir, "evidence", "R1", "bug02-db.json"),
    JSON.stringify({ rows: [{ wordId: 115, queuePos: 99 }] }),
    "utf8",
  );
  // Unrelated passing evidence to verify pruning
  writeFileSync(join(runDir, "evidence", "R1", "sc03-pass.png"), TINY_PNG);
  writeFileSync(join(runDir, "evidence", "R1", "explore-noise.json"), JSON.stringify({ ok: true }));

  runRecordCaseCommand({
    cwd: dir,
    runId: started.runId,
    round: "R1",
    id: "SC-01",
    status: "失败",
    failedReqs: "REQ-01",
    summary: "反馈页刷新跳题",
    evidence: ["提交接口=evidence/R1/bug01-api.json"],
  });
  runRecordCaseCommand({
    cwd: dir,
    runId: started.runId,
    round: "R1",
    id: "SC-02",
    status: "失败",
    failedReqs: "REQ-02",
    summary: "错词未入队尾",
    evidence: ["队列快照=evidence/R1/bug02-db.json"],
  });
  runRecordCaseCommand({
    cwd: dir,
    runId: started.runId,
    round: "R1",
    id: "SC-03",
    status: "通过",
    passedReqs: "REQ-03",
    summary: "主链路正常",
    evidence: ["通过截图=evidence/R1/sc03-pass.png"],
  });
  runRecordCaseCommand({
    cwd: dir,
    runId: started.runId,
    round: "R1",
    id: "SC-04",
    status: "未执行",
    summary: "待真机抽检",
    reason: "缺 Pad 真机",
    owner: "测试",
    next: "测试机房抽检",
    done: "横屏无遮挡",
  });

  return { runId: started.runId, runDir };
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("export and handoff (X01-X08)", () => {
  it("Q16 preserves the whole-round reason, business order and sixth retest while trimming chat and ZIPs", () => {
    const cwd = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(cwd);
    const p = { cwd, runId, round: "R1" };
    const charter = join(runDir, "charter.md");
    writeFileSync(charter, readFileSync(charter, "utf8").replace("| 优先级 |", "| 前提或暂缓原因 |")
      .replace(/\| P\d \|/g, "| 有未完成的背单词任务 |"));
    const issues = [
      ["BUG-01", "P2", undefined], ["BUG-02", "P2", "outcome"], ["BUG-03", "P2", "presentation"],
      ["BUG-04", "P2", "interaction"], ["BUG-05", "P1", undefined], ["BUG-06", "P3", undefined],
      ["BUG-07", "P3", undefined], ["BUG-08", "P2", "advice"],
    ] as const;
    for (const [id, severity, impactKind] of issues) {
      const file = "evidence/R1/" + id + ".json";
      writeFileSync(join(runDir, file), JSON.stringify({ id }));
      runBugCommand({ ...p, id, title: "问题" + id.slice(-2), severity, impactKind, evidence: [file],
        cases: id === "BUG-08" ? "" : "SC-01,SC-02" });
    }
    runBugCommand({ ...p, id: "BUG-09", title: "上次缺陷", severity: "P1", status: "fixed" });
    runRecordCaseCommand({ ...p, id: "SC-01", reqs: "REQ-01", evidence: ["bug01-api.json"],
      checks: ["反馈页刷新=fail", "核对队尾=blocked", "PRIVATE_TASK=pending"],
      reason: "PRIVATE_REASON", next: "PRIVATE_NEXT" });
    runRecordCaseCommand({ ...p, id: "SC-01", forCheck: "@A02", blockedBy: "BUG-06" });

    const order = ["BUG-05", "BUG-02", "BUG-04", "BUG-01", "BUG-03", "BUG-06", "BUG-07", "BUG-08"];
    const reason = "本轮发现 7 个待修复缺陷，其中 P1 1 个、P2 4 个、P3 2 个。";
    const report = reportRenderCommand(p).reportMarkdown;
    const html = readFileSync(exportOverviewCommand(p).outPath!, "utf8");
    const brief = exportOverviewCommand({ ...p, format: "text" }).textSummary!;
    const full = exportBugsCommand(p);
    const zipMd = readZipEntries(readFileSync(full.outPath))[0]!.data.toString("utf8");
    expect(full.includedBugs.map(d => d.id)).toEqual(order);
    for (const [name, text] of Object.entries({ html, brief, zipMd, report })) {
      expect(text).toContain("不建议提测");
      expect(text.split(reason)).toHaveLength(2);
      expect(text).toContain("修复后复测受阻分支 核对队尾");
      expect(text).not.toMatch(/PRIVATE_|BUG-09/);
      expect.soft([...new Set(text.match(/BUG-\d+/g))], name).toEqual(name === "brief" ? order.slice(0, 6) : order);
    }
    expect(brief.match(/BUG-06/g)).toHaveLength(1);
    expect(brief).not.toMatch(/共 \d+ 个|验证受阻|待续测/);
    for (const layout of ["flat", "split"] as const) {
      const subset = exportBugsCommand({ ...p, bugs: "BUG-06,BUG-05,BUG-03,BUG-05", layout });
      const selected = ["BUG-05", "BUG-03", "BUG-06"];
      expect(subset.includedBugs.map(d => d.id)).toEqual(selected);
      const entries = readZipEntries(readFileSync(subset.outPath));
      const bodies = entries.filter(e => e.name.endsWith(".md")).map(e => e.data.toString("utf8"));
      expect(bodies).toHaveLength(layout === "split" ? 3 : 1);
      for (const body of bodies) {
        expect(body).toContain(reason);
        expect(body).not.toMatch(/PRIVATE_|BUG-0[124789]/);
      }
      expect([...bodies.join("\n").matchAll(/^## \[(BUG-\d+)\]/gm)].map(m => m[1])).toEqual(selected);
      expect(entries.filter(e => !e.name.endsWith(".md")).map(e => JSON.parse(e.data.toString()).id)).toEqual(selected);
    }
  });

  it("requires both verification and current human review to remove the preview notice", () => {
    for (const status of ["draft", "legacy", "stale", "verified", "limited"] as const) {
      const delivery = { status, revision: "1234567890abcdef", label: status };
      expect(deliveryStamp({ ...delivery, reportReview: "unreviewed" })).toMatch(/仅供预览.*未审阅/);
      expect(deliveryStamp({ ...delivery, reportReview: "stale" })).toMatch(/仅供预览.*需重审/);
      const reviewed = deliveryStamp({ ...delivery, reportReview: "current" });
      expect(reviewed).toContain("报告已审阅");
      expect(reviewed.includes("仅供预览")).toBe(["draft", "legacy", "stale"].includes(status));
    }
  });

  it("keeps the same labeled preview across formats and refuses an outdated revision before writing", () => {
    const cwd = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(cwd);
    const params = { cwd, runId, round: "R1" };
    runBugCommand({
      ...params,
      id: "BUG-01",
      severity: "P1",
      title: "反馈页刷新跳题",
      evidence: ["截图=evidence/R1/bug01-shot.png"],
    });
    const preview = exportOverviewCommand({ ...params, format: "text", dryRun: true });
    const { revision, label } = preview.delivery;
    const pinned = { ...params, expectedRevision: revision };
    expect(() => exportBugsCommand({ ...pinned, bugs: "", dryRun: true })).toThrow(/选中 0 个/);
    const html = exportOverviewCommand(pinned);
    expect(html.delivery).toEqual(preview.delivery);
    const outputs = [preview.textSummary!, readFileSync(html.outPath!, "utf8")];
    for (const layout of ["flat", "split"] as const) {
      const zip = exportBugsCommand({ ...pinned, layout });
      expect(zip.delivery).toEqual(preview.delivery);
      const entries = readZipEntries(readFileSync(zip.outPath));
      const md = entries.find((e) => e.name.endsWith(".md"))!.data.toString("utf8");
      expect(md).not.toContain("均经过测试环境黑盒实测确认");
      outputs.push(md);
    }
    for (const output of outputs) {
      expect(output).toContain("仅供预览");
      expect(output).toContain(label);
      expect(output).toContain(revision.slice(0, 12));
      expect(output).not.toContain(revision);
    }
    expect(preview.textSummary).toContain("结论：不建议提测");

    const request = { runDir, round: params.round, config: loadConfig(cwd).config };
    expect(() => withExportDelivery(request, () => {
      writeFileSync(join(runDir, "evidence/R1/bug01-shot.png"), Buffer.alloc(TINY_PNG.length));
    })).toThrow(/版本.*刷新/);
    const out = join(cwd, "outdated");
    expect(() => exportBugsCommand({ ...pinned, out })).toThrow(/版本.*刷新/);
    expect(() => exportOverviewCommand({ ...pinned, out })).toThrow(/版本.*刷新/);
    expect(existsSync(out)).toBe(false);
    expect(exportOverviewCommand({ ...params, images: "none", dryRun: true }).delivery.revision).not.toBe(revision);
    expect(() => exportOverviewCommand({ ...params, dryRun: true })).toThrow(/外发安全门禁/);
  });

  it("X01 + X03 + X04: structured defects -> overview HTML & pruned flat/split bug zip with UTF-8 filenames", () => {
    const dir = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(dir);

    runBugCommand({
      cwd: dir,
      runId,
      round: "R1",
      id: "BUG-01",
      severity: "P1",
      side: "frontend",
      title: "反馈页刷新直接跳题",
      cases: "SC-01",
      reqs: "REQ-01",
      prdRef: "PRD §1.1",
      prdExcerpt: "反馈页刷新应恢复原题与反馈",
      routes: ["/front/student/vocab"],
      steps: ["作答一题进入反馈页", "直接刷新页面"],
      expected: "停留在原题反馈页",
      actual: "直接跳到下一词",
      acceptance: ["刷新后保留原题反馈"],
      evidence: ["刷新截图=evidence/R1/bug01-shot.png"],
    });
    runBugCommand({
      cwd: dir,
      runId,
      round: "R1",
      id: "BUG-02",
      severity: "P1",
      side: "backend",
      title: "错词未立即排入队尾",
      cases: "SC-02",
      reqs: "REQ-02",
      expected: "错词立刻进入当前队尾",
      actual: "延迟到整轮末尾重排",
      evidence: ["数据库快照=evidence/R1/bug02-db.json"],
    });
    runVerdictCommand({
      cwd: dir,
      runId,
      round: "R1",
      recommendation: "block",
      headline: "存在 2 个 P1 主链路缺陷，建议修复后再提测",
      reasons: ["刷新跳题与错词队列错误均影响核心体验"],
    });

    const rendered = reportRenderCommand({ cwd: dir, runId, round: "R1", write: true, force: true });
    expect(rendered.reportMarkdown).toContain("### [BUG-01] 反馈页刷新直接跳题");

    // X01: Overview HTML
    const ov = exportOverviewCommand({ cwd: dir, runId, round: "R1", format: "html", images: "defects" });
    expect(ov.format).toBe("html");
    expect(existsSync(ov.outPath!)).toBe(true);
    const html = readFileSync(ov.outPath!, "utf8");
    expect(html).toContain("学生端背单词 V2.0");
    expect(html).toContain("不建议提测");
    expect(html).toContain("data:image/png;base64,");
    expect(html.split("data:image/png;base64,")).toHaveLength(2);
    expect(ov.pendingCount).toBe(0);
    expect(html).not.toMatch(/待补验证与未覆盖|项核心验证受阻/);
    expect(html).not.toContain("汇报人");
    expect(html).not.toContain(runId);

    // Group text summary
    const ovText = exportOverviewCommand({ cwd: dir, runId, round: "R1", format: "text" });
    expect(ovText.format).toBe("text");
    expect(ovText.textSummary).toContain("【测试总览】");
    expect(ovText.textSummary).toContain("BUG-01");

    // X03 + X04: Single-bug split export -> still flat bugs.md + pruned evidence/
    const singleZip = exportBugsCommand({ cwd: dir, runId, round: "R1", bugs: "BUG-01" });
    expect(singleZip.includedBugs).toHaveLength(1);
    expect(singleZip.includedBugs[0]!.id).toBe("BUG-01");
    expect(singleZip.filteredOutCount).toBeGreaterThanOrEqual(3); // excludes sc03-pass, explore-noise, bug02-db
    const entries = readZipEntries(readFileSync(singleZip.outPath));
    const names = entries.map((e) => e.name);
    expect(names).toContain("bugs.md");
    expect(names).toContain("evidence/bug01-shot.png");
    expect(names).toContain("evidence/bug01-api.json"); // auto-pulled from failed case SC-01!
    expect(names).not.toContain("evidence/sc03-pass.png");
    expect(names).not.toContain("evidence/bug02-db.json");
    expect(entries.every((e) => e.utf8Flag)).toBe(true);

    const bugsMd = entries.find((e) => e.name === "bugs.md")!.data.toString("utf8");
    expect(bugsMd).toContain("BUG-01");
    expect(bugsMd).not.toContain("BUG-02");
    expect(bugsMd).not.toContain(runId);
    expect(bugsMd).toContain("https://test-demo.example.com");
    expect(bugsMd).toContain("POST /vocab/submit");
    expect(bugsMd).toContain("student_a");
    expect(bugsMd).toContain("evidence/bug01-shot.png");
    expect(bugsMd).toContain("evidence/bug01-api.json");

    // Verify UTF-8 Chinese entry names directly in zip-writer
    const cnZip = createZipBuffer([{ name: "证据/中文截图.txt", data: "测试内容" }]);
    const cnEntries = readZipEntries(cnZip);
    expect(cnEntries[0]!.name).toBe("证据/中文截图.txt");
    expect(cnEntries[0]!.utf8Flag).toBe(true);
    expect(cnEntries[0]!.data.toString("utf8")).toBe("测试内容");
    expect(runDir).toBeTruthy();
  });

  it("X02: Legacy Fallback Adapter extracts defects and scattered links from report-R1.md without defects-R1.json", () => {
    const dir = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(dir);

    // Write a legacy hand-authored report-R1.md with links inside 预期与实际 & tool noise in verdict
    writeFileSync(
      join(runDir, "report-R1.md"),
      [
        "# 自测报告：学生端背单词 V2.0 · R1",
        "",
        "## 1. 结论摘要",
        "<!-- selftest:narrative:verdict:start -->",
        "- **提测建议**：**不建议直接提测**。",
        "- **直接理由**：存在高优先级刷新跳题缺陷。",
        "<!-- selftest:narrative:verdict:end -->",
        "- **度量与清理**：详细计时已开启，Token未知。额外工具观察见[优化观察](optimization-observations-R1.md)。",
        "",
        "## 2. 待处理问题（产品视角）",
        "<!-- selftest:narrative:defects:start -->",
        "### [BUG-01] 反馈页刷新直接跳题",
        "- **严重度 / 状态**：高 / P1；待修复。",
        "- **对应需求与维度**：REQ-01；SC-01。",
        "- **预期与实际**：期望停留在原题；实际直接跳题，见[接口证据](evidence/R1/bug01-api.json)。",
        "- **核心证据**：[截图](evidence/R1/bug01-shot.png)",
        "- **排查线索**：未读取业务实现源码。",
        "",
        "### 环境与执行可信度",
        "- ENV-01：网关偶发 502，复验通过。",
        "<!-- selftest:narrative:defects:end -->",
      ].join("\n"),
      "utf8",
    );

    const ov = exportOverviewCommand({ cwd: dir, runId, round: "R1", format: "html", images: "none" });
    const html = readFileSync(ov.outPath!, "utf8");
    expect(html).toContain("BUG-01");
    expect(html).toContain("仅供预览");
    expect(html).toContain("不建议提测");
    expect(html).not.toContain("optimization-observations-R1.md");
    expect(html).not.toContain("详细计时已开启");
    expect(html).not.toContain("selftest:narrative:");
    expect(html).not.toContain("### 环境与执行可信度");
    expect(html).not.toContain("ENV-01：网关偶发 502");

    const zipRes = exportBugsCommand({ cwd: dir, runId, round: "R1" });
    expect(zipRes.defectSource).toBe("report-md-legacy");
    const names = readZipEntries(readFileSync(zipRes.outPath)).map((e) => e.name);
    expect(names).toContain("evidence/bug01-api.json");
    expect(names).toContain("evidence/bug01-shot.png");
    expect(zipRes.delivery.status).toBe("legacy");
    writeFileSync(join(runDir, "evidence/R1/bug01-shot.png"), Buffer.alloc(TINY_PNG.length));
    expect(() => exportBugsCommand({
      cwd: dir, runId, round: "R1", expectedRevision: zipRes.delivery.revision,
    })).toThrow(/版本.*刷新/);
  });

  it("prevents review receipts from being exported directly or via an image symlink", () => {
    const cwd = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(cwd);
    const params = { cwd, runId, round: "R1" };
    const receipt = join(runDir, "delivery-R1.json");
    const privateNote = JSON.stringify({ by: "private reviewer", note: "internal note" });
    writeFileSync(receipt, privateNote);
    writeFileSync(join(runDir, "charter-review-R1.json"), privateNote);
    symlinkSync(receipt, join(runDir, "evidence/R1/preview.png"));
    runBugCommand({
      ...params,
      id: "BUG-01",
      severity: "P1",
      title: "误选审阅记录",
      evidence: ["清单=./charter-review-R1.json", "截图=evidence/R1/preview.png"],
    });
    expect(() => exportOverviewCommand(params)).toThrow(/受限文件.*preview\.png/);
    expect(() => exportBugsCommand(params)).toThrow(/受限文件.*charter-review-R1\.json/);
    expect(existsSync(join(runDir, "exports"))).toBe(false);
  });

  it("X05 + X07: Fail-Closed safety gate blocks secret leaks & resolves filename collisions cleanly", () => {
    const dir = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(dir);

    // Create two subdirectories with identical filename "resp.json"
    mkdirSync(join(runDir, "evidence", "R1", "w1"), { recursive: true });
    mkdirSync(join(runDir, "evidence", "R1", "w2"), { recursive: true });
    writeFileSync(join(runDir, "evidence", "R1", "w1", "resp.json"), JSON.stringify({ id: 1 }));
    writeFileSync(join(runDir, "evidence", "R1", "w2", "resp.json"), JSON.stringify({ id: 2 }));

    runBugCommand({
      cwd: dir,
      runId,
      round: "R1",
      id: "BUG-01",
      severity: "P1",
      title: "碰撞测试 1",
      actual: "路径 /Users/alice/secret-workspace/src/App.vue 触发异常",
      evidence: ["W1响应=evidence/R1/w1/resp.json"],
    });
    runBugCommand({
      cwd: dir,
      runId,
      round: "R1",
      id: "BUG-02",
      severity: "P2",
      title: "碰撞测试 2",
      evidence: ["W2响应=evidence/R1/w2/resp.json"],
    });

    const zipRes = exportBugsCommand({ cwd: dir, runId, round: "R1" });
    const entries = readZipEntries(readFileSync(zipRes.outPath));
    const names = entries.map((e) => e.name);
    expect(names).toContain("evidence/BUG-01-resp.json");
    expect(names).toContain("evidence/BUG-02-resp.json");
    const md = entries.find((e) => e.name === "bugs.md")!.data.toString("utf8");
    expect(md).not.toContain("/Users/alice/");
    expect(zipRes.safety.cleanedLocalPaths).toBeGreaterThan(0);

    // Inject Bearer token into evidence JSON -> must hard-block export
    writeFileSync(
      join(runDir, "evidence", "R1", "w1", "resp.json"),
      JSON.stringify({ auth: "Bearer eyJhbGciOiJIUzI1NiJ9.abcdefghijklmno.pqrstuvwxyz123456" }),
    );
    expect(() => exportBugsCommand({ cwd: dir, runId, round: "R1" })).toThrow(/外发安全门禁拦截/);
  });

  it("X06 + X08: zero-defect round + local fix prompt + UI server export endpoints", async () => {
    const dir = makeTmpDir();
    const { runId, runDir } = setupWorkspaceWithRun(dir);

    // Two failed cases, no defect cards yet.
    const ovZero = exportOverviewCommand({ cwd: dir, runId, round: "R1", format: "html", images: "none" });
    const html = readFileSync(ovZero.outPath!, "utf8");
    expect(html).toContain("本轮存在实测失败，待核对缺陷总数。");
    expect(html).not.toContain("项场景实测失败");
    expect(html).not.toContain("本轮未发现");
    expect(() => exportBugsCommand({ cwd: dir, runId, round: "R1" })).toThrow(/0 个独立产品缺陷/);

    // Add 1 defect and test local prompt + HTTP endpoints
    const added = runBugCommand({
      cwd: dir,
      runId,
      round: "R1",
      id: "BUG-01",
      severity: "P1",
      title: "示例缺陷",
      evidence: ["截图=evidence/R1/bug01-shot.png"],
    });
    expect(added.mode).toBe("upsert");
    if (added.mode === "upsert") {
      const prompt = buildLocalFixPrompt({
        reportPath: join(runDir, "report-R1.md"),
        evidenceDir: join(runDir, "evidence", "R1"),
        defect: added.defect,
      });
      expect(prompt).toContain("BUG-01");
      expect(prompt).toContain("report-R1.md");
      expect(existsSync(join(runDir, "exports", "BUG-01"))).toBe(false);
    }

    const uiServer = createUiServer({ cwd: dir });
    const started = await uiServer.start(0);
    try {
      const prevRes = await fetch(
        `${started.url}/api/runs/${encodeURIComponent(runId)}/rounds/R1/export/preview`,
      );
      expect(prevRes.status).toBe(200);
      const prevJson = (await prevRes.json()) as {
        delivery: { revision: string };
        overview: { defectCount: number };
        bugs: { allDefects: Array<{ id: string }> };
      };
      const { revision } = prevJson.delivery;
      const delivery = exportOverviewCommand({ cwd: dir, runId, round: "R1", dryRun: true }).delivery;
      expect(prevJson.delivery).toEqual({
        revision: delivery.revision, status: delivery.status, label: delivery.label, reportReview: delivery.reportReview,
      });
      expect(prevJson.overview.defectCount).toBe(1);
      expect(prevJson.bugs.allDefects[0]!.id).toBe("BUG-01");

      const zipHttp = await fetch(
        `${started.url}/api/runs/${encodeURIComponent(runId)}/rounds/R1/export/bugs`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bugIds: ["BUG-01"], revision }),
        },
      );
      expect(zipHttp.status).toBe(200);
      expect(zipHttp.headers.get("content-type")).toContain("application/zip");
      const zipBuf = Buffer.from(await zipHttp.arrayBuffer());
      expect(readZipEntries(zipBuf).map((e) => e.name)).toContain("bugs.md");

      const textHttp = await fetch(
        `${started.url}/api/runs/${encodeURIComponent(runId)}/rounds/R1/export/overview`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ format: "text" }),
        },
      );
      expect(textHttp.status).toBe(200);
      expect(await textHttp.json()).toMatchObject({
        delivery: { revision },
        textSummary: expect.stringContaining(revision.slice(0, 12)),
      });

      const promptHttp = await fetch(
        `${started.url}/api/runs/${encodeURIComponent(runId)}/rounds/R1/local-fix-prompt`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ bugId: "BUG-01" }),
        },
      );
      expect(promptHttp.status).toBe(200);
      const pJson = (await promptHttp.json()) as { prompt: string };
      expect(pJson.prompt).toContain("BUG-01");

      writeFileSync(join(runDir, "evidence/R1/bug01-shot.png"), Buffer.alloc(TINY_PNG.length));
      for (const route of ["overview", "bugs"]) {
        const stale = await fetch(
          `${started.url}/api/runs/${encodeURIComponent(runId)}/rounds/R1/export/${route}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ revision }),
          },
        );
        expect(stale.status).toBe(409);
        expect(await stale.text()).toMatch(/版本.*刷新/);
      }
    } finally {
      await uiServer.close();
    }
  });
});
