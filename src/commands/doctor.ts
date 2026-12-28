import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { findPackageRoot } from "../utils/fs.js";
import { detectLocalChrome, extractMcpServerSections } from "./preflight.js";

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  warning?: boolean;
  detail: string;
}

export interface DoctorResult {
  ok: boolean;
  packageVersion: string;
  checks: DoctorCheckItem[];
}

export function formatDoctor(
  result: DoctorResult,
  color = process.stdout.isTTY && process.stdout.hasColors(8),
): string {
  const colors = { FAIL: 31, WARN: 33, OK: 32, PASS: 32 };
  const highlight = (status: keyof typeof colors, text: string = status) =>
    color ? `\x1b[${colors[status]}m${text}\x1b[39m` : text;
  const summary = highlight(result.ok ? "PASS" : "FAIL");
  return [
    `selftest-kit doctor (v${result.packageVersion}): ${summary}`,
    ...result.checks.map(check => {
      const detail = `${check.name}: ${check.detail}`;
      if (check.ok && !check.warning) return `  ${highlight("OK", "[OK]")} ${detail}`;
      const status = check.ok ? "WARN" : "FAIL";
      return "  " + highlight(status, `[${status}] ${detail}`);
    }),
  ].join("\n");
}

function defaultHasBinary(cmd: string): boolean {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(lookup, [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function listRelativeFiles(dir: string, root = dir, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (entry === ".DS_Store") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      listRelativeFiles(full, root, out);
    } else if (st.isFile()) {
      out.push(relative(root, full));
    }
  }
  return out.sort();
}

function compareSkillDir(pkgSkillDir: string, installedSkillDir: string): {
  inSync: boolean;
  diffCount: number;
} {
  const pkgFiles = listRelativeFiles(pkgSkillDir);
  let diffCount = 0;
  for (const rel of pkgFiles) {
    const srcPath = join(pkgSkillDir, rel);
    const dstPath = join(installedSkillDir, rel);
    if (!existsSync(dstPath)) {
      diffCount += 1;
      continue;
    }
    if (readFileSync(srcPath, "utf8") !== readFileSync(dstPath, "utf8")) {
      diffCount += 1;
    }
  }
  return { inSync: diffCount === 0, diffCount };
}

export function runDoctor(options?: {
  homeDirOverride?: string;
  codexConfigPathOverride?: string;
  binaryCheckOverride?: (cmd: string) => boolean;
  localChromeOverride?: string | null;
}): DoctorResult {
  const pkgRoot = findPackageRoot();
  const pkgJson = JSON.parse(
    readFileSync(join(pkgRoot, "package.json"), "utf8"),
  ) as { version?: string };
  const packageVersion = pkgJson.version ?? "unknown";

  const home = options?.homeDirOverride ?? homedir();
  const hasBin = options?.binaryCheckOverride ?? defaultHasBinary;
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js version >= 20
  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const nodeOk = nodeMajor >= 20;
  checks.push({
    name: "runtime.node",
    ok: nodeOk,
    detail: nodeOk
      ? `Node.js ${process.version} (>= 20 required)`
      : `Node.js ${process.version} is too old; please upgrade to Node.js 20+ LTS`,
  });

  // 2. Git availability
  const gitOk = hasBin("git");
  checks.push({
    name: "runtime.git",
    ok: gitOk,
    detail: gitOk ? "git found in PATH" : "git not found in PATH",
  });

  // 3. npx availability (needed for DBHub / Playwright MCP)
  const npxOk = hasBin("npx");
  checks.push({
    name: "runtime.npx",
    ok: true,
    ...(!npxOk ? { warning: true } : {}),
    detail: npxOk
      ? "npx found in PATH"
      : "npx not found in PATH (needed when using DBHub or Playwright MCP)",
  });

  // 4. Global Codex Skill installation & sync check
  const pkgSkillDir = join(pkgRoot, "skills", "selftest");
  const installedSkillDir = join(home, ".agents", "skills", "selftest");
  if (!existsSync(join(installedSkillDir, "SKILL.md"))) {
    checks.push({
      name: "codex.global_skill",
      ok: true,
      warning: true,
      detail: `未检测到全局 Codex Skill (${installedSkillDir})。请运行 \`selftest install-skill --global\` 安装。`,
    });
  } else {
    const cmp = compareSkillDir(pkgSkillDir, installedSkillDir);
    checks.push({
      name: "codex.global_skill",
      ok: true,
      ...(!cmp.inSync ? { warning: true } : {}),
      detail: cmp.inSync
        ? `Global Codex Skill installed and up-to-date (${installedSkillDir})`
        : `全局 Codex Skill 与当前 selftest-kit (v${packageVersion}) 有 ${cmp.diffCount} 个文件未同步。请运行 \`selftest install-skill --global\` 更新。`,
    });
  }

  // 5. Browser tooling overview (informational/warning — on-demand)
  const hasAgentBrowser = hasBin("agent-browser");
  const localChrome =
    options?.localChromeOverride !== undefined
      ? options.localChromeOverride
      : detectLocalChrome();

  checks.push({
    name: "browser.agent_browser",
    ok: true,
    ...(!hasAgentBrowser ? { warning: true } : {}),
    detail: hasAgentBrowser
      ? localChrome
        ? `agent-browser found in PATH (local Chrome: ${localChrome})`
        : "agent-browser found in PATH (未在标准路径检测到本机 Chrome)"
      : localChrome
        ? `agent-browser 未安装（已检测到本机 Chrome: ${localChrome}；需要 UI 测试时运行 \`npm install -g agent-browser\`）`
        : "agent-browser 未安装且未检测到本机 Chrome（需要 UI 测试时运行 `npm install -g agent-browser && agent-browser install`）",
  });

  const hasEgoBrowser = hasBin("ego-browser");
  checks.push({
    name: "browser.ego_browser",
    ok: true,
    detail: hasEgoBrowser
      ? "ego-browser found in PATH (optional driver ready)"
      : "ego-browser not installed (optional driver; install only if using driver=ego-browser)",
  });

  // 6. User-level Codex config.toml MCP summary (names only, zero secrets)
  const codexTomlPath =
    options?.codexConfigPathOverride ?? join(home, ".codex", "config.toml");
  if (!existsSync(codexTomlPath)) {
    checks.push({
      name: "codex.mcp_servers",
      ok: true,
      warning: true,
      detail: `未找到用户级 Codex 配置 (${codexTomlPath})；如需 DBHub 或 Playwright MCP，可运行 \`selftest mcp render\` 获取参考配置。`,
    });
  } else {
    const sections = extractMcpServerSections(readFileSync(codexTomlPath, "utf8"));
    const dbhubAliases = sections
      .filter(
        (s) =>
          s.name === "dbhub" ||
          /\bdbhub\b|@bytebase\/dbhub|dbhub\.toml/i.test(s.body),
      )
      .map((s) => s.name);
    const playwrightAliases = sections
      .filter(
        (s) =>
          s.name === "playwright" ||
          /@playwright\/mcp|playwright-mcp/i.test(s.body),
      )
      .map((s) => s.name);

    const summaryParts = [
      `total=${sections.length}`,
      `dbhub=${dbhubAliases.length > 0 ? dbhubAliases.join(",") : "none"}`,
      `playwright=${playwrightAliases.length > 0 ? playwrightAliases.join(",") : "none"}`,
    ];
    checks.push({
      name: "codex.mcp_servers",
      ok: true,
      detail: `Codex MCP config (${codexTomlPath}): ${summaryParts.join(" | ")}`,
    });
  }

  const ok = checks.every((c) => c.ok);
  return { ok, packageVersion, checks };
}
