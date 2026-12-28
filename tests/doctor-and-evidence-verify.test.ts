import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatDoctor, runDoctor } from "../src/commands/doctor.js";
import { installSkill } from "../src/commands/init.js";
import {
  extractLocalMarkdownLinks,
  verifyRunEvidence,
} from "../src/core/evidence-verifier.js";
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

  it("keeps the sanitization scan inside the run and reports broken links without aborting the rest of the scan", () => {
    const outer = makeTempDir(), runDir = join(outer, "run");
    mkdirSync(runDir);
    writeFileSync(join(runDir, "report-R1.md"), "[正常材料](alias.txt)");
    writeFileSync(join(runDir, "proof.txt"), "页面可见");
    symlinkSync("proof.txt", join(runDir, "alias.txt"));
    expect(verifyRunEvidence({ runDir, round: "R1" }).ok).toBe(true);

    writeFileSync(join(outer, "private.txt"), "EXTERNAL Bearer abcdef1234567890secretToken");
    symlinkSync("../private.txt", join(runDir, "escaped.txt"));
    symlinkSync("missing.txt", join(runDir, "dangling.txt"));
    symlinkSync(".", join(runDir, "loop"));
    writeFileSync(join(runDir, "zz-leak.txt"), "Bearer leakedSyntheticToken123456");
    const result = verifyRunEvidence({ runDir, round: "R1" });
    expect(result.sanitize.clean).toBe(false);
    const findings = result.sanitize.findings.map(f => [basename(f.file), f.rule]);
    expect(findings).toContainEqual(["escaped.txt", "unsafe-symlink"]);
    expect(findings).toContainEqual(["dangling.txt", "unreadable-file"]);
    expect(findings).toContainEqual(["loop", "unsafe-symlink"]);
    expect(findings.filter(([, rule]) => rule === "bearer-token")).toEqual([["zz-leak.txt", "bearer-token"]]);
    expect(JSON.stringify(result)).not.toContain("EXTERNAL");
  });

  it("reports unreadable Markdown and unlinked text without treating skipped scans as clean", () => {
    const runDir = makeTempDir();
    writeFileSync(join(runDir, "report-R1.md"), "[快照](proof.md)");
    for (const name of ["proof.md", "hidden.txt"]) {
      writeFileSync(join(runDir, name), "材料");
      chmodSync(join(runDir, name), 0);
    }
    const result = verifyRunEvidence({ runDir, round: "R1" });
    expect(result.ok).toBe(false);
    expect(result.missingLinks).toMatchObject([{ target: "proof.md" }]);
    expect(result.sanitize).toMatchObject({ clean: false, scannedFiles: 1 });
    expect(result.sanitize.findings.map(f => f.rule)).toEqual(["unreadable-file", "unreadable-file"]);
  });

  it("scans HTML page snapshots for credentials even when their aliases have different extensions", () => {
    const runDir = makeTempDir();
    writeFileSync(join(runDir, "report-R1.md"), "[快照](alias.htm)");
    writeFileSync(join(runDir, "page.html"), "<p>Bearer leakedSyntheticToken123456</p>");
    writeFileSync(join(runDir, "note.data"), "Bearer leakedSyntheticToken123456");
    symlinkSync("note.data", join(runDir, "alias.htm"));
    const result = verifyRunEvidence({ runDir, round: "R1" });
    expect(result.sanitize.findings.map(f => f.rule)).toEqual(["bearer-token", "bearer-token"]);
    expect(result.ok).toBe(false);
  });

  it("recursively verifies links inside referenced details-R<n>.md and skips charter.md recursion", () => {
    const runDir = makeTempDir();
    mkdirSync(join(runDir, "evidence", "R2"), { recursive: true });
    writeFileSync(join(runDir, "evidence", "R2", "wire.json"), '{"id":"1"}\n');
    writeFileSync(join(runDir, "evidence", "R2", "empty-shot.png"), "");
    // charter.md is a plan input; should be verified as existing, but not recursively crawled
    writeFileSync(
      join(runDir, "charter.md"),
      "# Charter\n- [ignored-plan-link](../expectations/foo.yaml)\n",
      "utf8",
    );

    // details-R2.md links back to report-R2.md (cycle-safe!) plus one valid, one missing, one empty
    writeFileSync(
      join(runDir, "details-R2.md"),
      `# Details R2
- 主报告：[report-R2.md](report-R2.md)
- 有效证据：[原始ID](evidence/R2/wire.json)
- 缺失明细证据：[缺失响应](evidence/R2/not-found.json)
- 空截图：[空图](evidence/R2/empty-shot.png)
`,
      "utf8",
    );

    writeFileSync(
      join(runDir, "report-R2.md"),
      `# 主报告 R2
- 清单：[charter.md](charter.md)
- 执行明细：[details-R2.md](details-R2.md)
- 核心证据：[原始ID](evidence/R2/wire.json)
`,
      "utf8",
    );

    const res = verifyRunEvidence({ runDir, round: "R2" });
    expect(res.ok).toBe(false);
    expect(res.checkedMarkdownFiles).toEqual(["report-R2.md", "details-R2.md"]);
    expect(res.missingLinks).toHaveLength(1);
    expect(res.missingLinks[0]?.sourceFile).toBe("details-R2.md");
    expect(res.missingLinks[0]?.target).toBe("evidence/R2/not-found.json");
    expect(res.emptyFiles).toHaveLength(1);
    expect(res.emptyFiles[0]?.sourceFile).toBe("details-R2.md");
    expect(res.emptyFiles[0]?.target).toBe("evidence/R2/empty-shot.png");
    expect(res.escapedPaths).toHaveLength(0);
  });
});

