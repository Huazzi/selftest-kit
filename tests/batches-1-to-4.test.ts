import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { evidenceVerifyCommand } from "../src/commands/evidence.js";
import { runInit } from "../src/commands/init.js";
import { runPreflight } from "../src/commands/preflight.js";
import {
  reportRenderCommand,
  runRecordCaseCommand,
} from "../src/commands/report.js";
import {
  runNextRoundCommand,
  runResumeCommand,
  runStartCommand,
} from "../src/commands/run.js";
import { evaluateAssertions, redactSensitiveData } from "../src/core/api-client.js";
import { reviewCore } from "../src/core/core-coverage.js";
import {
  evaluateWaitApiRequests,
  parseActArgs,
  parseWaitReadyArgs,
} from "../src/core/role-browser.js";
import { sanitizeScan } from "../src/core/sanitizer.js";
import {
  appendStepLog,
  computeRoundPace,
  detectImplicitRetry,
  readStepLog,
} from "../src/core/step-log.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = join(__dirname, "fixtures", "study-permission-r1");

const tempDirs: string[] = [];

function createTempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-b14-"));
  tempDirs.push(dir);
  runInit({ cwd: dir, blackbox: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Batches 1-4: reliability fixes, assertion-driven coverage, act/API primitives, and version tracking", () => {
  // --- Batch 1 ---
  it("Batch 1: fixes wait-ready (missing status = in-flight, HTTP 4xx/5xx fails, sinceCount/seenIds ignores history)", () => {
    const historyAndNew = [
      { id: "r1", url: "https://example.test/api/review", resourceType: "xhr", status: 200 },
      { id: "r2", url: "https://example.test/api/review", resourceType: "xhr" }, // missing status -> in-flight
    ];

    // Without scope, latest matching request is r1 (200) because r2 has no status -> WAIT: if seenIds excludes r1, r2 is in-flight so missing!
    const afterBaseline = evaluateWaitApiRequests(historyAndNew, ["/api/review"], {
      seenIds: new Set(["r1"]),
      sinceCount: 1,
    });
    expect(afterBaseline.missing).toEqual(["/api/review"]);
    expect(afterBaseline.matched).toEqual([]);

    // Request with no status at all alone must NOT match
    const noStatusOnly = evaluateWaitApiRequests(
      [{ id: "r2", url: "https://example.test/api/review", resourceType: "fetch" }],
      ["/api/review"],
    );
    expect(noStatusOnly.missing).toEqual(["/api/review"]);

    // HTTP 504 on new request must be reported in httpErrors (not silently treated as ready)
    const err504 = evaluateWaitApiRequests(
      [
        { id: "r1", url: "https://example.test/api/review", resourceType: "xhr", status: 200 },
        { id: "r2", url: "https://example.test/api/review", resourceType: "xhr", status: 504 },
      ],
      ["/api/review"],
      { seenIds: new Set(["r1"]), sinceCount: 1 },
    );
    expect(err504.missing).toEqual([]);
    expect(err504.httpErrors).toHaveLength(1);
    expect(err504.httpErrors[0]?.status).toBe(504);

    // Explicit --allow-http-error permits 504 when testing error states intentionally
    const allowed = evaluateWaitApiRequests(
      [{ id: "r2", url: "https://example.test/api/review", resourceType: "xhr", status: 504 }],
      ["/api/review"],
      { allowHttpError: true },
    );
    expect(allowed.httpErrors).toEqual([]);
    expect(allowed.matched).toHaveLength(1);

    const parsed = parseWaitReadyArgs([
      "wait-ready",
      "--wait-api",
      "/api/review",
      "--since-count",
      "5",
      "--allow-http-error",
    ]);
    expect(parsed.sinceCount).toBe(5);
    expect(parsed.allowHttpError).toBe(true);
  });

  it("Batch 1 (real-run fixture regression): backfills dimensions, retains failures without duplicate actions and preserves narratives, blocks placeholders/missing defects, and scans jsonl/mobile/binary counts", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "study-permission",
      title: "学情权限回归",
      targetRef: "feature/study-permission@69d58e2",
      deployedVersion: "未知",
    });

    // Load sanitized real-run fixtures (charter.md & case-results-R1.json with missing dimensions + failed cases carrying followUp)
    copyFileSync(join(FIXTURE_DIR, "charter.md"), join(started.runDir, "charter.md"));
    copyFileSync(
      join(FIXTURE_DIR, "case-results-R1.json"),
      join(started.runDir, "case-results-R1.json"),
    );

    const evDir = join(started.runDir, "evidence", "R1");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "sc02-rejected.json"), '{"success":false,"data":null}\n', "utf8");
    writeFileSync(join(evDir, "sc02-portrait.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(evDir, "sc15-menu.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // 1. Report render should auto-backfill dimensions from charter.md and keep failed cases in the decision
    const rendered = reportRenderCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      write: true,
    });
    expect(rendered.detailsMarkdown).toContain("| FUNC, RULE, VIEW |");
    expect(rendered.detailsMarkdown).toContain("| FUNC, RULE, CONS |");
    expect(rendered.reportMarkdown).toContain("SC-02");
    expect(rendered.reportMarkdown).toContain("SC-15");
    expect(rendered.reportMarkdown).toContain("不建议提测");
    expect(rendered.reportMarkdown).not.toMatch(/核心验证受阻|SC-06|SC-10/);
    const risks = rendered.detailsMarkdown.split("### 1.2 核心验证跟进")[1]!.split("## 4. 数据明细")[0]!;
    expect(risks).toContain("SC-06");
    expect(risks).toContain("SC-10");
    expect(risks).not.toMatch(/SC-02|SC-15/);
    expect(rendered.detailsMarkdown).toContain("目标版本 `feature/study-permission@69d58e2`");
    expect(rendered.detailsMarkdown).toContain("测试服部署版本 `未知`");

    // 2. Raw rendered skeleton with unfilled placeholders & missing defect cards MUST fail evidence verify
    const rawVerify = evidenceVerifyCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      requireActions: true,
    });
    expect(rawVerify.ok).toBe(false);
    expect(rawVerify.gates.report.ok).toBe(false);
    expect(rawVerify.gates.report.placeholders).toBeGreaterThan(0);
    expect(rawVerify.gates.report.missingDefectCards).toBe(true);
    expect(rawVerify.gates.assertions.issues.join()).toMatch(/矩阵缺少核心用例.*SC-06.*SC-10/);
    // Binary PNG screenshots must be explicitly counted as skippedBinaryFiles (2 PNGs)
    expect(rawVerify.gates.sanitize.skippedBinaryFiles).toBe(2);

    // 3. Fill narratives + defect cards, then verify --force preserves them while refreshing data sections
    const completedReport = rendered.reportMarkdown
      .replace(
        "<存在失败场景，请在此按产品短卡片格式逐项列出独立缺陷 [BUG-01] 及核心证据链接>",
        "### [BUG-01] 班主任跨科学科菜单缺失\n- 证据：[班主任学科菜单截图](evidence/R1/sc15-menu.png)\n\n### [BUG-02] 特定在班学生画像被拒\n- 证据：[受影响学生拒绝响应](evidence/R1/sc02-rejected.json)",
      ) + "\n<!-- selftest:narrative:verdict:start -->\n发现 2 个 P1 权限缺陷（班主任全科菜单缺失、特定在班学生画像被拒），不建议提测。\n<!-- selftest:narrative:verdict:end -->\n";
    const completedDetails = [
      rendered.detailsMarkdown,
      "<!-- selftest:narrative:api-db:start -->", "- 已核对权限接口返回。", "<!-- selftest:narrative:api-db:end -->",
      "<!-- selftest:narrative:ui-view:start -->", "- 页面无控制台报错。", "<!-- selftest:narrative:ui-view:end -->",
    ].join("\n");
    writeFileSync(rendered.reportPath, completedReport, "utf8");
    writeFileSync(rendered.detailsPath, completedDetails, "utf8");

    const rerendered = reportRenderCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      write: true,
      force: true,
    });
    expect(rerendered.reportMarkdown).toContain("### [BUG-01] 班主任跨科学科菜单缺失");
    expect(rerendered.reportMarkdown).toContain("发现 2 个 P1 权限缺陷");
    expect(rerendered.detailsMarkdown).toContain("- 已核对权限接口返回。");

    // 4. Sanitizer catches secrets in .jsonl and mobile numbers in sensitive fields (without false positives on normal IDs)
    writeFileSync(
      join(started.runDir, "step-log-R1.jsonl"),
      JSON.stringify({ note: "Authorization: Bearer secretToken1234567890" }) + "\n",
      "utf8",
    );
    writeFileSync(
      join(evDir, "leak-mobile.json"),
      JSON.stringify({ teacherId: "13800138000", username: "13912345678" }) + "\n",
      "utf8",
    );
    const scan = sanitizeScan(started.runDir);
    expect(scan.clean).toBe(false);
    expect(scan.skippedBinaryFiles).toBe(2);
    expect(scan.findings.some((f) => f.file.endsWith("step-log-R1.jsonl"))).toBe(true);
    expect(
      scan.findings.some((f) => f.rule === "cn-mobile-in-sensitive-field"),
    ).toBe(true);
    // Clean up leaks and verify sanitizer passes while still counting 2 binary PNGs
    rmSync(join(started.runDir, "step-log-R1.jsonl"));
    rmSync(join(evDir, "leak-mobile.json"));
    const cleanScan = sanitizeScan(started.runDir);
    expect(cleanScan.clean).toBe(true);
    expect(cleanScan.skippedBinaryFiles).toBe(2);
  });

  it("Batch 1: preflight warns when UI capability is requested without browser.loading_mask_selectors", async () => {
    const cwd = createTempProject();
    const res = await runPreflight({
      cwd,
      capabilities: ["ui"],
      skipHttp: true,
    });
    const maskCheck = res.checks.find((c) => c.name === "browser.loading_mask_selectors");
    expect(maskCheck).toBeDefined();
    expect(maskCheck?.ok).toBe(true);
    expect(maskCheck?.warning).toBe(true);
  });

  // --- Batch 2 ---
  it("Batch 2: derives scenario status, cross-case REQ coverage, assertion progress, and resume worklist from --plan / --check", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "assertion-model",
      title: "断言驱动模型测试",
    });
    copyFileSync(join(FIXTURE_DIR, "charter.md"), join(started.runDir, "charter.md"));
    const evDir = join(started.runDir, "evidence", "R1");
    mkdirSync(evDir, { recursive: true });
    writeFileSync(join(evDir, "sc06.json"), '{"ok":true}', "utf8");
    writeFileSync(join(evDir, "sc10-a.json"), '{"ok":true}', "utf8");
    writeFileSync(join(evDir, "sc10-dup.png"), "png-bytes", "utf8");

    // 1. SC-06 declares & passes all 3 assertions bound to REQ-28
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-06",
      plan: "无权任务计入任务量;无权任务计入完成率;无权任务计入得分率",
      reqs: "REQ-28",
    });
    const sc06Done = runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-06",
      checks: [
        "无权任务计入任务量=pass",
        "无权任务计入完成率=pass",
        "无权任务计入得分率=pass",
      ],
      evidence: ["统计核对=evidence/R1/sc06.json"],
    });
    expect(sc06Done.item.status).toBe("通过");

    // 2. SC-10 declares 3 assertions also bound to REQ-28, passes 1 -> SC-10 auto-becomes 部分覆盖
    //    AND cross-case REQ-28 must stay PARTIAL (not fully passed!) because SC-10 still has pending checks on REQ-28
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-10",
      plan: "来源范围;多来源去重;再次发布独立计数",
      reqs: "REQ-28",
    });
    const sc10Part = runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-10",
      checks: ["来源范围=pass"],
      evidence: ["来源核对=evidence/R1/sc10-a.json"],
    });
    expect(sc10Part.item.status).toBe("部分覆盖");
    expect(sc10Part.reqCoverage?.verified?.passedIds).toEqual([]);
    expect(sc10Part.reqCoverage?.verified?.partialIds).toEqual(["REQ-28"]);

    // 3. SC-10 marks "多来源去重=fail" -> SC-10 auto-becomes 失败, REQ-28 moves to failedIds,
    //    AND "再次发布独立计数" stays pending so run resume MUST keep SC-10 in remainingCases!
    const sc10Fail = runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-10",
      checks: ["多来源去重=fail"],
      evidence: ["去重缺陷=evidence/R1/sc10-dup.png"],
    });
    expect(sc10Fail.item.status).toBe("失败");
    expect(sc10Fail.reqCoverage?.verified?.failedIds).toEqual(["REQ-28"]);
    expect(sc10Fail.assertionCoverage?.total).toBe(6);
    expect(sc10Fail.assertionCoverage?.passed).toBe(4);
    expect(sc10Fail.assertionCoverage?.failed).toBe(1);
    expect(sc10Fail.assertionCoverage?.pending).toBe(1);

    const resumed = runResumeCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      targetMin: 30,
    });
    expect(resumed.reusableCases).toEqual([{ id: "SC-06", status: "通过" }]);
    const sc10Resume = resumed.remainingCases.find((c) => c.id === "SC-10");
    expect(sc10Resume).toBeDefined();
    expect(sc10Resume?.status).toBe("失败(待补独立分支)");
    expect(sc10Resume?.pendingAssertions).toEqual(["再次发布独立计数"]);

    // 4. Assertion missing local evidence fails evidence verify assertions gate
    runRecordCaseCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      id: "SC-02",
      checks: ["在班学生画像=pass"],
    });
    const rev = reviewCore(started.runDir, "R1");
    expect(rev.assertionCoverage?.missingEvidence).toContain("SC-02:在班学生画像");
  });

  // --- Batch 3 ---
  it("Batch 3: parses browser act primitive, evaluates new API assertions/#expect-denied/explore purpose, redacts mobile, and detects implicit retries", async () => {
    const actOpts = parseActArgs([
      "act",
      "click",
      "@e1421",
      "--wait-api",
      "/study/task/students/review",
      "--expect-http",
      "200",
      "--text",
      "已批阅",
      "--screenshot",
      "evidence/R1/recovered.png",
    ]);
    expect(actOpts.verb).toBe("click");
    expect(actOpts.target).toBe("@e1421");
    expect(actOpts.waitApis).toEqual(["/study/task/students/review"]);
    expect(actOpts.expectHttp).toBe(200);
    expect(actOpts.textMarker).toBe("已批阅");
    expect(actOpts.screenshotPath).toBe("evidence/R1/recovered.png");
    expect(actOpts.includeSnapshot).toBe(true);

    // Extended API assertions: #exists, #absent, #empty, #len
    const assertions = evaluateAssertions({
      httpStatus: 200,
      jsonBody: {
        success: false,
        data: null,
        items: [1, 2, 3],
        emptyList: [],
        meta: { count: 2 },
      },
      expectJson: [
        "success=false",
        "data#empty",
        "data#absent",
        "data.questions#absent",
        "meta.count#exists",
        "items#len>=2",
        "items#len=3",
        "emptyList#empty",
      ],
    });
    expect(assertions.every((a) => a.passed)).toBe(true);

    // Mobile redaction in sensitive fields preserves non-sensitive IDs
    const redacted = redactSensitiveData({
      username: "13912345678",
      phone: "13800138000",
      taskId: "13800138000",
    }) as Record<string, unknown>;
    expect(redacted.username).toBe("139****5678");
    expect(redacted.phone).toBe("138****8000");
    expect(redacted.taskId).toBe("13800138000");

    // --expect-denied + automatic explore purpose when --case omitted + implicit retry detection
    const cwd = createTempProject();
    const started = runStartCommand({ cwd, slug: "api-batch3", title: "API 强化" });
    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      const body =
        callCount === 1
          ? JSON.stringify({ success: true, data: { leaked: "secret" } }) // fails --expect-denied
          : JSON.stringify({ success: false, data: null, username: "13811112222" });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    // Call 1 (no --case -> marked explore, fails --expect-denied)
    const r1 = await apiRequestCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      label: "denied-check-1",
      pathOrUrl: "http://example.test/api/detail",
      expectDenied: true,
      fetchImpl: mockFetch,
    });
    expect(r1.ok).toBe(false);
    expect(r1.purpose).toBe("explore");
    const ev1 = JSON.parse(readFileSync(r1.evidencePath!, "utf8"));
    expect(ev1.meta.purpose).toBe("explore");

    // Call 2 (same endpoint within 60s -> auto-detected as retry: true; with --case -> purpose: acceptance; mobile masked)
    const r2 = await apiRequestCommand({
      cwd,
      runId: started.runId,
      round: "R1",
      testCase: "SC-03",
      label: "denied-check-2",
      pathOrUrl: "http://example.test/api/detail",
      expectDenied: true,
      fetchImpl: mockFetch,
    });
    expect(r2.ok).toBe(true);
    expect(r2.purpose).toBe("acceptance");
    const ev2 = JSON.parse(readFileSync(r2.evidencePath!, "utf8"));
    expect(ev2.meta.purpose).toBe("acceptance");
    expect(ev2.meta.case).toBe("SC-03");
    expect(ev2.response.body.username).toBe("138****2222");

    const stepEntries = readStepLog(started.runDir, "R1");
    expect(stepEntries).toHaveLength(2);
    expect(stepEntries[0]?.retry).toBe(false);
    expect(stepEntries[1]?.retry).toBe(true);

    // Implicit retry outside 60s window returns false
    expect(
      detectImplicitRetry(
        stepEntries.slice(0, 1),
        stepEntries[0]!.action,
        Date.parse(stepEntries[0]!.ts) + 90_000,
      ),
    ).toBe(false);
  });

  // --- Batch 4 ---
  it("Batch 4: tracks targetRef/deployedVersion across rounds and transitions pace to report at 85%", () => {
    const cwd = createTempProject();
    const started = runStartCommand({
      cwd,
      slug: "version-and-pace",
      title: "版本与节奏测试",
      targetRef: "feature/v2@abc123",
      deployedVersion: "build-20261218.1",
    });
    expect(started.runFile.rounds[0]?.targetRef).toBe("feature/v2@abc123");
    expect(started.runFile.rounds[0]?.deployedVersion).toBe("build-20261218.1");

    const r2 = runNextRoundCommand({
      cwd,
      runId: started.runId,
      targetRef: "feature/v2@def456",
      deployedVersion: "未知",
    });
    expect(r2.runFile.rounds[1]?.targetRef).toBe("feature/v2@def456");
    expect(r2.runFile.rounds[1]?.deployedVersion).toBe("未知");

    // 80% of 30m (24m) is still core-only; 85% of 30m (25.5m) transitions to report
    const startTs = "2026-12-18T09:00:00.000Z";
    appendStepLog(started.runDir, {
      ts: startTs,
      kind: "cmd",
      round: "R1",
      phase: "exec",
      action: "start",
      ok: true,
      durationMs: 0,
      retry: false,
      note: "targetMin=30",
    });
    const entries = readStepLog(started.runDir, "R1");
    const at80 = computeRoundPace(entries, {
      live: true,
      nowMs: Date.parse(startTs) + 24 * 60 * 1000,
    });
    expect(at80?.action).toBe("core-only");

    const at85 = computeRoundPace(entries, {
      live: true,
      nowMs: Date.parse(startTs) + 25.5 * 60 * 1000,
    });
    expect(at85?.action).toBe("report");
  });
});
