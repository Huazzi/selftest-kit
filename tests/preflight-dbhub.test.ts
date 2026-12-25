import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import {
  extractDbhubConfigPathFromToml,
  extractDbhubSourceIds,
  runPreflight,
} from "../src/commands/preflight.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-preflight-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("user-level DBHub preflight and lightweight init", () => {
  it("init creates only config.yaml without per-project dbhub.toml or .env.local", () => {
    const repo = makeTempDir();
    const res = runInit({ cwd: repo, projectName: "order-svc" });
    expect(existsSync(join(res.workspaceRoot, "config.yaml"))).toBe(true);
    expect(existsSync(join(res.workspaceRoot, "dbhub.toml"))).toBe(false);
    expect(existsSync(join(res.workspaceRoot, ".env.local"))).toBe(false);
  });

  it("extracts --config path and source_ids cleanly without exposing DSN", () => {
    const section = `
command = "npx"
args = ["-y", "@bytebase/dbhub", "--transport", "stdio", "--config", "/Users/dev/.config/dbhub/dbhub.toml"]
`;
    expect(extractDbhubConfigPathFromToml(section)).toBe(
      "/Users/dev/.config/dbhub/dbhub.toml",
    );

    const dbhubToml = `
[[sources]]
id = "order_test_ro"
dsn = "mysql://ro:TopSecretPwd@10.0.0.2:3306/order_test"

[[sources]]
id = "prod_ro"
dsn = "mysql://ro:OtherSecret@10.0.0.9:3306/prod"

[[tools]]
name = "execute_sql"
source = "order_test_ro"
`;
    expect(extractDbhubSourceIds(dbhubToml)).toEqual([
      "order_test_ro",
      "prod_ro",
    ]);
  });

  it("fails with guidance when Codex has no [mcp_servers.dbhub] configured", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "order-svc" });

    const res = await runPreflight({
      cwd: repo,
      capabilities: ["db"],
      skipHttp: true,
      codexConfigPaths: [join(repo, "nonexistent-codex.toml")],
    });

    expect(res.ok).toBe(false);
    expect(res.checks.find(c=>c.name==="db.readiness")?.detail).toContain("db.codex_mcp_configured");
    const dbCheck = res.checks.find((c) => c.name === "db.codex_mcp_configured");
    expect(dbCheck?.ok).toBe(false);
    expect(dbCheck?.detail).toContain("selftest mcp render --db");
  });

  it("passes when user-level dbhub.toml has matching source_id and fails when source_id mismatches without leaking DSN", async () => {
    const repo = makeTempDir();
    const userDir = makeTempDir();
    const userDbhubToml = join(userDir, "dbhub.toml");
    const codexToml = join(userDir, "config.toml");

    writeFileSync(
      userDbhubToml,
      `[[sources]]
id = "order_test_ro"
dsn = "mysql://ro:NeverLeakThisPassword@10.0.0.2:3306/order_test"

[[sources]]
id = "billing_test_ro"
dsn = "mysql://ro:NeverLeakThisEither@10.0.0.3:3306/billing_test"
`,
      "utf8",
    );

    writeFileSync(
      codexToml,
      `[mcp_servers.dbhub]
command = "npx"
args = ["-y", "@bytebase/dbhub", "--transport", "stdio", "--config", "${userDbhubToml}"]
`,
      "utf8",
    );

    mkdirSync(join(repo, "selftest"), { recursive: true });
    writeFileSync(
      join(repo, "selftest", "config.yaml"),
      `version: 1
project:
  name: order-svc
env:
  name: test-01
  frontend_base_url: http://localhost:3000
database:
  enabled: true
  source_id: order_test_ro
`,
      "utf8",
    );

    const passRes = await runPreflight({
      cwd: repo,
      capabilities: ["db"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(passRes.ok).toBe(true);
    expect(
      passRes.checks.find((c) => c.name === "db.source_id_exists")?.ok,
    ).toBe(true);

    // Now misconfigure source_id -> should fail cleanly and never expose any password
    writeFileSync(
      join(repo, "selftest", "config.yaml"),
      `version: 1
project:
  name: order-svc
env:
  name: test-01
  frontend_base_url: http://localhost:3000
database:
  enabled: true
  source_id: wrong_source_id
`,
      "utf8",
    );

    const failRes = await runPreflight({
      cwd: repo,
      capabilities: ["db"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(failRes.ok).toBe(false);
    const serialized = JSON.stringify(failRes);
    expect(serialized).toContain("order_test_ro");
    expect(serialized).toContain("billing_test_ro");
    expect(serialized).not.toContain("NeverLeakThisPassword");
    expect(serialized).not.toContain("NeverLeakThisEither");
  });

  it("splits agent-browser install guidance based on whether local Chrome is detected", async () => {
    const repo = makeTempDir();
    runInit({ cwd: repo, projectName: "order-svc" });

    // Case 1: missing agent-browser + local Chrome detected -> only suggest `npm install -g agent-browser`
    const withChrome = await runPreflight({
      cwd: repo,
      capabilities: ["ui"],
      driverOverride: "agent-browser",
      skipHttp: true,
      hasAgentBrowserOverride: false,
      localChromeOverride: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    });
    expect(withChrome.ok).toBe(false);
    const checkWithChrome = withChrome.checks.find(
      (c) => c.name === "ui.driver.agent-browser",
    );
    expect(checkWithChrome?.detail).toContain("npm install -g agent-browser");
    expect(checkWithChrome?.detail).not.toContain("agent-browser install");

    // Case 2: missing agent-browser + no local Chrome -> suggest `npm install -g agent-browser && agent-browser install`
    const withoutChrome = await runPreflight({
      cwd: repo,
      capabilities: ["ui"],
      driverOverride: "agent-browser",
      skipHttp: true,
      hasAgentBrowserOverride: false,
      localChromeOverride: null,
    });
    expect(withoutChrome.ok).toBe(false);
    const checkWithoutChrome = withoutChrome.checks.find(
      (c) => c.name === "ui.driver.agent-browser",
    );
    expect(checkWithoutChrome?.detail).toContain(
      "npm install -g agent-browser && agent-browser install",
    );

    // Case 3: agent-browser installed + local Chrome detected -> pass
    const ready = await runPreflight({
      cwd: repo,
      capabilities: ["ui"],
      driverOverride: "agent-browser",
      skipHttp: true,
      hasAgentBrowserOverride: true,
      localChromeOverride: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    expect(ready.ok).toBe(true);
  });

  it("supports custom DBHub MCP alias (explicit config and auto-discovery) and Playwright MCP alias", async () => {
    const repo = makeTempDir();
    const userDir = makeTempDir();
    const userDbhubToml = join(userDir, "dbhub.toml");
    const codexToml = join(userDir, "config.toml");

    writeFileSync(
      userDbhubToml,
      `[[sources]]
id = "precision_test"
dsn = "mysql://ro:Secret@127.0.0.1:3306/precision"
`,
      "utf8",
    );

    writeFileSync(
      codexToml,
      `[mcp_servers.chaoxing_db]
command = "npx"
args = ["-y", "@bytebase/dbhub", "--transport", "stdio", "--config", "${userDbhubToml}"]

[mcp_servers.pw_local]
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--headless"]
`,
      "utf8",
    );

    // 1) Default mcp_server="dbhub" auto-discovers chaoxing_db and validates source_id
    mkdirSync(join(repo, "selftest"), { recursive: true });
    writeFileSync(
      join(repo, "selftest", "config.yaml"),
      `version: 1
project:
  name: precision-teaching
env:
  name: precision-test
  frontend_base_url: https://test-xzt.cxlowcode.com
database:
  enabled: true
  source_id: precision_test
browser:
  enabled: true
  driver: playwright-mcp
`,
      "utf8",
    );

    const autoRes = await runPreflight({
      cwd: repo,
      capabilities: ["db", "ui"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(autoRes.ok).toBe(true);
    const autoDb = autoRes.checks.find(
      (c) => c.name === "db.codex_mcp_configured",
    );
    expect(autoDb?.warning).toBe(true);
    expect(autoDb?.detail).toContain("chaoxing_db");
    expect(
      autoRes.checks.find((c) => c.name === "db.source_id_exists")?.ok,
    ).toBe(true);
    expect(
      autoRes.checks.find((c) => c.name === "ui.driver.playwright-mcp")?.ok,
    ).toBe(true);

    // 2) Explicit database.mcp_server: chaoxing_db and browser.mcp_server: pw_local pass with no warning
    writeFileSync(
      join(repo, "selftest", "config.yaml"),
      `version: 1
project:
  name: precision-teaching
env:
  name: precision-test
  frontend_base_url: https://test-xzt.cxlowcode.com
database:
  enabled: true
  mcp_server: chaoxing_db
  source_id: precision_test
browser:
  enabled: true
  driver: playwright-mcp
  mcp_server: pw_local
`,
      "utf8",
    );

    const explicitRes = await runPreflight({
      cwd: repo,
      capabilities: ["db", "ui"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(explicitRes.ok).toBe(true);
    expect(
      explicitRes.checks.find((c) => c.name === "db.codex_mcp_configured")
        ?.warning,
    ).toBeUndefined();
    expect(
      explicitRes.checks.find((c) => c.name === "ui.driver.playwright-mcp")
        ?.warning,
    ).toBeUndefined();
  });
});
