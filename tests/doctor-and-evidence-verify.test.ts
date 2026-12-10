import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { verifyRunEvidence } from "../src/core/evidence-verifier.js";
import { findPackageRoot } from "../src/utils/fs.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-doc-ev-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("verifyRunEvidence", () => {
  it("passes when all local links exist, are non-empty, stay inside runDir, and contain no secrets", () => {
    const runDir = makeTempDir();
    mkdirSync(join(runDir, "evidence", "R1"), { recursive: true });
    writeFileSync(join(runDir, "evidence", "R1", "api.json"), '{"ok":true}\n');
    writeFileSync(join(runDir, "evidence", "R1", "ui.png"), "fake-png-bytes");

    writeFileSync(
      join(runDir, "report-R1.md"),
      `# R1 报告

- 接口证据：[api](evidence/R1/api.json)
- 截图证据：![ui](evidence/R1/ui.png)
- 外部链接不检查：[docs](https://example.com) 和 [anchor](#section)

\`\`\`markdown
[code-block-ignored](evidence/R1/does-not-exist.json)
\`\`\`
`,
      "utf8",
    );

    const res = verifyRunEvidence({ runDir, round: "R1" });
    expect(res.ok).toBe(true);
    expect(res.totalLocalLinks).toBe(2);
    expect(res.validLinks).toEqual([
      "evidence/R1/api.json",
      "evidence/R1/ui.png",
    ]);
    expect(res.missingLinks).toHaveLength(0);
    expect(res.emptyFiles).toHaveLength(0);
    expect(res.escapedPaths).toHaveLength(0);
    expect(res.sanitize.clean).toBe(true);
  });

  it("catches missing files, 0-byte empty files, path/symlink escape, and secret leaks", () => {
    const outerDir = makeTempDir();
    const runDir = join(outerDir, "261210abcd-demo");
    mkdirSync(join(runDir, "evidence", "R1"), { recursive: true });

    const outsideSecret = join(outerDir, "outside.txt");
    writeFileSync(outsideSecret, "outside content", "utf8");

    // 0-byte empty evidence
    writeFileSync(join(runDir, "evidence", "R1", "empty.png"), "");
    // Symlink pointing outside runDir
    symlinkSync(outsideSecret, join(runDir, "evidence", "R1", "escape-link.txt"));
    // Evidence containing a leaked Bearer token
    writeFileSync(
      join(runDir, "evidence", "R1", "leaky.json"),
      '{"auth": "Bearer superSecretLeakedToken123456"}\n',
    );

    writeFileSync(
      join(runDir, "report-R1.md"),
      `# R1 报告
- [缺失](evidence/R1/missing.json)
- [空文件](evidence/R1/empty.png)
- [路径越界](../outside.txt)
- [软链越界](evidence/R1/escape-link.txt)
- [泄露](evidence/R1/leaky.json)
`,
      "utf8",
    );

    const res = verifyRunEvidence({ runDir, round: "R1" });
    expect(res.ok).toBe(false);
    expect(res.missingLinks.map((x) => x.target)).toEqual([
      "evidence/R1/missing.json",
    ]);
    expect(res.emptyFiles.map((x) => x.target)).toEqual([
      "evidence/R1/empty.png",
    ]);
    expect(res.escapedPaths.map((x) => x.target)).toEqual([
      "../outside.txt",
      "evidence/R1/escape-link.txt",
    ]);
    expect(res.sanitize.clean).toBe(false);
  });
});

describe("runDoctor", () => {
  it("detects out-of-sync global skill, MCP server aliases (without secrets), and missing optional browsers", () => {
    const fakeHome = makeTempDir();
    const codexDir = join(fakeHome, ".codex");
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(
      join(codexDir, "config.toml"),
      `[mcp_servers.chaoxing_db]
command = "npx"
args = ["-y", "@bytebase/dbhub", "--config", "/tmp/dbhub.toml"]
env = { SECRET = "NeverPrintThisSecret" }

[mcp_servers.playwright]
command = "npx"
args = ["-y", "@playwright/mcp@latest", "--headless"]
`,
      "utf8",
    );

    // 1. Before installing global skill -> warns on codex.global_skill
    const res1 = runDoctor({
      homeDirOverride: fakeHome,
      binaryCheckOverride: (cmd) => cmd === "git" || cmd === "npx",
      localChromeOverride: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    expect(res1.ok).toBe(true);
    expect(
      res1.checks.find((c) => c.name === "codex.global_skill")?.warning,
    ).toBe(true);
    const mcpCheck = res1.checks.find((c) => c.name === "codex.mcp_servers");
    expect(mcpCheck?.detail).toContain("dbhub=chaoxing_db");
    expect(mcpCheck?.detail).toContain("playwright=playwright");
    expect(JSON.stringify(res1)).not.toContain("NeverPrintThisSecret");

    // 2. Copy exact package skill -> in sync (no warning)
    const dstSkill = join(fakeHome, ".agents", "skills", "selftest");
    cpSync(join(findPackageRoot(), "skills", "selftest"), dstSkill, {
      recursive: true,
    });
    const res2 = runDoctor({
      homeDirOverride: fakeHome,
      binaryCheckOverride: (cmd) =>
        cmd === "git" || cmd === "npx" || cmd === "agent-browser",
      localChromeOverride: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    expect(
      res2.checks.find((c) => c.name === "codex.global_skill")?.warning,
    ).toBeUndefined();

    // 3. Modify installed skill -> warns out-of-sync
    writeFileSync(join(dstSkill, "SKILL.md"), "# stale\n", "utf8");
    const res3 = runDoctor({
      homeDirOverride: fakeHome,
      binaryCheckOverride: (cmd) => cmd === "git" || cmd === "npx",
      localChromeOverride: null,
    });
    expect(
      res3.checks.find((c) => c.name === "codex.global_skill")?.warning,
    ).toBe(true);
    expect(
      res3.checks.find((c) => c.name === "codex.global_skill")?.detail,
    ).toContain("未同步");
  });
});
