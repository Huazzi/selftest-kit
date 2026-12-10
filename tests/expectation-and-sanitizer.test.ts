import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkExpectations,
  proposeExpectations,
  transitionExpectationStatus,
} from "../src/core/expectation-store.js";
import { sanitizeScan } from "../src/core/sanitizer.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-kit-exp-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("expectation-store guardrails and invalidation", () => {
  it("forces agent proposals to status=proposed, supports human confirm, and invalidates on diff match", () => {
    const dir = makeTempDir();
    const expDir = join(dir, "expectations");
    const proposalFile = join(dir, "incoming.yaml");

    // Attempt to sneak status=confirmed via propose -> must be forcibly downgraded to proposed
    writeFileSync(
      proposalFile,
      `- id: EXP-order-001
  title: Normal user cannot submit order
  status: confirmed
  source: PRD-123 §4.2
  confirmed_by: sneaky-agent
  scope:
    layers: [api, db]
    api: POST /orders/{id}/submit
    roles: [normal_user]
  assertions:
    - layer: api
      expect: http_status=403
  invalidate_on:
    paths:
      - src/main/java/**/OrderController.java
    requirement_version: PRD-123 v3
`,
      "utf8",
    );

    const proposed = proposeExpectations({
      expectationsDir: expDir,
      feature: "order-submit",
      incomingYamlPath: proposalFile,
    });
    expect(proposed.addedIds).toEqual(["EXP-order-001"]);

    // Before human confirmation, should show up as pending proposed (not reusable confirmed)
    const check1 = checkExpectations({
      expectationsDir: expDir,
      diffPaths: [],
    });
    expect(check1.reusableConfirmed).toHaveLength(0);
    expect(check1.proposedPending).toHaveLength(1);

    // Human confirms
    const confirmed = transitionExpectationStatus({
      expectationsDir: expDir,
      id: "EXP-order-001",
      targetStatus: "confirmed",
      confirmedBy: "zhangsan",
      source: "PRD-123 §4.2",
    });
    expect(confirmed.item.status).toBe("confirmed");
    expect(confirmed.item.confirmed_by).toBe("zhangsan");

    // Attempting to overwrite confirmed expectation via propose must throw
    expect(() =>
      proposeExpectations({
        expectationsDir: expDir,
        feature: "order-submit",
        incomingYamlPath: proposalFile,
      }),
    ).toThrow(/Refused to overwrite confirmed expectation/);

    // Unrelated diff keeps expectation confirmed
    const check2 = checkExpectations({
      expectationsDir: expDir,
      diffPaths: ["src/main/java/com/acme/OtherService.java"],
      requirementVersion: "PRD-123 v3",
    });
    expect(check2.reusableConfirmed).toHaveLength(1);
    expect(check2.newlyInvalidated).toHaveLength(0);

    // Matching diff triggers invalidation -> needs_review
    const check3 = checkExpectations({
      expectationsDir: expDir,
      diffPaths: ["src/main/java/com/acme/OrderController.java"],
      requirementVersion: "PRD-123 v3",
    });
    expect(check3.reusableConfirmed).toHaveLength(0);
    expect(check3.newlyInvalidated).toHaveLength(1);
    expect(check3.newlyInvalidated[0]?.id).toBe("EXP-order-001");
  });
});

describe("evidence sanitizer", () => {
  it("flags leaked tokens/DSN passwords and passes clean reports", () => {
    const dir = makeTempDir();
    const cleanFile = join(dir, "report-clean.md");
    const dirtyFile = join(dir, "report-dirty.md");

    writeFileSync(
      cleanFile,
      "# Report\nAuthorization: Bearer ***REDACTED***\nDSN: ${SELFTEST_DB_DSN}\n",
      "utf8",
    );
    expect(sanitizeScan(cleanFile).clean).toBe(true);

    writeFileSync(
      dirtyFile,
      [
        "Authorization: Bearer abcdef1234567890secretToken",
        "dsn = mysql://ro_user:SuperSecret123@10.0.0.5:3306/testdb",
      ].join("\n"),
      "utf8",
    );
    const dirtyReport = sanitizeScan(dirtyFile);
    expect(dirtyReport.clean).toBe(false);
    expect(dirtyReport.findings.map((f) => f.rule)).toEqual([
      "bearer-token",
      "db-dsn-password",
    ]);
  });
});
