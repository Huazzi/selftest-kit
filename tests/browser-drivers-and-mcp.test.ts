import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { setEgoProfileCommand } from "../src/commands/config.js";
import { renderCodexMcpConfig } from "../src/commands/mcp.js";
import { runPreflight } from "../src/commands/preflight.js";
import {
  compareRounds,
  loadRunFile,
  nextRound,
  startRun,
  updateRoundMetrics,
} from "../src/core/run-store.js";

const tempDirs: string[] = [];

function makeTempProject(configYaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-browser-upg-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "selftest", "runs"), { recursive: true });
  writeFileSync(join(dir, "selftest", "config.yaml"), configYaml, "utf8");
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Playwright MCP headless-by-default rendering & preflight warning", () => {
  it("renders --headless, --isolated, --browser, and --viewport-size by default and respects overrides", () => {
    const dir = makeTempProject(`# user comment should stay intact
version: 1
project:
  name: demo
  workspace_root: ./selftest
env:
  name: test-01
  frontend_base_url: http://localhost:3000
browser:
  enabled: true
  driver: playwright-mcp
  mcp_server: pw_custom
`);

    const defaultRes = renderCodexMcpConfig({
      cwd: dir,
      includePlaywright: true,
    });
    expect(defaultRes.includedServers).toEqual(["pw_custom"]);
    expect(defaultRes.playwrightArgs).toEqual([
      "-y",
      "@playwright/mcp@latest",
      "--headless",
      "--isolated",
      "--browser=chromium",
      "--viewport-size=1280x800",
    ]);
    expect(defaultRes.toml).toContain("[mcp_servers.pw_custom]");
    expect(defaultRes.toml).toContain('"--headless"');
    expect(defaultRes.toml).toContain('"--isolated"');

    // Override to headed + custom storage-state + custom viewport
    const headedRes = renderCodexMcpConfig({
      cwd: dir,
      includePlaywright: true,
      headless: false,
      isolated: false,
      browserEngine: "chrome",
      viewportSize: "1440x900",
      storageState: "./selftest/auth/admin.json",
    });
    expect(headedRes.playwrightArgs).not.toContain("--headless");
    expect(headedRes.playwrightArgs).not.toContain("--isolated");
    expect(headedRes.playwrightArgs).toContain("--browser=chrome");
    expect(headedRes.playwrightArgs).toContain("--viewport-size=1440x900");
    expect(headedRes.playwrightArgs).toContain(
      `--storage-state=${join(dir, "selftest", "auth", "admin.json")}`,
    );

    // Invalid viewport fails with exitCode 2
    expect(() =>
      renderCodexMcpConfig({
        cwd: dir,
        includePlaywright: true,
        viewportSize: "invalid",
      }),
    ).toThrow(/Invalid --viewport/);
  });

  it("blocks in preflight on bidirectional headless mismatch unless --allow-headed-mismatch is explicitly passed", async () => {
    const dir = makeTempProject(`version: 1
project:
  name: demo
  workspace_root: ./selftest
env:
  name: test-01
  frontend_base_url: http://localhost:3000
browser:
  enabled: true
  driver: playwright-mcp
`);

    const codexToml = join(dir, "codex-config.toml");

    // Case 1: config.yaml headless=true (default) but config.toml lacks --headless -> FAIL-CLOSED block
    writeFileSync(
      codexToml,
      `[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--browser", "chrome"]
`,
      "utf8",
    );
    const resBlocked = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(resBlocked.ok).toBe(false);
    const headlessCheck1 = resBlocked.checks.find(
      (c) => c.name === "ui.driver.playwright-mcp.headless",
    );
    expect(headlessCheck1?.ok).toBe(false);
    expect(headlessCheck1?.detail).toContain(codexToml);
    expect(headlessCheck1?.detail).toContain("--headless");
    expect(headlessCheck1?.detail).toContain("重启 Codex");

    // Case 2: explicit exception via allowHeadedMismatch -> passes with warning
    const resBypass = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      allowHeadedMismatch: true,
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(resBypass.ok).toBe(true);
    const headlessCheckBypass = resBypass.checks.find(
      (c) => c.name === "ui.driver.playwright-mcp.headless",
    );
    expect(headlessCheckBypass?.ok).toBe(true);
    expect(headlessCheckBypass?.warning).toBe(true);

    // Case 3: with --headless -> ok: true, no warning
    writeFileSync(
      codexToml,
      `[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--browser", "chrome", "--headless"]
`,
      "utf8",
    );
    const resClean = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(resClean.ok).toBe(true);
    const headlessCheck2 = resClean.checks.find(
      (c) => c.name === "ui.driver.playwright-mcp.headless",
    );
    expect(headlessCheck2?.ok).toBe(true);
    expect(headlessCheck2?.warning).toBeUndefined();

    // Case 4: reverse mismatch (config.yaml headless=false, but config.toml still has --headless) -> FAIL-CLOSED block
    const dirHeaded = makeTempProject(`version: 1
project:
  name: demo
  workspace_root: ./selftest
env:
  name: test-01
  frontend_base_url: http://localhost:3000
browser:
  enabled: true
  driver: playwright-mcp
  playwright_mcp:
    headless: false
`);
    const resReverseBlocked = await runPreflight({
      cwd: dirHeaded,
      capabilities: ["ui"],
      skipHttp: true,
      codexConfigPaths: [codexToml],
    });
    expect(resReverseBlocked.ok).toBe(false);
    const headlessCheckReverse = resReverseBlocked.checks.find(
      (c) => c.name === "ui.driver.playwright-mcp.headless",
    );
    expect(headlessCheckReverse?.ok).toBe(false);
    expect(headlessCheckReverse?.detail).toContain('移除 "--headless"');
  });
});

