import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { charterLintCommand } from "../src/commands/charter.js";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { runDispatchAnalyze } from "../src/commands/dispatch.js";
import {
  expectCheckCommand,
  expectConfirmCommand,
  expectProposeCommand,
} from "../src/commands/expect.js";
import { runInit } from "../src/commands/init.js";
import { runPreflight } from "../src/commands/preflight.js";
import { recordAddCommand } from "../src/commands/record.js";
import { runStartCommand } from "../src/commands/run.js";
import { lintCharterMarkdown } from "../src/core/charter-linter.js";
import { loadConfig, resolveEffectiveRepoMode } from "../src/core/config.js";
import { computePrdFingerprints } from "../src/core/prd-fingerprint.js";
import { loadRunFile } from "../src/core/run-store.js";
import { buildSelftestLaunchPrompt } from "../src/ui-server/codex-bridge.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "selftest-blackbox-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Product Black-Box First (PRD-First) & Zero-Repo Mode", () => {
  it("runs a full zero-repo black-box lifecycle in a plain non-Git folder without Git/JDK/Maven", async () => {
    const dir = makeTempDir("selftest-norepo-");
    const prdFile = join(dir, "legacy-order-prd.md");
    writeFileSync(
      prdFile,
      "# 历史订单模块 PRD\n\n## REQ-01\n普通用户可创建草稿订单。\n",
      "utf8",
    );

    // 1. init --blackbox
    const initRes = runInit({
      cwd: dir,
      projectName: "legacy-orders",
      blackbox: true,
    });
    expect(existsSync(join(initRes.workspaceRoot, "config.yaml"))).toBe(true);
    expect(existsSync(join(dir, ".git"))).toBe(false);

    const loaded = loadConfig(dir);
    expect(loaded.config.project.repo_mode).toBe("none");
    expect(resolveEffectiveRepoMode(loaded)).toBe("none");
    expect(loaded.config.browser.enabled).toBe(true);
    expect(loaded.config.backend.run_unit_tests).toBe(false);

    // 2. preflight passes without git/JDK/Maven
    const pre = await runPreflight({
      cwd: dir,
      capabilities: ["api"],
      skipHttp: true,
    });
    expect(pre.ok).toBe(true);
    const repoCheck = pre.checks.find((c) => c.name === "repo.mode");
    expect(repoCheck?.ok).toBe(true);
    expect(repoCheck?.detail).toContain("none");
    expect(pre.checks.some((c) => c.name === "build.jdk")).toBe(false);

    // 3. dispatch analyze degrades gracefully to blackbox mode
    const dispatch = runDispatchAnalyze({ cwd: dir });
    expect(dispatch.repoMode).toBe("none");
    expect(dispatch.branch).toBe("blackbox");
    expect(dispatch.commit).toBe("none");
    expect(dispatch.repos).toEqual([]);
    expect(dispatch.analysis.summary.totalFiles).toBe(0);

    // 4. run start records PRD SHA-256 fingerprints & blackbox git metadata
    const started = runStartCommand({
      cwd: dir,
      slug: "legacy-orders",
      title: "历史订单黑盒回归",
      prdPaths: [prdFile],
    });
    const runFile = loadRunFile(started.runDir);
    expect(runFile.branch).toBe("blackbox");
    expect(runFile.rounds[0]?.commit).toBe("none");
    expect(runFile.rounds[0]?.prdFingerprints).toHaveLength(1);
    expect(runFile.rounds[0]?.prdFingerprints?.[0]?.sha256).toMatch(
      /^[0-9a-f]{64}$/,
    );

    // 5. record add + cleanup gen still work cleanly without git
    recordAddCommand({
      cwd: dir,
      runId: started.runId,
      round: "R1",
      table: "orders",
      recordId: "9001",
      testCase: "TC-01",
      createdBy: "api:POST /orders",
    });
    const cleanup = cleanupGenCommand({
      cwd: dir,
      runId: started.runId,
      round: "R1",
    });
    expect(cleanup.plan.sql).toContain("DELETE FROM orders WHERE id IN (9001);");
  });

  it("rejects conflicting config where repo_mode is none while project.repos is configured", () => {
    const dir = makeTempDir("selftest-conflict-");
    runInit({ cwd: dir, projectName: "conflict-demo", blackbox: true });
    const cfgPath = join(dir, "selftest", "config.yaml");
    const raw = readFileSync(cfgPath, "utf8");
    const broken = raw.replace(
      "repo_mode: none",
      "repo_mode: none\n  repos:\n    backend:\n      path: ./backend",
    );
    writeFileSync(cfgPath, broken, "utf8");

    expect(() => loadConfig(dir)).toThrow(/repo_mode.*none|project\.repos/i);
  });

  it("skips build.* checks and emits non-blocking build.unit_tests_skipped warning when test_cmd exists and run_unit_tests is false", async () => {
    const dir = makeTempDir("selftest-skip-unit-");
    runInit({ cwd: dir, projectName: "skip-unit", blackbox: true });
    const cfgPath = join(dir, "selftest", "config.yaml");
    const raw = readFileSync(cfgPath, "utf8");
    writeFileSync(
      cfgPath,
      raw.replace(
        "# test_cmd: mvn test",
        "test_cmd: mvn test -Dtest=OrderServiceTest",
      ),
      "utf8",
    );

    const pre = await runPreflight({
      cwd: dir,
      capabilities: ["api"],
      skipHttp: true,
    });
    expect(pre.ok).toBe(true);
    const warn = pre.checks.find((c) => c.name === "build.unit_tests_skipped");
    expect(warn).toBeDefined();
    expect(warn?.ok).toBe(true);
    expect(warn?.warning).toBe(true);
    expect(pre.checks.some((c) => c.name === "build.jdk")).toBe(false);
  });

  it("fails closed on Feishu/Lark PRD URLs when lark-cli is unavailable or unauthenticated", async () => {
    const dir = makeTempDir("selftest-lark-");
    runInit({ cwd: dir, projectName: "lark-prd", blackbox: true });

    const failPre = await runPreflight({
      cwd: dir,
      capabilities: ["api"],
      skipHttp: true,
      prdUrls: ["https://team.feishu.cn/docx/abc123456"],
      larkCliChecker: () => ({
        ok: false,
        detail: "lark-cli not authenticated",
      }),
    });
    expect(failPre.ok).toBe(false);
    const failCheck = failPre.checks.find((c) => c.name === "prd.lark_access");
    expect(failCheck?.ok).toBe(false);
    expect(failCheck?.detail).toContain("lark-cli");

    const okPre = await runPreflight({
      cwd: dir,
      capabilities: ["api"],
      skipHttp: true,
      prdUrls: ["https://team.feishu.cn/docx/abc123456"],
      larkCliChecker: () => ({
        ok: true,
        detail: "lark-cli authenticated as QA user",
      }),
    });
    expect(okPre.ok).toBe(true);
    const okCheck = okPre.checks.find((c) => c.name === "prd.lark_access");
    expect(okCheck?.ok).toBe(true);
  });

  it("tracks PRD SHA-256 fingerprints and transitions confirmed expectations to needs_review when PRD content changes", () => {
    const dir = makeTempDir("selftest-prd-fp-");
    runInit({ cwd: dir, projectName: "prd-fp", blackbox: true });

    const prdPath = join(dir, "order-prd.md");
    writeFileSync(prdPath, "# 订单 PRD v1\n普通用户提交后不可修改。\n", "utf8");
    const fpsV1 = computePrdFingerprints([prdPath], dir);
    expect(fpsV1).toHaveLength(1);

    const incomingYaml = join(dir, "proposed.yaml");
    writeFileSync(
      incomingYaml,
      `- id: EXP-order-001
  title: 普通用户提交订单后不可编辑
  status: proposed
  source: order-prd.md §1
  scope:
    layers: [ui, api]
  assertions:
    - layer: ui
      expect: 编辑按钮隐藏或不可点击
  invalidate_on:
    prd_sources:
      - path: ${fpsV1[0]!.path}
        sha256: ${fpsV1[0]!.sha256}
`,
      "utf8",
    );

    expectProposeCommand({
      cwd: dir,
      feature: "order",
      filePath: incomingYaml,
    });
    expectConfirmCommand({
      cwd: dir,
      id: "EXP-order-001",
      confirmedBy: "qa-lead",
    });

    // Unchanged PRD -> stays confirmed
    const check1 = expectCheckCommand({
      cwd: dir,
      prdPaths: [prdPath],
    });
    expect(check1.newlyInvalidated).toHaveLength(0);
    expect(check1.reusableConfirmed).toHaveLength(1);

    // Modify PRD -> automatically invalidated to needs_review!
    writeFileSync(
      prdPath,
      "# 订单 PRD v2\n普通用户提交后 5 分钟内允许撤回修改。\n",
      "utf8",
    );
    const check2 = expectCheckCommand({
      cwd: dir,
      prdPaths: [prdPath],
    });
    expect(check2.newlyInvalidated).toHaveLength(1);
    expect(check2.newlyInvalidated[0]?.id).toBe("EXP-order-001");
    expect(check2.newlyInvalidated[0]?.reasons.join(" ")).toContain("PRD");
    expect(check2.reusableConfirmed).toHaveLength(0);
  });

  it("enforces black-box charter lint rules (blocks empty sources, source-code leaks, unknown REQs; warns uncovered REQs & lists pending confirms)", () => {
    const goodCharter = `# 自测清单：订单提交

## 1. PRD 需求点清单

| 需求点 | PRD 原文摘要 | 备注 |
| --- | --- | --- |
| REQ-01 | 用户可填写收货地址并提交订单 | 核心流转 |
| REQ-02 | 无权限用户不可提交他人草稿 | 权限边界 |

## 2. 按业务场景组织的测试矩阵

| 用例编号 | 所属场景 | 对应需求点 | 维度标签 | 角色与前置 | 预期结果 | 预期依据（必填） | 证据计划 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| TC-01 | 创建并提交订单 | REQ-01 | FUNC, VIEW | 买家已登录 | 页面展示提交成功且状态变为待支付 | PRD §2.1 | 截图+响应 |
| TC-02 | 越权提交他人订单 | REQ-02 | RULE, ERR, CONS | 买家B登录 | 接口返回 403 且页面提示无权限，买家A视角状态不变 | PRD §2.2；待确认：错误提示文案是否要求精确匹配 | 响应+DB |
`;

    const goodRes = lintCharterMarkdown(goodCharter);
    expect(goodRes.ok).toBe(true);
    expect(goodRes.errors).toHaveLength(0);
    expect(goodRes.totalReqs).toBe(2);
    expect(goodRes.coveredReqs).toEqual(["REQ-01", "REQ-02"]);
    expect(goodRes.uncoveredReqs).toEqual([]);
    expect(goodRes.dimensionCounts).toEqual({
      FUNC: 1,
      RULE: 1,
      ERR: 1,
      VIEW: 1,
      CONS: 1,
    });
    expect(goodRes.pendingConfirmCases).toHaveLength(1);
    expect(goodRes.pendingConfirmCases[0]?.caseId).toBe("TC-02");

    const badCharter = `# 自测清单：存在违规的清单

## 1. PRD 需求点清单
- REQ-01：提交订单
- REQ-02：取消订单
- REQ-03：导出订单明细

## 2. 测试矩阵
| 用例编号 | 所属场景 | 对应需求点 | 维度标签 | 预期结果 | 预期依据 |
| --- | --- | --- | --- | --- | --- |
| TC-01 | 提交订单 | REQ-01 | FUNC | 返回 200 | |
| TC-02 | 取消订单 | REQ-02 | RULE | 返回 400 | backend:src/main/java/com/demo/OrderController.java:52 |
| TC-03 | 幻觉需求 | REQ-99 | ERR | 报错 | PRD §9.9 |
`;

    const badRes = lintCharterMarkdown(badCharter);
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.map((e) => e.code)).toContain(
      "EMPTY_EXPECTATION_SOURCE",
    );
    expect(badRes.errors.map((e) => e.code)).toContain(
      "SOURCE_CODE_AS_EXPECTATION",
    );
    expect(badRes.errors.map((e) => e.code)).toContain("UNKNOWN_REQ_REFERENCE");
    expect(badRes.uncoveredReqs).toEqual(["REQ-03"]);
    expect(badRes.warnings.map((w) => w.code)).toContain(
      "UNCOVERED_REQUIREMENT",
    );

    // Also test charterLintCommand wired to a real run directory
    const dir = makeTempDir("selftest-charter-cmd-");
    runInit({ cwd: dir, projectName: "charter-cmd", blackbox: true });
    const started = runStartCommand({
      cwd: dir,
      slug: "order-lint",
      title: "清单检查",
    });
    writeFileSync(join(started.runDir, "charter.md"), goodCharter, "utf8");
    const cmdRes = charterLintCommand({ cwd: dir, runId: started.runId });
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.totalCases).toBe(2);
  });

  it("keeps buildSelftestLaunchPrompt parameter-only as Single Source of Truth", () => {
    const prompt = buildSelftestLaunchPrompt({
      title: "老功能黑盒巡检",
      mode: "new",
      prdPaths: [],
      prdNotes: "https://team.feishu.cn/docx/xyz789",
      capabilities: ["ui", "db"],
      driverOverride: "ego-browser",
      repoMode: "none",
      runUnitTests: false,
    });

    expect(prompt).toContain("selftest");
    expect(prompt).toContain("none（零仓库纯黑盒模式）");
    expect(prompt).toContain("关闭（默认跳过）");
    expect(prompt).toContain("https://team.feishu.cn/docx/xyz789");
    expect(prompt).toContain("ego-browser");
    expect(prompt).toContain("selftest charter lint");
    // Must not duplicate detailed stage 4 report formatting instructions
    expect(prompt).not.toContain("【报告与清理规范】");
  });
});
