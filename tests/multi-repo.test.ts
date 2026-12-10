import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDispatchAnalyze } from "../src/commands/dispatch.js";
import {
  expectCheckCommand,
  expectConfirmCommand,
  expectProposeCommand,
} from "../src/commands/expect.js";
import { runInit } from "../src/commands/init.js";
import { runStartCommand } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";

const tempDirs: string[] = [];

function initGitRepo(dir: string, branch: string, files: Record<string, string>) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: dir });

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  if (branch !== "main") {
    execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: dir });
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("multi-repo Spring Boot + Vue parent workspace support", () => {
  it("initializes parent workspace with repos and selftest/e2e default, analyzes both diffs, invalidates expectations, and tracks both repo commits", () => {
    const parentDir = mkdtempSync(join(tmpdir(), "selftest-multirepo-"));
    tempDirs.push(parentDir);

    const backendDir = join(parentDir, "backend-springboot");
    const frontendDir = join(parentDir, "frontend-vue");

    initGitRepo(backendDir, "feat/order-api", {
      "src/main/java/com/acme/controller/OrderController.java":
        "class OrderController {}\n",
      "src/main/java/com/acme/dto/OrderDTO.java": "class OrderDTO {}\n",
    });

    initGitRepo(frontendDir, "feat/order-ui", {
      "src/views/OrderDetail.vue": "<template><div>order</div></template>\n",
    });

    // Init in parent directory pointing to both repos
    runInit({
      cwd: parentDir,
      projectName: "order-system",
      backendRepo: "./backend-springboot",
      frontendRepo: "./frontend-vue",
    });

    const loaded = loadConfig(parentDir);
    expect(loaded.config.project.repos?.backend?.path).toBe(
      "./backend-springboot",
    );
    expect(loaded.config.project.repos?.frontend?.path).toBe("./frontend-vue");
    expect(loaded.config.browser.e2e_output_dir).toBe("./selftest/e2e");
    expect(loaded.config.backend.test_output_dir).toBe("src/test/java");

    // 1. Modify only backend DTO -> should trigger api-change + conservative escalation
    writeFileSync(
      join(backendDir, "src/main/java/com/acme/dto/OrderDTO.java"),
      "class OrderDTO { String status; }\n",
    );
    const backendOnly = runDispatchAnalyze({ cwd: parentDir, baseRef: "main" });
    expect(backendOnly.analysis.changeType).toBe("api-change");
    expect(backendOnly.analysis.conservativeEscalation).toBe(true);
    expect(backendOnly.analysis.escalationMatchedFiles).toEqual([
      "backend:src/main/java/com/acme/dto/OrderDTO.java",
    ]);

    // 2. Also modify Vue view -> should classify as fullstack across both repos
    writeFileSync(
      join(frontendDir, "src/views/OrderDetail.vue"),
      "<template><div>order v2</div></template>\n",
    );
    const fullstack = runDispatchAnalyze({ cwd: parentDir, baseRef: "main" });
    expect(fullstack.analysis.changeType).toBe("fullstack");
    expect(fullstack.repos).toHaveLength(2);
    expect(fullstack.branch).toBe(
      "backend:feat/order-api | frontend:feat/order-ui",
    );
    expect(fullstack.analysis.summary.frontendFiles).toEqual([
      "frontend:src/views/OrderDetail.vue",
    ]);

    // 3. Expectations invalidation matches both plain and role-prefixed paths across both repos
    const propFile = join(parentDir, "incoming.yaml");
    writeFileSync(
      propFile,
      `- id: EXP-be-001
  title: Backend DTO field validation
  status: proposed
  source: PRD-1
  scope:
    layers: [api]
  assertions:
    - layer: api
      expect: status=200
  invalidate_on:
    paths:
      - src/main/java/**/OrderDTO.java
- id: EXP-fe-001
  title: Vue order page button
  status: proposed
  source: PRD-1
  scope:
    layers: [ui]
  assertions:
    - layer: ui
      expect: submit visible
  invalidate_on:
    paths:
      - frontend:src/views/OrderDetail.vue
`,
      "utf8",
    );

    expectProposeCommand({
      cwd: parentDir,
      feature: "order",
      filePath: propFile,
    });
    expectConfirmCommand({
      cwd: parentDir,
      id: "EXP-be-001",
      confirmedBy: "dev",
    });
    expectConfirmCommand({
      cwd: parentDir,
      id: "EXP-fe-001",
      confirmedBy: "dev",
    });

    const checkRes = expectCheckCommand({ cwd: parentDir, baseRef: "main" });
    expect(checkRes.newlyInvalidated.map((x) => x.id).sort()).toEqual([
      "EXP-be-001",
      "EXP-fe-001",
    ]);

    // 4. runStartCommand records both repos and repoCommits in run.json
    const started = runStartCommand({
      cwd: parentDir,
      slug: "order-submit",
      title: "订单提交",
    });
    expect(started.runFile.branch).toBe(
      "backend:feat/order-api | frontend:feat/order-ui",
    );
    expect(started.runFile.repos).toHaveLength(2);
    expect(started.runFile.rounds[0]?.repoCommits).toHaveProperty("backend");
    expect(started.runFile.rounds[0]?.repoCommits).toHaveProperty("frontend");
  });
});