describe("ego-browser driver preflight, profile setter, and 3-driver comparison", () => {
  it("supports configuring ego profile via CLI while preserving YAML comments and validates per-driver roles", async () => {
    const dir = makeTempProject(`# Keep this project comment
version: 1
project:
  name: demo
  workspace_root: ./selftest
env:
  name: test-01
  frontend_base_url: http://localhost:3000
browser:
  enabled: true
  driver: ego-browser
  ego:
    profile_id: ""
  roles:
    admin:
      verify_url: /dashboard
`);

    // 1. Without profile specified -> fails with clear hint
    const resMissing = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      skipHttp: true,
      hasEgoBrowserOverride: true,
    });
    expect(resMissing.ok).toBe(false);
    expect(
      resMissing.checks.find((c) => c.name === "ui.driver.ego-browser.profile")
        ?.ok,
    ).toBe(false);

    // 2. Passing --ego-profile override -> passes immediately
    const resOverride = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      roles: ["admin"],
      egoProfileOverride: "qa-ego-profile",
      skipHttp: true,
      hasEgoBrowserOverride: true,
    });
    expect(resOverride.ok).toBe(true);
    expect(
      resOverride.checks.find((c) => c.name === "ui.auth.admin")?.detail,
    ).toContain("qa-ego-profile");

    // 3. Agent sets profile into config.yaml -> preserves comments and preflight passes without override
    const setRes = setEgoProfileCommand({
      cwd: dir,
      profileId: "my-test-profile",
      setDriver: true,
    });
    expect(setRes.profileId).toBe("my-test-profile");
    const updatedYaml = readFileSync(join(dir, "selftest", "config.yaml"), "utf8");
    expect(updatedYaml).toContain("# Keep this project comment");
    expect(updatedYaml).toContain("my-test-profile");

    const resAfterSet = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      roles: ["admin"],
      skipHttp: true,
      hasEgoBrowserOverride: true,
    });
    expect(resAfterSet.ok).toBe(true);

    // 4. Role without state_file still fails under agent-browser (driver-specific validation)
    const resAgentBrowser = await runPreflight({
      cwd: dir,
      capabilities: ["ui"],
      roles: ["admin"],
      driverOverride: "agent-browser",
      skipHttp: true,
      hasAgentBrowserOverride: true,
      localChromeOverride: "/Applications/Google Chrome.app",
    });
    expect(resAgentBrowser.ok).toBe(false);
    expect(
      resAgentBrowser.checks.find((c) => c.name === "ui.auth.admin")?.detail,
    ).toContain("has no state_file configured");
  });

  it("supports 3-driver round comparison (agent-browser vs playwright-mcp vs ego-browser)", () => {
    const dir = makeTempProject(`version: 1
project:
  name: demo
  workspace_root: ./selftest
env:
  name: test-01
  frontend_base_url: http://localhost:3000
`);
    const runsDir = join(dir, "selftest", "runs");

    const started = startRun({
      runsDir,
      slug: "driver-bakeoff",
      branch: "feature/ui",
      commit: "abc1234",
      env: "test-01",
      browserDriver: "agent-browser",
    });
    updateRoundMetrics(runsDir, started.runId, "R1", {
      durationSec: 210,
      uiStepsTotal: 10,
      uiStepsFailed: 1,
      authFailures: 0,
      notes: "fast headless cli",
    });

    nextRound({
      runsDir,
      runId: started.runId,
      commit: "abc1234",
      browserDriver: "playwright-mcp",
    });
    updateRoundMetrics(runsDir, started.runId, "R2", {
      durationSec: 260,
      uiStepsTotal: 10,
      uiStepsFailed: 0,
      authFailures: 0,
      notes: "headless mcp stable",
    });

    nextRound({
      runsDir,
      runId: started.runId,
      commit: "abc1234",
      browserDriver: "ego-browser",
    });
    updateRoundMetrics(runsDir, started.runId, "R3", {
      durationSec: 195,
      uiStepsTotal: 10,
      uiStepsFailed: 0,
      authFailures: 0,
      notes: "profile login reused seamlessly",
    });

    const loaded = loadRunFile(started.runDir);
    const cmp = compareRounds(loaded, ["R1", "R2", "R3"]);
    expect(cmp.rows.map((r) => r.driver)).toEqual([
      "agent-browser",
      "playwright-mcp",
      "ego-browser",
    ]);
    expect(cmp.markdown).toContain("ego-browser");
    expect(cmp.markdown).toContain("profile login reused seamlessly");
  });
});
