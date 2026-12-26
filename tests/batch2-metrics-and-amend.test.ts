import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runExecCommand } from "../src/commands/exec.js";
import { runInit } from "../src/commands/init.js";
import { runPreflight } from "../src/commands/preflight.js";
import {
  runAmendCommand,
  runCompareCommand,
  runLogStepCommand,
  runMetricsCommand,
  runNextRoundCommand,
  runStartCommand,
} from "../src/commands/run.js";
import { loadRunFile } from "../src/core/run-store.js";
import {
  STATUS_END_MARKER,
  STATUS_START_MARKER,
} from "../src/core/report-status.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-batch2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Batch 2: step-log metrics, exec wrapper, report amendments, and preflight wording", () => {
  it("auto-collects phased metrics via exec & log-step, aggregates with --from-log, and compares R1 vs R2", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "demo" });

    const started = runStartCommand({
      cwd: repo,
      slug: "material-share",
      title: "资料共享",
      driver: "agent-browser",
    });

    // Prep step (should be tracked in phaseBreakdown.prep, NOT counted in exec uiStepsTotal)
    const prepExec = await runExecCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      phase: "prep",
      driver: "agent-browser",
      commandArgs: ["node", "-e", "process.exit(0)"],
    });
    expect(prepExec.exitCode).toBe(0);

    // Exec step 1: pass
    const step1 = await runExecCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      phase: "exec",
      driver: "agent-browser",
      commandArgs: ["node", "-e", "process.exit(0)"],
    });
    expect(step1.exitCode).toBe(0);

    // Exec step 2: fail (verifies non-zero exitCode propagation + secret redaction in action log)
    const step2 = await runExecCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      phase: "exec",
      driver: "agent-browser",
      commandArgs: [
        "node",
        "-e",
        "const t='Bearer secretToken123456789'; process.exit(1);",
      ],
    });
    expect(step2.exitCode).toBe(1);
    expect(step2.entry.ok).toBe(false);
    expect(step2.entry.action).not.toContain("secretToken123456789");

    // Recover step (retry=true) + evidence step
    await runExecCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      phase: "recover",
      driver: "agent-browser",
      retry: true,
      commandArgs: ["node", "-e", "process.exit(0)"],
    });
    await runExecCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      phase: "evidence",
      driver: "agent-browser",
      commandArgs: ["node", "-e", "process.exit(0)"],
    });

    const m1 = runMetricsCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      fromLog: true,
      authFailures: 0,
      notes: "auto-collected",
    });

    // 4 non-prep steps (2 exec + 1 recover + 1 evidence), 1 failed, 1 retry; prep=1 separately
    expect(m1.metrics.uiStepsTotal).toBe(4);
    expect(m1.metrics.uiStepsFailed).toBe(1);
    expect(m1.metrics.uiStepsRetries).toBe(1);
    expect(m1.metrics.phaseBreakdown?.prep?.steps).toBe(1);
    expect(m1.metrics.phaseBreakdown?.exec?.steps).toBe(2);
    expect(m1.metrics.phaseBreakdown?.recover?.retries).toBe(1);
    expect(m1.metrics.phaseBreakdown?.evidence?.steps).toBe(1);

    // R2 using playwright-mcp via runLogStepCommand
    runNextRoundCommand({
      cwd: repo,
      runId: started.runId,
      driver: "playwright-mcp",
    });
    runLogStepCommand({
      cwd: repo,
      runId: started.runId,
      round: "R2",
      phase: "exec",
      driver: "playwright-mcp",
      action: "browser_click submit",
      ok: true,
      durationMs: 350,
    });
    runLogStepCommand({
      cwd: repo,
      runId: started.runId,
      round: "R2",
      phase: "evidence",
      driver: "playwright-mcp",
      action: "browser_take_screenshot",
      ok: true,
      durationMs: 150,
    });
    runMetricsCommand({
      cwd: repo,
      runId: started.runId,
      round: "R2",
      fromLog: true,
      authFailures: 0,
    });

    const cmp = runCompareCommand({
      cwd: repo,
      runId: started.runId,
      rounds: ["R1", "R2"],
    });
    expect(cmp.rows[0]?.uiStepsRetries).toBe(1);
    expect(cmp.rows[1]?.stepSuccessRate).toBe("100.0% (2/2)");
    expect(cmp.markdown).toContain("准备耗时(s)");
    expect(cmp.markdown).toContain("重试");
  });

  it("records amendments in run.json and refreshes report-R1.md top status block without touching history", () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "demo" });

    const started = runStartCommand({
      cwd: repo,
      slug: "material-share",
      title: "资料共享",
    });

    const reportPath = join(started.runDir, "report-R1.md");
    const originalBody = `# 资料共享：R1 自测报告

- 结论：有风险提测（ENV-01 构建阻塞）

## 1. 历史正文
保留原始记录，绝不改写。
`;
    writeFileSync(reportPath, originalBody, "utf8");

    // Amendment 1: inserts status block right after H1 heading
    const amd1 = runAmendCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      conclusion: "有风险提测（仅剩部署版本未核验）",
      resolvedItems: ["ENV-01"],
      remainingRisks: ["部署版本未知"],
      note: "对齐 IDEA settings-cx.xml 后补跑 138 条单测全绿",
      ref: "report-R1-unit-addendum.md",
    });
    expect(amd1.amendment.id).toBe("AMD-01");
    expect(amd1.reportUpdated).toBe(true);

    const contentAfter1 = readFileSync(reportPath, "utf8");
    expect(contentAfter1).toContain(STATUS_START_MARKER);
    expect(contentAfter1).toContain(STATUS_END_MARKER);
    expect(contentAfter1).toContain("已解除阻塞/问题**：ENV-01");
    expect(contentAfter1).toContain("[report-R1-unit-addendum.md](report-R1-unit-addendum.md)");
    // Original body untouched!
    expect(contentAfter1).toContain("保留原始记录，绝不改写。");

    // Amendment 2: replaces ONLY the delimited block cleanly
    const amd2 = runAmendCommand({
      cwd: repo,
      runId: started.runId,
      round: "R1",
      conclusion: "可提测",
      resolvedItems: ["DEPLOY-SHA"],
      remainingRisks: [],
      note: "已核验测试服部署版本与分支一致",
    });
    expect(amd2.amendment.id).toBe("AMD-02");

    const contentAfter2 = readFileSync(reportPath, "utf8");
    expect(contentAfter2.split(STATUS_START_MARKER)).toHaveLength(2);
    // An amendment is retained as written, but cannot establish a pass without results.
    expect(contentAfter2).toContain("**当前最新结论**：**待判定**");
    expect(contentAfter2).toContain("→ **可提测**：已核验测试服部署版本与分支一致");
    expect(contentAfter2).toContain("缺少实测依据");
    expect(contentAfter2).toContain("ENV-01、DEPLOY-SHA");
    expect(contentAfter2).toContain("AMD-01");
    expect(contentAfter2).toContain("AMD-02");
    expect(contentAfter2).toContain("保留原始记录，绝不改写。");

    const runFile = loadRunFile(started.runDir);
    expect(runFile.rounds[0]?.amendments).toHaveLength(2);
  });

  it("clarifies auth JSON check boundary and accepts clean env config (without allowed_hosts or version_url)", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "demo" });

    const authFile = join(repo, "selftest", "auth", "teacher_a.json");
    writeFileSync(authFile, JSON.stringify({ cookies: [] }), "utf8");
    writeFileSync(
      join(repo, "selftest", "config.yaml"),
      `version: 1
project:
  name: demo
env:
  name: test-01
  frontend_base_url: https://test-xzt.cxlowcode.com
  api_base_url: https://test-xzt.cxlowcode.com/api/precision/v1
  health_check_url: https://test-xzt.cxlowcode.com/front/teacher/task
browser:
  enabled: true
  driver: agent-browser
  roles:
    teacher_a:
      state_file: ./selftest/auth/teacher_a.json
`,
      "utf8",
    );

    const res = await runPreflight({
      cwd: repo,
      capabilities: ["ui"],
      roles: ["teacher_a"],
      skipHttp: true,
      hasAgentBrowserOverride: true,
      localChromeOverride: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });

    expect(res.ok).toBe(true);
    expect(res.checks.some((c) => c.name.startsWith("whitelist."))).toBe(false);
    expect(res.checks.some((c) => c.name === "service.deployed_version")).toBe(
      false,
    );

    // auth check honestly warns that JSON syntax does NOT prove live session
    const authCheck = res.checks.find((c) => c.name === "ui.auth.teacher_a");
    expect(authCheck?.ok).toBe(true);
    expect(authCheck?.detail).toContain("does NOT prove live session");
  });
});
