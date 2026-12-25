import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
