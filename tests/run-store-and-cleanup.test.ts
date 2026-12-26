import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupGenCommand, cleanupMarkCleanedCommand } from "../src/commands/cleanup.js";
import { reportRenderCommand } from "../src/commands/report.js";
import { planCleanup } from "../src/core/cleanup-planner.js";
import {
  addRecord,
  addUnregistered,
  compareRounds,
  loadRunFile,
  nextRound,
  startRun,
  updateRoundMetrics,
} from "../src/core/run-store.js";
import { createUiServer } from "../src/ui-server/server.js";

const tempDirs: string[] = [];

function makeTempRunsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-kit-test-"));
  tempDirs.push(dir);
  return join(dir, "runs");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("run-store and cleanup-planner", () => {
  // Synthetic version of the student-list ledger. A group was created for a job
  // and its members depend on the group. The extra table is safe in isolation.
  function studentLedger() {
    const runsDir = makeTempRunsDir();
    const { runDir, runId } = startRun({
      runsDir, slug: "student-list", branch: "test", commit: "test", env: "test",
    });
    for (const [table, parent] of [
      ["jobs", null], ["groups", "jobs:1"], ["members", "groups:1"], ["notes", null],
    ] as const) {
      addRecord(runsDir, runId, {
        round: "R1", case: "SC-01", createdBy: "fixture", table, parent, id: "1", marker: null,
      });
    }
    const cwd = dirname(runsDir);
    const configPath = join(cwd, "config.yaml");
    const setOrder = (...order: string[]) => writeFileSync(configPath, JSON.stringify({
      project: { name: "fixture", workspace_root: cwd, repo_mode: "none" },
      database: { cleanup_table_order: order },
    }));
    setOrder();
    return { runDir, setOrder, params: { cwd, configPath, runId, round: "R1" } };
  }

  it("distinguishes no script from real cleanup risk before generation, including outstanding writes", () => {
    const { runDir, setOrder, params } = studentLedger();
    expect(reportRenderCommand(params).reportMarkdown).not.toContain("禁止执行清理");
    setOrder("jobs", "groups");
    const conflict = reportRenderCommand(params).reportMarkdown;
    expect(conflict.split("## 1.")[0]).toMatch(/依赖.*禁止执行清理/);
    setOrder();
    addUnregistered(dirname(runDir), params.runId, {
      round: "R1", table: "jobs", case: "SC-01", createdBy: "API", reason: "归属不明",
      write: { startedAt: new Date().toISOString() },
    });
    const blocked = reportRenderCommand(params);
    expect(blocked.reportMarkdown.split("## 1.")[0]).toMatch(/1 项未核销.*1 项未决写入.*禁止执行清理/);
    expect(blocked.detailsMarkdown).toContain("归属不明");
    expect(blocked.reportMarkdown).not.toMatch(/\]\(cleanup-R1.sql\)/);
  });

  it("replaces the entire script with a diagnostic when table order creates an indirect cycle", () => {
    const { runDir, setOrder, params } = studentLedger();
    const path = cleanupGenCommand(params).sqlFilePath;
    expect(readFileSync(path, "utf8")).toContain("DELETE FROM notes");
    setOrder("jobs", "members", "groups");
    expect(() => cleanupMarkCleanedCommand(params)).toThrow(/cleanup_table_order/);
    const { plan } = cleanupGenCommand(params);
    expect(plan).toMatchObject({ blocked: true, groups: [], totalRows: 0 });
    expect(plan.sql).toMatch(/^-- BLOCKED/);
    expect(plan.sql.trim().split("\n").every(line => line.startsWith("-- "))).toBe(true);
    for (const name of ["jobs", "groups", "members", "parent", "cleanup_table_order"]) {
      expect(plan.sql).toContain(name);
    }
    expect(plan.sql).not.toMatch(/DELETE FROM|BEGIN;|notes/);
    expect(readFileSync(path, "utf8")).toBe(plan.sql);
    expect(loadRunFile(runDir).rounds[0]?.cleanup.sqlFile).toBeNull();
    const report = reportRenderCommand(params).reportMarkdown;
    expect(report).toContain("禁止执行清理");
    expect(report).toContain("cleanup_table_order");
    expect(report).not.toContain("mark-cleaned");

    setOrder("members", "outside", "groups", "jobs");
    expect(() => cleanupMarkCleanedCommand(params)).toThrow(/blocked/i);
    expect(cleanupGenCommand(params).plan.groups.map(g => g.table)).toEqual(["members", "groups", "jobs", "notes"]);
    expect(cleanupMarkCleanedCommand(params).status).toBe("cleaned");
  });

  it("blocks direct configuration conflicts and cycles entirely inside ledger parents", () => {
    const { runDir } = studentLedger();
    const run = loadRunFile(runDir);
    expect(planCleanup(run, "R1", ["jobs", "groups"]).blocked).toBe(true);
    run.records.find(r => r.table === "jobs")!.parent = "members:1";
    expect(planCleanup(run, "R1")).toMatchObject({ blocked: true, groups: [] });
  });

  it("keeps legacy scripts with a cycle warning out of the UI clipboard and mark-cleaned flow", async () => {
    const { params } = studentLedger();
    const path = cleanupGenCommand(params).sqlFilePath;
    const legacy = "-- WARNING: Detected circular table dependency among [jobs, members, groups]; verify deletion order manually before executing.\nDELETE FROM jobs WHERE id IN (1);\n";
    writeFileSync(path, legacy);
    expect(() => cleanupMarkCleanedCommand(params)).toThrow(/blocked/i);
    expect(reportRenderCommand(params).reportMarkdown).toContain("禁止执行清理");
    const server = createUiServer(params);
    const { url } = await server.start(0);
    try {
      const response = await fetch(`${url}/api/runs/${params.runId}?round=R1`);
      const detail = await response.json() as { cleanupSql: string };
      expect(detail.cleanupSql).toMatch(/^-- BLOCKED/);
      expect(detail.cleanupSql).not.toContain("DELETE FROM");
      const attachment = await fetch(`${url}/api/runs/${params.runId}/file?path=cleanup-R1.sql`);
      const preview = await attachment.text();
      expect(preview).toMatch(/^-- BLOCKED/);
      expect(preview).not.toContain("DELETE FROM");
      expect(readFileSync(path, "utf8")).toBe(legacy);
    } finally {
      await server.close();
    }
  });

  it("manages multi-round runs, A/B metrics comparison, and child-first cleanup SQL", () => {
    const runsDir = makeTempRunsDir();
    const fixedNow = new Date("2026-12-09T10:30:00Z");

    const started = startRun({
      runsDir,
      slug: "Order Submit!",
      title: "订单提交",
      branch: "feature/order-submit",
      commit: "a1b2c3d",
      env: "test-01",
      browserDriver: "agent-browser",
      now: fixedNow,
    });

    expect(started.runId).toMatch(/^261209[a-z]{4}$/);
    expect(started.dirName).toBe(`${started.runId}-order-submit`);

    // Register parent, child, and grandchild in R1 (out of order intentionally)
    addRecord(runsDir, started.runId, {
      round: "R1",
      table: "orders",
      id: "10086",
      case: "TC-01",
      createdBy: "api:POST /orders",
      parent: null,
      marker: "name contains runId",
    });
    addRecord(runsDir, started.runId, {
      round: "R1",
      table: "order_items",
      id: "20011",
      case: "TC-01",
      createdBy: "cascade",
      parent: "orders:10086",
      marker: null,
    });
    addRecord(runsDir, started.runId, {
      round: "R1",
      table: "order_item_tags",
      id: "tag-abc-1",
      case: "TC-01",
      createdBy: "cascade",
      parent: "order_items:20011",
      marker: null,
    });
    // Duplicate should be ignored cleanly
    addRecord(runsDir, started.runId, {
      round: "R1",
      table: "orders",
      id: "10086",
      case: "TC-01",
      createdBy: "api:POST /orders",
      parent: null,
      marker: null,
    });

    addUnregistered(runsDir, started.runId, {
      round: "R1",
      table: "audit_logs",
      case: "TC-01",
      createdBy: "api:POST /orders",
      reason: "async worker did not return PK",
    });

    updateRoundMetrics(runsDir, started.runId, "R1", {
      durationSec: 320,
      uiStepsTotal: 20,
      uiStepsFailed: 1,
      authFailures: 0,
      notes: "stable",
    });

    // Open R2 with playwright-mcp for A/B comparison
    const r2 = nextRound({
      runsDir,
      runId: started.runId,
      commit: "a1b2c3d",
      browserDriver: "playwright-mcp",
    });
    expect(r2.round).toBe("R2");

    addRecord(runsDir, started.runId, {
      round: "R2",
      table: "orders",
      id: "10099",
      case: "TC-01",
      createdBy: "api:POST /orders",
      parent: null,
      marker: "R2 order",
    });
    updateRoundMetrics(runsDir, started.runId, "R2", {
      durationSec: 410,
      uiStepsTotal: 20,
      uiStepsFailed: 0,
      authFailures: 0,
      notes: "slower but zero retries",
    });

    const loaded = loadRunFile(started.runDir);
    expect(loaded.rounds[0]?.status).toBe("closed");
    expect(loaded.rounds[1]?.status).toBe("open");

    // Verify cleanup SQL for R1: child-first topological order + strict WHERE id IN + no LIKE + R2 excluded
    const blocked = planCleanup(loaded, "R1");
    expect(blocked.blocked).toBe(true);
    expect(blocked.sql).toContain("[UNREGISTERED] table=audit_logs");
    expect(blocked.sql).not.toContain("DELETE FROM");
    expect(planCleanup(loaded, "R2").blocked).toBe(false);
    loaded.unregistered[0]!.resolution = { at: fixedNow.toISOString(), reason: "verified" };
    const planR1 = planCleanup(loaded, "R1");
    expect(planR1.groups.map((g) => g.table)).toEqual([
      "order_item_tags",
      "order_items",
      "orders",
    ]);
    expect(planR1.totalRows).toBe(3);
    expect(planR1.sql).toContain(
      "DELETE FROM order_item_tags WHERE id IN ('tag-abc-1');",
    );
    expect(planR1.sql).toContain(
      "DELETE FROM order_items WHERE id IN (20011);",
    );
    expect(planR1.sql).toContain("DELETE FROM orders WHERE id IN (10086);");
    expect(planR1.sql).not.toContain("10099");
    expect(planR1.sql).not.toMatch(/DELETE\s+FROM[\s\S]*\bLIKE\b/i);
    expect(planR1.blocked).toBe(false);

    // Verify R1 vs R2 comparison table
    const cmp = compareRounds(loaded, ["R1", "R2"]);
    expect(cmp.rows).toHaveLength(2);
    expect(cmp.rows[0]?.driver).toBe("agent-browser");
    expect(cmp.rows[1]?.driver).toBe("playwright-mcp");
    expect(cmp.markdown).toContain("95.0% (19/20)");
    expect(cmp.markdown).toContain("100.0% (20/20)");
  });

  it("escapes pipe characters in multi-repo commit strings inside compareRounds markdown table", () => {
    const runsDir = makeTempRunsDir();
    const started = startRun({
      runsDir,
      slug: "video-feature",
      title: "讲解视频",
      branch: "backend:feat/a | frontend:feat/b",
      commit: "backend:8719341 | frontend:47726bb",
      env: "test-01",
      browserDriver: "agent-browser",
    });

    const loaded = loadRunFile(started.runDir);
    const cmp = compareRounds(loaded, ["R1"]);
    const dataLine = cmp.markdown
      .split("\n")
      .find((line) => line.startsWith("| R1 |"));
    expect(dataLine).toBeDefined();
    expect(dataLine).toContain("backend:8719341 \\| frontend:47726bb");
    // Unescaped pipe count should match header column count (13 pipes for 12 columns)
    const unescapedPipes = (dataLine ?? "").replaceAll("\\|", "").split("|").length - 1;
    expect(unescapedPipes).toBe(13);
  });
});
