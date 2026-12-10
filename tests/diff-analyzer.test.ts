import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { analyzeDiff } from "../src/core/diff-analyzer.js";
import { getDiffFiles } from "../src/core/git.js";
import { ConfigSchema } from "../src/core/schemas.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const baseConfig = ConfigSchema.parse({
  project: { name: "demo" },
  env: { frontend_base_url: "http://localhost:3000" },
});

describe("analyzeDiff", () => {
  it("classifies pure backend service logic without escalation", () => {
    const res = analyzeDiff(
      [{ status: "M", path: "src/main/java/com/acme/service/OrderPriceService.java" }],
      baseConfig,
    );
    expect(res.changeType).toBe("pure-backend");
    expect(res.conservativeEscalation).toBe(false);
    expect(res.defaultEntry).toBe("unit-tests");
    expect(res.recommendedCapabilities.ui).toBe(false);
  });

  it("triggers conservative escalation when DTO/VO/Enum/Controller/Permission touched", () => {
    const res = analyzeDiff(
      [
        { status: "M", path: "src/main/java/com/acme/dto/OrderResponseDTO.java" },
        { status: "M", path: "src/main/java/com/acme/service/OrderService.java" },
      ],
      baseConfig,
    );
    expect(res.changeType).toBe("api-change");
    expect(res.conservativeEscalation).toBe(true);
    expect(res.escalationMatchedFiles).toEqual([
      "src/main/java/com/acme/dto/OrderResponseDTO.java",
    ]);
    expect(res.recommendedCapabilities.api).toBe(true);
    expect(res.recommendedCapabilities.ui).toBe(true);
  });

  it("classifies pure frontend changes", () => {
    const res = analyzeDiff(
      [{ status: "M", path: "web/src/pages/OrderDetail.tsx" }],
      baseConfig,
    );
    expect(res.changeType).toBe("pure-frontend");
    expect(res.defaultEntry).toBe("browser");
    expect(res.recommendedCapabilities.ui).toBe(true);
    expect(res.recommendedCapabilities.api).toBe(false);
  });

  it("classifies fullstack changes and detects DB mapper hints", () => {
    const res = analyzeDiff(
      [
        { status: "M", path: "src/main/java/com/acme/mapper/OrderMapper.java" },
        { status: "M", path: "web/src/pages/OrderList.vue" },
      ],
      baseConfig,
    );
    expect(res.changeType).toBe("fullstack");
    expect(res.defaultEntry).toBe("api-tests");
    expect(res.recommendedCapabilities.api).toBe(true);
    expect(res.recommendedCapabilities.db).toBe(true);
    expect(res.recommendedCapabilities.ui).toBe(true);
  });

  it("preserves full file paths on unstaged git status --porcelain lines", () => {
    const repo = mkdtempSync(join(tmpdir(), "selftest-git-test-"));
    tempDirs.push(repo);

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Dev"], { cwd: repo });
    mkdirSync(join(repo, "src/main/java/com/acme/controller"), { recursive: true });
    writeFileSync(
      join(repo, "src/main/java/com/acme/controller/OrderController.java"),
      "class OrderController {}\n",
    );
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    // Unstaged modification produces leading-space line " M src/main/..."
    writeFileSync(
      join(repo, "src/main/java/com/acme/controller/OrderController.java"),
      "class OrderController { void submit() {} }\n",
    );

    const files = getDiffFiles(repo, "main");
    expect(files.map((f) => f.path)).toEqual([
      "src/main/java/com/acme/controller/OrderController.java",
    ]);
  });
});