describe("formatDoctor", () => {
  const result = {
    ok: false,
    packageVersion: "0.1.0",
    checks: [
      { name: "runtime.npx", ok: true, warning: true, detail: "optional" },
      { name: "runtime.git", ok: false, detail: "missing" },
      { name: "runtime.node", ok: true, detail: "installed" },
    ],
  };

  it("colors the OK label green, warnings yellow and failures red", () => {
    expect(formatDoctor(result, true).split("\n")).toEqual([
      "selftest-kit doctor (v0.1.0): \x1b[31mFAIL\x1b[39m",
      "  \x1b[33m[WARN] runtime.npx: optional\x1b[39m",
      "  \x1b[31m[FAIL] runtime.git: missing\x1b[39m",
      "  \x1b[32m[OK]\x1b[39m runtime.node: installed",
    ]);
  });

  it("shows PASS in green even when optional checks warn", () => {
    const warningsOnly = { ...result, ok: true, checks: result.checks.filter(c => c.ok) };
    expect(formatDoctor(warningsOnly, true).split("\n")[0]).toBe("selftest-kit doctor (v0.1.0): \x1b[32mPASS\x1b[39m");
    expect(formatDoctor(warningsOnly, false).split("\n")[0]).toBe("selftest-kit doctor (v0.1.0): PASS");
  });

  it("preserves plain text when color is disabled", () => {
    expect(formatDoctor(result, false).split("\n")).toEqual([
      "selftest-kit doctor (v0.1.0): FAIL",
      "  [WARN] runtime.npx: optional",
      "  [FAIL] runtime.git: missing",
      "  [OK] runtime.node: installed",
    ]);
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

  it("ships a fully self-contained selftest skill where all internal relative links and templates exist after installSkill", () => {
    const destParent = makeTempDir();
    const installedDir = join(destParent, "selftest");
    installSkill({ cwd: destParent, global: false, targetDir: installedDir });

    const mdFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (entry.endsWith(".md")) mdFiles.push(full);
      }
    };
    walk(installedDir);

    expect(mdFiles.length).toBeGreaterThanOrEqual(8);
    const report = readFileSync(join(installedDir, "templates", "report.md.tmpl"), "utf8");
    expect(report).not.toMatch(/selftest:(?:status|decision|narrative)/);
    expect(report.trimEnd().endsWith("<!-- selftest:delivery:v3 -->")).toBe(true);
    expect(existsSync(join(installedDir, "templates", "details.md.tmpl"))).toBe(
      true,
    );
    expect(
      existsSync(join(installedDir, "templates", "expectation.yaml.tmpl")),
    ).toBe(true);

    for (const mdFile of mdFiles) {
      const links = extractLocalMarkdownLinks(readFileSync(mdFile, "utf8"));
      for (const link of links) {
        const resolved = resolve(dirname(mdFile), link.target);
        const rel = relative(installedDir, resolved);
        expect(
          !rel.startsWith("..") && existsSync(resolved),
          `Broken or external skill link in ${relative(installedDir, mdFile)}:L${link.line} -> ${link.target}`,
        ).toBe(true);
      }
    }
  });
});
