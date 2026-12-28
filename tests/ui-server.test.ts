import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupGenCommand } from "../src/commands/cleanup.js";
import { runBugCommand } from "../src/commands/export.js";
import { runInit } from "../src/commands/init.js";
import { runRecordCaseCommand } from "../src/commands/report.js";
import { addRecord, addRoundAmendment, loadRunFile, nextRound, saveRunFile, startRun } from "../src/core/run-store.js";
import { createUiServer } from "../src/ui-server/server.js";
import {
  parseDetailsSections,
  parseStructuredReport,
  parseVisualComparisons,
  resolveCoverageMatrix,
} from "../src/ui-server/report-parser.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-ui-srv-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const apiCharter = [
  "## 需求点", "- REQ-01", "## 场景清单",
  "| 用例 | 对应需求点 | 预期来源 | 执行组 | 安排 | 前提或暂缓原因 |",
  "| --- | --- | --- | --- | --- | --- |",
  "| API-01 | REQ-01 | PRD §1 | G1 | 核心 | 有两条样本 |",
].join("\n");

describe("selftest ui local HTTP server", () => {
  it("uses extra legacy gate rows only with a placeholder ledger, never with real structured results", () => {
    const runDir = makeTempDir();
    const matrix = (status: string) => {
      writeFileSync(join(runDir, "case-results-R1.json"), JSON.stringify({ cases: [{ id: "API-01", status }] }));
      return resolveCoverageMatrix({
        runDir, roundName: "R1", detailsMarkdown: null,
        reportMarkdown: [
          "## 1. 覆盖矩阵", "| 用例 | 结果 | 检查要点 | 证据 |", "| --- | --- | --- | --- |",
          "| API-01 | 通过 | 已验证 | — |", "| API-02 | 阻塞 | 旧版待办 | — |",
        ].join("\n"),
      }).rows.map(row => [row.caseId, row.result]);
    };
    expect(matrix("未执行")).toEqual([["API-01", "未执行"], ["API-02", "阻塞"]]);
    expect(matrix("通过")).toEqual([["API-01", "通过"]]);
  });

  it("summarizes live case results, grouped risks and explicit defect retests without requiring a saved report", async () => {
    const cwd = makeTempDir();
    runInit({ cwd, blackbox: true });
    const runsDir = join(cwd, "selftest", "runs");
    const { runId, runDir } = startRun({ runsDir, slug: "tasks", branch: "main", commit: "aaa1111", env: "test" });
    const p = { cwd, runId, round: "R1" };
    writeFileSync(join(runDir, "charter.md"), [
      apiCharter,
      "| API-02 | REQ-01 | PRD §1 | G1 | 核心 | 有两条样本 |",
      "| API-03 | REQ-01 | PRD §1 | G1 | 条件 | 有旧样本 |",
    ].join("\n"));
    const proof = "evidence/R1/list.txt";
    writeFileSync(join(runDir, proof), "已核对两条样本");
    runBugCommand({ ...p, id: "BUG-01", severity: "P2", title: "详情入口遮挡", cases: "API-01" });
    runBugCommand({ ...p, id: "BUG-02", severity: "P1", title: "已修复问题", status: "fixed" });
    runRecordCaseCommand({ ...p, id: "API-01", checks: ["核对发布顺序=pass", "打开详情=blocked", "核对批阅=blocked", "内部待测项=pending"],
      reqs: "REQ-01", reason: "缺批阅权限", next: "授权后复测", evidence: [proof] });
    runRecordCaseCommand({ ...p, id: "API-01", forCheck: "@A02", blockedBy: "BUG-01" });
    runRecordCaseCommand({ ...p, id: "API-01", forCheck: "@A04", reason: "预算已尽", next: "下轮补测" });
    runRecordCaseCommand({ ...p, id: "API-02", checks: ["批阅结果=blocked"], reqs: "REQ-01",
      reason: "缺批阅权限。", next: "授权后复测" });
    runRecordCaseCommand({ ...p, id: "API-03", status: "未执行" });
    const server = createUiServer({ cwd });
    const base = (await server.start(0)).url + "/api/runs";
    const get = async <T>(path: string) => {
      const response = await fetch(base + path);
      expect(response.status).toBe(200);
      return response.json() as Promise<T>;
    };
    const listItem = async () => (await get<{ runs: unknown[] }>("")).runs[0];
    const getDetail = () => get<{ latestConclusionDetail: string; cleanupWarning?: string }>("/" + runId);
    try {
      const detail = await getDetail();
      const summary = { recommendation: "conditional", defectCount: 1, coreRiskCount: 1,
        verifiedScope: expect.stringContaining("发布顺序") };
      const item = await listItem();
      expect(item).toMatchObject(summary);
      expect(JSON.stringify(item)).not.toMatch(/内部待测项|预算已尽|下轮补测/);
      expect(detail).toMatchObject({
        ...summary,
        structuredDefects: [{ id: "BUG-01", acceptance: [expect.stringContaining("打开详情")] }],
        structuredReport: { pendingTable: { rows: [
          ["API-01、API-02", "核对批阅、批阅结果", "缺批阅权限", "授权后复测"],
        ] } },
        coreFollowUps: expect.arrayContaining([
          expect.objectContaining({ location: "API-01/A02", defectId: "BUG-01" }),
          expect.objectContaining({ location: "API-01/A04", behavior: "内部待测项", reason: "预算已尽", next: "下轮补测" }),
        ]),
        coverageCounts: { total: 3 },
      });
      expect(detail.cleanupWarning).toBeUndefined();
      const preview = await get("/" + runId + "/rounds/R1/export/preview");
      expect(preview).toMatchObject({ overview: { ...summary, verdictReason: detail.latestConclusionDetail } });
      expect(JSON.stringify(preview)).not.toMatch(/内部待测项|预算已尽|下轮补测/);
      const file = loadRunFile(runDir);
      file.unregistered.push({ round: "R1", table: "tasks", case: "API-01", createdBy: "UI", reason: "未知写入",
        write: { startedAt: new Date().toISOString() } });
      saveRunFile(runDir, file);
      expect((await getDetail()).cleanupWarning).toMatch(/禁止.*清理/);
      runBugCommand({ ...p, id: "BUG-01", status: "fixed" });
      const refreshed = await getDetail();
      expect(refreshed).toMatchObject({ defectCount: 0, coreRiskCount: 1, structuredDefects: [],
        coreFollowUps: expect.arrayContaining([
          expect.objectContaining({ location: "API-01/A02", reason: expect.stringContaining("BUG-01"), next: "复测打开详情" }),
        ]) });
      expect(await listItem()).toMatchObject({ defectCount: 0, coreRiskCount: 1 });
    } finally {
      await server.close();
    }
  });

  it("keeps ordered cards and the full verdict in list, detail and export when all remaining work is test-side", async () => {
    const cwd = makeTempDir();
    runInit({ cwd, blackbox: true });
    const runsDir = join(cwd, "selftest", "runs");
    const { runId, runDir } = startRun({ runsDir, slug: "issues", branch: "main", commit: "abc1234", env: "test" });
    const p = { cwd, runId, round: "R1", cases: "API-01" };
    writeFileSync(join(runDir, "charter.md"), apiCharter);
    const proof = "evidence/R1/tasks.txt";
    writeFileSync(join(runDir, proof), "已核对任务入口");
    runRecordCaseCommand({ ...p, id: "API-01", reqs: "REQ-01", evidence: [proof],
      checks: ["首次打开=fail", "再次恢复=pending"], reason: "内部预算", next: "检查会话" });
    runBugCommand({ ...p, id: "BUG-01", title: "无取消按钮", severity: "P2", impactKind: "interaction" });
    runBugCommand({ ...p, id: "BUG-02", title: "首次未执行", severity: "P2", impactKind: "outcome" });
    runBugCommand({ ...p, id: "BUG-03", title: "建议预览", severity: "P2", impactKind: "advice" });
    const server = createUiServer({ cwd });
    const base = (await server.start(0)).url + "/api/runs";
    try {
      const get = async (suffix: string) => {
        const response = await fetch(base + suffix);
        expect(response.status).toBe(200);
        return response.json();
      };
      const latestConclusionDetail = "本轮发现 2 个待修复缺陷，其中 P2 2 个。";
      const summary = { latestConclusionDetail, coreRiskCount: 0, recommendation: "block",
        defectCount: 3, defectSummary: { total: 2, complete: true } };
      const list = await get("");
      const detail = await get("/" + runId);
      const preview = await get("/" + runId + "/rounds/R1/export/preview");
      expect(list).toMatchObject({ runs: [summary] });
      expect(detail).toMatchObject({
        ...summary, structuredReport: { pendingTable: null },
        structuredDefects: [{ id: "BUG-02" }, { id: "BUG-01" }, { id: "BUG-03", impactKind: "advice" }],
        coreFollowUps: [{ location: "API-01/A02", reason: "内部预算", next: "检查会话" }],
      });
      expect(preview).toMatchObject({
        overview: { verdictReason: latestConclusionDetail, coreRiskCount: 0, pendingCount: 0 },
        bugs: { includedIds: ["BUG-02", "BUG-01", "BUG-03"], allDefects: [
          { id: "BUG-02", impactKind: "outcome" },
          { id: "BUG-01", impactKind: "interaction" },
          { id: "BUG-03", impactKind: "advice" },
        ] },
      });
      expect(JSON.stringify([list, preview])).not.toMatch(/再次恢复|内部预算|检查会话/);
      runBugCommand({ ...p, id: "BUG-02", status: "fixed" });
      runBugCommand({ ...p, id: "BUG-01", status: "fixed" });
      expect(await get("/" + runId)).toMatchObject({
        latestConclusionDetail: "本轮存在实测失败，待核对缺陷总数。",
        defectSummary: { complete: false },
        uncardedFailures: [{ caseId: "API-01", assertionIds: ["A01"] }],
      });
    } finally {
      await server.close();
    }
  });

  it("checks only selected export attachments, without echoing rejected paths or internal content", async () => {
    const cwd = makeTempDir();
    runInit({ cwd, blackbox: true });
    const runsDir = join(cwd, "selftest", "runs");
    const { runId, runDir } = startRun({ runsDir, slug: "share", branch: "main", commit: "aaa1111", env: "test" });
    const p = { cwd, runId, round: "R1" };
    const path = "evidence/R1/private-path.png";
    writeFileSync(join(runDir, path), "DELETE FROM tasks WHERE id=1;");
    runBugCommand({ ...p, id: "BUG-01", title: "入口遮挡", severity: "P1", evidence: ["截图=" + path] });
    runBugCommand({ ...p, id: "BUG-02", title: "文案错误", severity: "P2", codeHint: "内部排查备注" });
    const server = createUiServer({ cwd });
    const base = (await server.start(0)).url + `/api/runs/${runId}/rounds/R1/export`;
    try {
      const preview = await (await fetch(base + "/preview")).json() as { delivery: { revision: string } };
      const post = (route: string, options: object) => fetch(base + "/" + route, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...options, revision: preview.delivery.revision }),
      });
      const privateData = /private-path|DELETE FROM|内部排查备注/;
      expect(JSON.stringify(preview)).not.toMatch(privateData);
      expect(preview).toMatchObject({
        overview: { safety: { ok: false }, textSafety: { ok: true } },
        bugs: { safety: { ok: false } },
      });
      for (const [id, ok] of [["BUG-01", false], ["BUG-02", true]] as const) {
        const selected = await (await post("bugs", { bugIds: [id], dryRun: true })).json();
        expect(selected).toMatchObject({ includedCount: 1, safety: { ok } });
        expect(JSON.stringify(selected)).not.toMatch(privateData);
        const zip = await post("bugs", { bugIds: [id] });
        expect(zip.status).toBe(ok ? 200 : 422);
        if (!ok) expect(await zip.text()).not.toMatch(privateData);
      }
      const html = await post("overview", { format: "html", images: "defects" });
      expect(html.status).toBe(422);
      expect(await html.text()).not.toMatch(privateData);
      for (const format of ["html", "text"]) {
        const plain = await post("overview", { format, images: "none" });
        expect(plain.status).toBe(200);
        expect(await plain.text()).not.toMatch(privateData);
      }
    } finally {
      await server.close();
    }
  });

  it("serves config/runs APIs, validates PUT /api/config, blocks path/symlink escape, and never exposes DSN or cookies", async () => {
    const repo = makeTempDir();
    const userDir = makeTempDir();
    runInit({ cwd: repo, projectName: "ui-demo" });

    // Create a secret dbhub.toml and auth cookie file to ensure ZERO secret leakage
    const dbhubToml = join(userDir, "dbhub.toml");
    writeFileSync(
      dbhubToml,
      `[[sources]]
id = "demo_test_ro"
dsn = "mysql://ro:TopSecretDbPassword@10.0.0.9:3306/demo"
`,
      "utf8",
    );
    const codexToml = join(userDir, "config.toml");
    writeFileSync(
      codexToml,
      `[mcp_servers.chaoxing_db]
command = "npx"
args = ["-y", "@bytebase/dbhub", "--transport", "stdio", "--config", "${dbhubToml}"]
`,
      "utf8",
    );

    const authFile = join(repo, "selftest", "auth", "teacher_a.json");
    writeFileSync(
      authFile,
      JSON.stringify({
        cookies: [{ name: "SID", value: "NeverExposeCookieVal123", domain: "localhost" }],
      }),
      "utf8",
    );

    // Create a run with report, evidence, cleanup SQL, and symlink escape trap
    const runsDir = join(repo, "selftest", "runs");
    const started = startRun({
      runsDir,
      slug: "demo-feature",
      title: "示例功能",
      branch: "feat/demo",
      commit: "abc1234",
      env: "localhost:3000",
    });
    addRecord(runsDir, started.runId, {
      round: "R1",
      table: "orders",
      id: "101",
      case: "API-01",
      createdBy: "api:POST /orders",
      parent: null,
      marker: "demo",
    });

    mkdirSync(join(started.runDir, "evidence", "R1"), { recursive: true });
    writeFileSync(
      join(started.runDir, "evidence", "R1", "API-01.json"),
      JSON.stringify({ code: 200, ok: true }),
      "utf8",
    );
    writeFileSync(join(started.runDir, "charter.md"), apiCharter);
    cleanupGenCommand({ cwd: repo, runId: started.runId, round: "R1" });
    writeFileSync(
      join(started.runDir, "report-R1.md"),
      `# 示例功能：R1 自测报告
- 结论：可提测

## 1. 覆盖矩阵
| 用例 | 结果 | 检查要点 | 证据 |
| --- | --- | --- | --- |
| API-01 | 通过 | 创建成功 | [API-01.json](evidence/R1/API-01.json) |
`,
      "utf8",
    );

    // Symlink escape trap pointing outside runDir
    const outsideFile = join(userDir, "secret.txt");
    writeFileSync(outsideFile, "OUTSIDE_SECRET", "utf8");
    symlinkSync(outsideFile, join(started.runDir, "evidence", "R1", "escape.txt"));

    const srv = createUiServer({
      cwd: repo,
      codexConfigPaths: [codexToml],
    });
    const { url } = await srv.start(0);

    try {
      // 1. GET /api/config returns discovered source_id & alias, ZERO secrets
      const cfgRes = await fetch(`${url}/api/config`);
      expect(cfgRes.status).toBe(200);
      const cfgText = await cfgRes.text();
      expect(cfgText).not.toContain("TopSecretDbPassword");
      expect(cfgText).not.toContain("NeverExposeCookieVal123");
      const cfgJson = JSON.parse(cfgText);
      expect(cfgJson.dbhubHints.sourceIds).toEqual(["demo_test_ro"]);
      expect(cfgJson.dbhubHints.mcpAliases).toEqual(["chaoxing_db"]);

      // 2. PUT /api/config rejects invalid URL with 400
      const badPut = await fetch(`${url}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...cfgJson.config,
          env: { frontend_base_url: "not-a-url" },
        }),
      });
      expect(badPut.status).toBe(400);

      // 3. PUT /api/config saves valid config cleanly
      const goodPut = await fetch(`${url}/api/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...cfgJson.config,
          database: { ...cfgJson.config.database, enabled: true, source_id: "demo_test_ro", mcp_server: "chaoxing_db" },
        }),
      });
      expect(goodPut.status).toBe(200);

      // 4. GET /api/runs & GET /api/runs/:runId
      const runsJson = (await (await fetch(`${url}/api/runs`)).json()) as {
        runs: Array<{ runId: string; latestConclusion: string }>;
      };
      expect(runsJson.runs).toHaveLength(1);
      expect(runsJson.runs[0]?.runId).toBe(started.runId);
      expect(runsJson.runs[0]?.latestConclusion).toBe("可提测");

      const detailJson = (await (
        await fetch(`${url}/api/runs/${started.runId}?round=R1`)
      ).json()) as {
        coverageRows: Array<{ caseId: string; normalizedStatus: string }>;
        roundRecords: unknown[];
        cleanupSql: string;
      };
      expect(detailJson.coverageRows).toHaveLength(1);
      expect(detailJson.coverageRows[0]?.caseId).toBe("API-01");
      expect(detailJson.coverageRows[0]?.normalizedStatus).toBe("pass");
      expect(detailJson.roundRecords).toHaveLength(1);
      expect(detailJson.cleanupSql).toContain("DELETE FROM orders");

      // 5. File endpoint serves valid evidence and blocks ../ & symlink escape
      const okFile = await fetch(
        `${url}/api/runs/${started.runId}/file?path=${encodeURIComponent("evidence/R1/API-01.json")}`,
      );
      expect(okFile.status).toBe(200);
      expect(await okFile.json()).toEqual({ code: 200, ok: true });

      const traversal = await fetch(
        `${url}/api/runs/${started.runId}/file?path=${encodeURIComponent("../../auth/teacher_a.json")}`,
      );
      expect(traversal.status).toBe(404);

      const symEscape = await fetch(
        `${url}/api/runs/${started.runId}/file?path=${encodeURIComponent("evidence/R1/escape.txt")}`,
      );
      expect(symEscape.status).toBe(403);

      // 6. POST /api/runs/:runId/mark-cleaned marks R1 cleaned
      const cleanedRes = await fetch(
        `${url}/api/runs/${started.runId}/mark-cleaned`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ round: "R1" }),
        },
      );
      expect(cleanedRes.status).toBe(200);
      const cleanedJson = (await cleanedRes.json()) as { status: string };
      expect(cleanedJson.status).toBe("cleaned");
    } finally {
      await srv.close();
    }
  });

  it("parses modern dual-file report, defect cards, 5-state coverage via 3-tier priority, and dual-viewport visual pairs", () => {
    const runDir = mkdtempSync(join(tmpdir(), "selftest-dual-parse-"));
    tempDirs.push(runDir);

    const reportMd = `# 讲解视频 · R3 自测报告

<!-- selftest:status:start -->
> **不建议凭本轮结果提测。** 旧接口丢精度（VID-02）。
<!-- selftest:status:end -->

## 1. 结论摘要

单测全部通过，但存在 1 个独立产品缺陷。

| 跨轮次事项 | R3 结论 | 后续动作 |
| --- | --- | --- |
| VID-02：旧接口 Long ID | 再次复现 | 修复无损传递 |

## 2. 待处理问题

### VID-02 · 中：旧接口主键在浏览器丢精度
- **状态/影响**：R1/R2/R3 均复现
- **核心证据**：[原始ID](evidence/R3/API-11.json)、[删除后DB](evidence/R3/API-11-db.json)

环境与执行可信度问题：此前页面意外离开测试域名。

## 3. 核心验证受阻

| 缺什么 | 影响什么判断 | 补测条件 |
| --- | --- | --- |
| 学生端 E2E | 无法验收学生可见性 | 需专用测试学生 |

## 4. 验证摘要

- **单测**：204 + 10 项通过
- **预期**：预期库 0 条

## 5. 数据清理与附件索引

SQL 仅生成未执行。
`;

    const detailsMd = `# R3 执行明细

## 1. 完整覆盖矩阵

| 用例 | 结果 | 实测及缺口 | 证据 |
| --- | --- | --- | --- |
| UNIT-01 | 通过 | 204 项通过 | [日志](evidence/R3/maven.log) |
| API-02 | 阻塞 | 无来源 | [快照](evidence/R3/API-02.json) |
| API-03 | 部分覆盖 | 仅测主链路 | [快照](evidence/R3/API-03.json) |
| API-11 | 失败 | VID-02 | [证据](evidence/R3/API-11.json) |

## 3. 视觉与技术健康

| 状态 | 1280×800 | 1920×1080 |
| --- | --- | --- |
| 短名维护卡片 | [小视口](evidence/R3/VIS-01-1280.png) | [大视口](evidence/R3/VIS-01-1920.png) |

## 4. 执行偏差、恢复与指标口径

- 工具重试 3 次，非产品缺陷。
`;

    const sr = parseStructuredReport({
      reportMarkdown: reportMd,
      detailsMarkdown: detailsMd,
      roundName: "R3",
    });
    expect(sr.hasStructuredFormat).toBe(true);
    expect(sr.isDualFile).toBe(true);
    expect(sr.crossRoundTable?.rows).toHaveLength(1);
    expect(sr.defects).toHaveLength(1);
    expect(sr.defects[0]?.id).toBe("VID-02");
    expect(sr.defects[0]?.severity).toBe("中");
    expect(sr.defects[0]?.evidenceLinks).toHaveLength(2);
    expect(sr.envIssuesMarkdown).toContain("离开测试域名");
    expect(sr.pendingTable?.rows).toHaveLength(1);
    expect(sr.validationRows).toHaveLength(1);
    expect(sr.expectationStatusMarkdown).toContain("预期库 0 条");

    // Tier 2 fallback (details-R3.md) when no case-results-R3.json exists
    const fromDetails = resolveCoverageMatrix({
      runDir,
      roundName: "R3",
      detailsMarkdown: detailsMd,
      reportMarkdown: reportMd,
    });
    expect(fromDetails.source).toBe("details-md");
    expect(fromDetails.counts).toEqual({
      total: 4,
      pass: 1,
      fail: 1,
      partial: 1,
      blocked: 1,
      untested: 0,
      pending: 0,
      mixed: 0,
      other: 0,
    });

    // Tier 1 priority (case-results-R3.json) overrides markdown when present
    writeFileSync(
      join(runDir, "case-results-R3.json"),
      JSON.stringify({
        cases: [
          { id: "UNIT-01", status: "通过", actualAndGaps: "ok", evidence: [{ label: "日志", path: "evidence/R3/maven.log" }] },
          { id: "API-11", status: "失败", actualAndGaps: "VID-02", evidence: [{ label: "证据", path: "evidence/R3/API-11.json" }] },
        ],
      }),
    );
    const fromJson = resolveCoverageMatrix({
      runDir,
      roundName: "R3",
      detailsMarkdown: detailsMd,
      reportMarkdown: reportMd,
    });
    expect(fromJson.source).toBe("case-results-json");
    expect(fromJson.counts.total).toBe(2);

    // Visual pairs + details sections
    const pairs = parseVisualComparisons(detailsMd, reportMd);
    expect(pairs).toHaveLength(1);
    expect(pairs[0]?.leftViewport).toBe("1280×800");
    expect(pairs[0]?.rightPath).toBe("evidence/R3/VIS-01-1920.png");

    const sections = parseDetailsSections(detailsMd);
    expect(sections.find((s) => s.kind === "process")).toBeDefined();
  });

  it("bridges codex app-server JSON-RPC lifecycle, approval gating, PRD browsing, and follow-up turns", async () => {
    const repo = mkdtempSync(join(tmpdir(), "selftest-codex-bridge-"));
    tempDirs.push(repo);
    const prdDir = join(repo, "docs-prd");
    mkdirSync(prdDir, { recursive: true });
    writeFileSync(join(prdDir, "feature-prd.md"), "# 需求 PRD\n");

    // Mock codex app-server JSON-RPC script over stdio
    const mockCodexScript = join(repo, "mock-codex.mjs");
    writeFileSync(
      mockCodexScript,
      `
let buf = "";
let turnSeq = 0;
function send(obj) { process.stdout.write(JSON.stringify(obj) + "\\n"); }
process.stdin.on("data", (d) => {
  buf += d.toString("utf8");
  const lines = buf.split("\\n");
  buf = lines.pop() || "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { userAgent: "mock/1.0" } });
    } else if (msg.method === "thread/start") {
      send({ id: msg.id, result: { thread: { id: "thr_mock_1" } } });
    } else if (msg.method === "turn/start") {
      turnSeq += 1;
      const turnId = "turn_" + turnSeq;
      send({ id: msg.id, result: { turn: { id: turnId } } });
      send({ method: "turn/started", params: { threadId: "thr_mock_1", turn: { id: turnId } } });
      for (const n of [turnSeq, turnSeq, 1]) {
        send({ method: "thread/tokenUsage/updated", params: { threadId: "thr_mock_1", turnId,
          tokenUsage: { total: { inputTokens: 80*n, cachedInputTokens: 10, outputTokens: 20*n, totalTokens: 100*n } } } });
      }
      if (turnSeq === 1) {
        // 1) Auto-safe command approval (should be auto-accepted by bridge)
        send({
          id: "srv_cmd_1",
          method: "item/commandExecution/requestApproval",
          params: { threadId: "thr_mock_1", turnId, itemId: "cmd_1", command: "selftest preflight --json" }
        });
        // 2) Dangerous outside-workspace fileChange (should be HELD for human UI approval)
        send({
          id: "srv_file_1",
          method: "item/fileChange/requestApproval",
          params: { threadId: "thr_mock_1", turnId, itemId: "fc_1", grantRoot: "/etc/outside-business-src" }
        });
      } else {
        send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId, itemId: "msg_" + turnSeq, delta: "已收到人工确认，继续执行阶段 2。" } });
        send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId, item: { id: "msg_" + turnSeq, type: "agentMessage", text: "已收到人工确认，继续执行阶段 2。" } } });
        send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: turnId, status: "completed" } } });
      }
    } else if (msg.id === "srv_file_1") {
      send({ method: "item/agentMessage/delta", params: { threadId: "thr_mock_1", turnId: "turn_1", itemId: "msg_1", delta: "已生成 charter.md，等待闸门 1 确认。" } });
      send({ method: "item/completed", params: { threadId: "thr_mock_1", turnId: "turn_1", item: { id: "msg_1", type: "agentMessage", text: "已生成 charter.md，等待闸门 1 确认。" } } });
      send({ method: "turn/completed", params: { threadId: "thr_mock_1", turn: { id: "turn_1", status: "completed" } } });
    } else if (msg.method === "turn/interrupt") {
      send({ id: msg.id, result: {} });
    }
  }
});
`,
    );

    const runsDir = join(repo, "selftest", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(repo, "selftest", "config.yaml"),
      "project: {name: demo}\nexecution: {metrics: {detailed_timing: true}}\n");
    const srv = createUiServer({
      cwd: repo,
      codexBin: process.execPath,
      codexArgs: [mockCodexScript],
    });
    const { url } = await srv.start(0);

    try {
      // 1. Local directory browse API
      const browseRes = (await (
        await fetch(`${url}/api/fs/browse?path=${encodeURIComponent(repo)}`)
      ).json()) as { currentPath: string; entries: Array<{ name: string; isDirectory: boolean }> };
      expect(browseRes.entries.some((e) => e.name === "docs-prd" && e.isDirectory)).toBe(true);

      // 2. Prompt preview includes PRD path and Lark link
      const prevRes = (await (
        await fetch(`${url}/api/codex/preview-prompt`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            mode: "new",
            prdPaths: [prdDir],
            prdNotes: "https://example.feishu.cn/docx/abc123",
            capabilities: ["api", "ui"],
            driverOverride: "agent-browser",
          }),
        })
      ).json()) as { prompt: string };
      expect(prevRes.prompt).toContain("feature-prd.md");
      expect(prevRes.prompt).toContain("feishu.cn/docx/abc123");
      expect(prevRes.prompt).toContain("agent-browser");

      // 3. Start Codex session -> auto-approves safe command, holds outside-workspace fileChange!
      const startRes = await fetch(`${url}/api/codex/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: "测试桥接会话",
          mode: "new",
          prdPaths: [prdDir],
          prdNotes: "验证审批门禁",
          capabilities: ["api"],
          approvalMode: "auto-safe",
        }),
      });
      expect(startRes.status).toBe(201);
      const started = (await startRes.json()) as {
        session: { sessionId: string; threadId: string };
      };
      expect(started.session.threadId).toBe("thr_mock_1");

      // Wait briefly for mock codex server requests to arrive
      await new Promise((r) => setTimeout(r, 150));

      const afterStart = (await (
        await fetch(`${url}/api/codex/sessions/${started.session.sessionId}`)
      ).json()) as {
        session: {
          status: string;
          pendingApprovals: Array<{ rpcId: string; outsideWorkspace?: boolean }>;
        };
      };
      expect(afterStart.session.status).toBe("waiting_approval");
      expect(afterStart.session.pendingApprovals).toHaveLength(1);
      expect(afterStart.session.pendingApprovals[0]?.outsideWorkspace).toBe(true);

      // 4. Decline dangerous file change -> turn completes cleanly
      const approveRes = await fetch(
        `${url}/api/codex/sessions/${started.session.sessionId}/approve`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rpcId: "srv_file_1", decision: "decline" }),
        },
      );
      expect(approveRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));

      const afterDecline = (await (
        await fetch(`${url}/api/codex/sessions/${started.session.sessionId}`)
      ).json()) as {
        session: { status: string; items: Array<{ type: string; text?: string }> };
      };
      expect(afterDecline.session.status).toBe("waiting_user");
      expect(
        afterDecline.session.items.some(
          (i) => i.type === "agentMessage" && i.text?.includes("charter.md"),
        ),
      ).toBe(true);

      // Usage can arrive before the first round is created.
      const run = startRun({ runsDir, slug: "timing", branch: "main", commit: "abc", env: "test" });
      // 5. Send follow-up Gate 1 confirmation message
      const msgRes = await fetch(
        `${url}/api/codex/sessions/${started.session.sessionId}/message`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text: "确认清单，继续执行" }),
        },
      );
      expect(msgRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 150));

      const afterMsg = (await (
        await fetch(`${url}/api/codex/sessions/${started.session.sessionId}`)
      ).json()) as {
        session: { items: Array<{ type: string; text?: string }> };
      };
      expect(
        afterMsg.session.items.some(
          (i) => i.type === "agentMessage" && i.text?.includes("继续执行阶段 2"),
        ),
      ).toBe(true);
      expect(loadRunFile(run.runDir).rounds[0]?.metrics?.tokenUsage).toEqual({
        totalTokens: 200, inputTokens: 160, cachedInputTokens: 10, outputTokens: 40,
      });

      const rerun = await fetch(url + "/api/codex/sessions", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "rerun", rerunRunId: run.runId, prdPaths: [prdDir] }),
      });
      const { session } = await rerun.json() as { session: { sessionId: string } };
      await new Promise(r => setTimeout(r, 100));
      expect(loadRunFile(run.runDir).rounds[0]?.metrics?.tokenUsage?.totalTokens).toBe(200);
      nextRound({ runsDir, runId: run.runId, commit: "def" });
      await fetch(url + "/api/codex/sessions/" + session.sessionId + "/message", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: "继续" }),
      });
      await vi.waitFor(() => {
        expect(loadRunFile(run.runDir).rounds.map(r => r.metrics?.tokenUsage?.totalTokens)).toEqual([200, 400]);
      });
    } finally {
      await srv.close();
    }
  });

  it("keeps a passing R1 as context while R2 has no results of its own", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "previous-conclusion" });
    const runsDir = join(repo, "selftest", "runs");
    const { runId, runDir } = startRun({
      runsDir, slug: "retake", branch: "main", commit: "aaa1111", env: "test",
    });
    writeFileSync(join(runDir, "charter.md"), apiCharter);
    writeFileSync(join(runDir, "evidence", "R1", "list.json"), '{"total":2}');
    writeFileSync(join(runDir, "report-R1.md"), [
      "# R1", "- 结论：可提测", "", "## 1. 覆盖矩阵",
      "| 用例 | 结果 | 检查要点 | 证据 |",
      "| --- | --- | --- | --- |",
      "| API-01 | 通过 | 共两项 | [列表](evidence/R1/list.json) |",
    ].join("\n"));
    nextRound({ runsDir, runId, commit: "bbb2222" });
    const srv = createUiServer({ cwd: repo });
    const { url } = await srv.start(0);
    try {
      const list = await (await fetch(`${url}/api/runs`)).json() as { runs: unknown[] };
      const detail = await (await fetch(`${url}/api/runs/${runId}?round=R2`)).json();
      for (const view of [list.runs[0], detail]) {
        expect(view).toMatchObject({
          latestConclusion: "待判定",
          recommendation: "pending",
          latestConclusionDetail: expect.not.stringContaining("可提测"),
          executionStatus: "R2 执行中",
          previousConclusion: "上轮 R1：可提测",
        });
      }
    } finally {
      await srv.close();
    }
  });

  it("copies the current suggestion when an amendment arrives after opening the share preview", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "share-amendment" });
    const runsDir = join(repo, "selftest", "runs");
    const { runId } = startRun({
      runsDir, slug: "share", branch: "main", commit: "aaa1111", env: "test",
    });
    const srv = createUiServer({ cwd: repo });
    const { url } = await srv.start(0);
    const base = `${url}/api/runs/${runId}/rounds/R1/export`;
    try {
      const preview = await fetch(`${base}/preview`);
      expect(await preview.json()).toMatchObject({ overview: { recommendation: "pending" } });
      addRoundAmendment({
        runsDir, runId, round: "R1", conclusion: "不建议提测", note: "验收入口不可用",
      });
      const copy = await fetch(`${base}/overview`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "text" }),
      });
      expect(copy.status).toBe(200);
      const result = await copy.json() as { textSummary: string };
      expect(result.textSummary).toContain("结论：不建议提测");
      expect(result.textSummary).not.toContain("验收入口不可用");
      const current = await (await fetch(`${base}/preview`)).json();
      expect(current).toMatchObject({ overview: { textSummary: result.textSummary } });
      expect(JSON.stringify(current)).not.toContain("验收入口不可用");
    } finally {
      await srv.close();
    }
  });

  it("reports in-progress R2 status instead of 待执行 and detects non-standard do-not-release phrasing & defect fallback", async () => {
    const repo = mkdtempSync(join(tmpdir(), "selftest-status-bug-"));
    tempDirs.push(repo);

    runInit({ cwd: repo, projectName: "status-demo", force: true });
    const runsDir = join(repo, "selftest", "runs");
    const r1 = startRun({
      runsDir,
      slug: "video-bug",
      title: "视频缺陷回归",
      branch: "feature/video",
      commit: "aaa1111",
      env: "test",
    });
    writeFileSync(
      join(r1.runDir, "report-R1.md"),
      "# 自测报告 · R1\n\n## 1. 结论摘要\n\n**不建议凭本轮结果提测。**\n",
    );

    // Start R2 (open, no report-R2.md yet)
    nextRound({
      runsDir,
      runId: r1.runId,
      commit: "bbb2222",
    });

    const srv = createUiServer({ cwd: repo });
    const { url } = await srv.start(0);
    try {
      const whileRunning = (await (await fetch(`${url}/api/runs`)).json()) as {
        runs: Array<{ latestConclusion: string; executionStatus: string; previousConclusion: string }>;
      };
      expect(whileRunning.runs[0]?.latestConclusion).toBe("待判定");
      expect(whileRunning.runs[0]?.executionStatus).toBe("R2 执行中");
      expect(whileRunning.runs[0]?.previousConclusion).toBe("上轮 R1：不建议提测");

      // Write report-R2.md using "暂不建议...放行" (no literal "提测")
      writeFileSync(
        join(r1.runDir, "report-R2.md"),
        "# 自测报告 · R2\n\n## 1. 结论摘要\n\n**暂不建议以本轮作为完整验收放行依据。** 发现 BUG-01。\n\n## 2. 待处理问题\n\n### BUG-01：长 ID 丢精度\n- **状态/影响**：复现\n",
      );
      const afterR2 = (await (await fetch(`${url}/api/runs`)).json()) as {
        runs: Array<{ latestConclusion: string }>;
      };
      expect(afterR2.runs[0]?.latestConclusion).toBe("不建议提测");

      // A card with no clear severity, result or manual verdict cannot determine readiness.
      writeFileSync(
        join(r1.runDir, "report-R2.md"),
        "# 自测报告 · R2\n\n## 1. 结论摘要\n\n执行了 10 项测试。\n\n## 2. 待处理问题\n\n### BUG-01：长 ID 丢精度\n- **状态/影响**：复现\n",
      );
      const fallbackRes = (await (await fetch(`${url}/api/runs`)).json()) as {
        runs: Array<{ latestConclusion: string }>;
      };
      expect(fallbackRes.runs[0]?.latestConclusion).toBe("待判定");
    } finally {
      await srv.close();
    }
  });
});
