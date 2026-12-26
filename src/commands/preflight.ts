import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readAssets } from "../core/assets.js";
import { inspectBackendBuildEnv } from "../core/build-env.js";
import {
  loadConfig,
  resolveEffectiveRepoMode,
  resolvePathFromRepo,
  resolveTargetRepos,
} from "../core/config.js";
import { type BrowserDriver, BrowserDriverSchema } from "../core/schemas.js";
import { runConflictWarning } from "../core/run-conflicts.js";
import { ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

export interface PreflightCheckItem {
  name: string;
  ok: boolean;
  warning?: boolean;
  detail: string;
}

export interface PreflightResult {
  assets?: { total: number; verified: number; stale: number };
  ok: boolean;
  capabilities: string[];
  driver?: BrowserDriver;
  checks: PreflightCheckItem[];
}

function hasBinary(cmd: string): boolean {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(lookup, [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function detectLocalChrome(): string | null {
  const envPath = process.env.AGENT_BROWSER_EXECUTABLE_PATH?.trim();
  if (envPath && existsSync(envPath)) {
    return envPath;
  }

  const platform = process.platform;
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
    const programFilesX86 =
      process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";
    const candidates = [
      localAppData
        ? join(localAppData, "Google", "Chrome", "Application", "chrome.exe")
        : "",
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
    ].filter(Boolean);

    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    if (hasBinary("chrome.exe")) return "chrome.exe (PATH)";
    if (hasBinary("chrome")) return "chrome (PATH)";
    return null;
  }

  if (platform === "darwin") {
    const candidates = [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      join(
        homedir(),
        "Applications",
        "Google Chrome.app",
        "Contents",
        "MacOS",
        "Google Chrome",
      ),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
    for (const p of candidates) {
      if (existsSync(p)) return p;
    }
    return null;
  }

  // Linux / others
  for (const bin of [
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]) {
    if (hasBinary(bin)) return `${bin} (PATH)`;
  }
  return null;
}

function expandHome(p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  return p;
}

/**
 * Extracts all `[mcp_servers.<name>]` sections from a Codex config.toml.
 */
export function extractMcpServerSections(
  toml: string,
): Array<{ name: string; body: string }> {
  const lines = toml.split(/\r?\n/);
  const result: Array<{ name: string; body: string }> = [];
  let currentName: string | null = null;
  let currentBody: string[] = [];

  const flush = () => {
    if (currentName !== null) {
      result.push({ name: currentName, body: currentBody.join("\n") });
      currentName = null;
      currentBody = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("[") && !trimmed.startsWith("[[")) {
      flush();
      const m = trimmed.match(/^\[mcp_servers\.([^\].\s]+)\]$/);
      if (m?.[1]) {
        currentName = m[1].replace(/^["']|["']$/g, "");
      }
      continue;
    }
    if (currentName !== null) {
      currentBody.push(rawLine);
    }
  }
  flush();
  return result;
}

/**
 * Extracts a TOML section block (from `[sectionName]` until the next `[...]` header).
 */
function extractTomlSection(toml: string, sectionHeader: string): string | null {
  const lines = toml.split(/\r?\n/);
  const startIdx = lines.findIndex(
    (line) => line.trim() === `[${sectionHeader}]`,
  );
  if (startIdx < 0) return null;

  const body: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.startsWith("[") && !trimmed.startsWith("[[")) {
      break;
    }
    body.push(lines[i]!);
  }
  return body.join("\n");
}

/**
 * Extracts `--config <path>` or `--config=<path>` from a Codex MCP TOML section.
 */
export function extractDbhubConfigPathFromToml(sectionBody: string): string | null {
  // Match ["--config", "/path/to/dbhub.toml"] or ['--config', '...']
  const pairMatch = sectionBody.match(
    /["']--config["']\s*,\s*["']([^"']+)["']/,
  );
  if (pairMatch?.[1]) {
    return expandHome(pairMatch[1].trim());
  }
  // Match "--config=/path/to/dbhub.toml"
  const eqMatch = sectionBody.match(/["']--config=([^"']+)["']/);
  if (eqMatch?.[1]) {
    return expandHome(eqMatch[1].trim());
  }
  return null;
}

/**
 * Extracts logical source IDs from `[[sources]]` blocks in dbhub.toml.
 * Never returns or logs DSNs or credentials.
 */
export function extractDbhubSourceIds(dbhubToml: string): string[] {
  const ids: string[] = [];
  const lines = dbhubToml.split(/\r?\n/);
  let inSourcesBlock = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "[[sources]]") {
      inSourcesBlock = true;
      continue;
    }
    if (line.startsWith("[")) {
      inSourcesBlock = false;
      continue;
    }
    if (inSourcesBlock) {
      const m = line.match(/^id\s*=\s*["']([^"']+)["']/);
      if (m?.[1]) {
        ids.push(m[1].trim());
      }
    }
  }
  return ids;
}

async function probeHttp(
  url: string,
  timeoutMs = 5000,
): Promise<{ ok: boolean; detail: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", signal: controller.signal });
    if (res.status >= 200 && res.status < 500) {
      return { ok: true, detail: `HTTP ${res.status} from ${url}` };
    }
    return { ok: false, detail: `HTTP ${res.status} (5xx) from ${url}` };
  } catch (err) {
    return {
      ok: false,
      detail: `Failed to reach ${url}: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runPreflight(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  capabilities: string[];
  roles?: string[];
  runId?: string;
  driverOverride?: string;
  egoProfileOverride?: string;
  allowHeadedMismatch?: boolean;
  skipHttp?: boolean;
  /** Optional override for testing Codex config.toml discovery */
  codexConfigPaths?: string[];
  /** Optional overrides for deterministic unit testing of UI driver & build detection */
  hasAgentBrowserOverride?: boolean;
  hasEgoBrowserOverride?: boolean;
  localChromeOverride?: string | null;
  hasMvnOverride?: boolean;
  prdUrls?: string[];
  larkCliChecker?: () => { ok: boolean; detail: string };
}): Promise<PreflightResult> {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const { config, workspaceRoot, repoRoot } = loaded;
  const checks: PreflightCheckItem[] = [];

  const codexConfigs = (
    params.codexConfigPaths ?? [
      join(repoRoot, ".codex", "config.toml"),
      join(homedir(), ".codex", "config.toml"),
    ]
  ).filter((p) => existsSync(p));

  // 1. Always check runs/ writable
  const runsDir = join(workspaceRoot, "runs");
  try {
    ensureDir(runsDir);
    accessSync(runsDir, constants.W_OK);
    checks.push({
      name: "workspace.runs_writable",
      ok: true,
      detail: `${runsDir} is writable`,
    });
  } catch (err) {
    checks.push({
      name: "workspace.runs_writable",
      ok: false,
      detail: `Cannot write to ${runsDir}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // 1b. Report effective repository mode & verify at least one target URL is configured
  const repoMode = resolveEffectiveRepoMode(loaded);
  checks.push({
    name: "repo.mode",
    ok: true,
    detail:
      repoMode === "none"
        ? "Pure black-box mode (repo_mode=none, no local code repository required)"
        : `Repository mode: ${repoMode}`,
  });

  if (!config.env.frontend_base_url && !config.env.api_base_url) {
    checks.push({
      name: "env.target_configured",
      ok: false,
      detail:
        "Neither env.frontend_base_url nor env.api_base_url is configured in selftest/config.yaml.",
    });
  }

  // 2. Service health check when api or ui requested (unless --skip-http)
  const needsService =
    params.capabilities.includes("api") || params.capabilities.includes("ui");
  if (needsService && !params.skipHttp) {
    const probeUrl =
      config.env.health_check_url ||
      config.env.api_base_url ||
      config.env.frontend_base_url;
    if (probeUrl) {
      const probe = await probeHttp(probeUrl);
      checks.push({
        name: "service.health",
        ok: probe.ok,
        detail: probe.detail,
      });
    } else {
      checks.push({
        name: "service.health",
        ok: false,
        detail:
          "No health_check_url / api_base_url / frontend_base_url configured.",
      });
    }
  }

  // 3.5. Backend build environment check — ONLY when backend.run_unit_tests is explicitly enabled!
  if (params.capabilities.includes("api")) {
    const targets = resolveTargetRepos(loaded);
    const backendTarget =
      targets.find((t) => t.role === "backend") ??
      targets.find((t) => t.role === "single");
    if (config.backend.run_unit_tests) {
      if (backendTarget) {
        const buildChecks = inspectBackendBuildEnv({
          backendRepoPath: backendTarget.path,
          testCmd: config.backend.test_cmd,
          hasMvnOverride: params.hasMvnOverride,
        });
        checks.push(...buildChecks);
      }
    } else if (config.backend.test_cmd?.trim()) {
      checks.push({
        name: "build.unit_tests_skipped",
        ok: true,
        warning: true,
        detail: `已配置 backend.test_cmd（${config.backend.test_cmd.trim()}），但 backend.run_unit_tests 默认关闭（产品黑盒测试默认不执行代码层单测）；如需开启请在 config.yaml 设置 backend.run_unit_tests: true。`,
      });
    }
  }

  // 4. DBHub check (only if db requested): supports configured mcp_server alias + auto-discovery + source_id
  if (params.capabilities.includes("db")) {
    const configuredAlias = config.database.mcp_server.trim() || "dbhub";
    let matchedCodexConfig: string | null = null;
    let matchedServerName: string | null = null;
    let dbhubSection: string | null = null;
    let matchedViaFallback = false;

    // Pass 1: exact match for configured database.mcp_server (default "dbhub")
    for (const cfgPath of codexConfigs) {
      const text = readFileSync(cfgPath, "utf8");
      const section = extractTomlSection(text, `mcp_servers.${configuredAlias}`);
      if (section !== null) {
        matchedCodexConfig = cfgPath;
        matchedServerName = configuredAlias;
        dbhubSection = section;
        break;
      }
    }

    // Pass 2: if default "dbhub" wasn't found, auto-discover any [mcp_servers.*] running DBHub
    if (dbhubSection === null && configuredAlias === "dbhub") {
      for (const cfgPath of codexConfigs) {
        const text = readFileSync(cfgPath, "utf8");
        const sections = extractMcpServerSections(text);
        const autoMatch = sections.find((s) =>
          /\bdbhub\b|@bytebase\/dbhub|dbhub\.toml/i.test(s.body),
        );
        if (autoMatch) {
          matchedCodexConfig = cfgPath;
          matchedServerName = autoMatch.name;
          dbhubSection = autoMatch.body;
          matchedViaFallback = true;
          break;
        }
      }
    }

    if (!matchedCodexConfig || !matchedServerName || dbhubSection === null) {
      checks.push({
        name: "db.codex_mcp_configured",
        ok: false,
        detail: `未在 .codex/config.toml 或 ~/.codex/config.toml 中检测到 [mcp_servers.${configuredAlias}]（也未自动发现其他 DBHub MCP 别名）。若你使用了自定义别名（如 chaoxing_db），请在 selftest/config.yaml 中设置 database.mcp_server；否则请先配好 DBHub MCP（可运行 'selftest mcp render --db' 获取参考片段）后重启 Codex 重试。`,
      });
    } else {
      checks.push({
        name: "db.codex_mcp_configured",
        ok: true,
        ...(matchedViaFallback ? { warning: true } : {}),
        detail: matchedViaFallback
          ? `Auto-discovered DBHub MCP under alias [mcp_servers.${matchedServerName}] in ${matchedCodexConfig}. Recommend setting database.mcp_server: ${matchedServerName} in selftest/config.yaml.`
          : `Found [mcp_servers.${matchedServerName}] in ${matchedCodexConfig}`,
      });

      const resolvedDbhubPath = config.database.dbhub_config
        ? resolvePathFromRepo(repoRoot, expandHome(config.database.dbhub_config))
        : extractDbhubConfigPathFromToml(dbhubSection);

      const expectedSourceId = config.database.source_id?.trim() || "";

      if (resolvedDbhubPath) {
        if (!existsSync(resolvedDbhubPath)) {
          checks.push({
            name: "db.dbhub_config_exists",
            ok: false,
            detail: `dbhub.toml not found at ${resolvedDbhubPath}. Please create it in your user directory or update [mcp_servers.${matchedServerName}] in ${matchedCodexConfig}.`,
          });
        } else {
          checks.push({
            name: "db.dbhub_config_exists",
            ok: true,
            detail: `dbhub.toml found at ${resolvedDbhubPath}`,
          });

          const sourceIds = extractDbhubSourceIds(
            readFileSync(resolvedDbhubPath, "utf8"),
          );

          if (expectedSourceId) {
            const exists = sourceIds.includes(expectedSourceId);
            checks.push({
              name: "db.source_id_exists",
              ok: exists,
              detail: exists
                ? `Configured database.source_id "${expectedSourceId}" exists in dbhub.toml`
                : `Configured database.source_id "${expectedSourceId}" not found in ${resolvedDbhubPath} (available source_id(s): ${
                    sourceIds.length > 0 ? sourceIds.join(", ") : "none"
                  })`,
            });
          } else if (sourceIds.length > 1) {
            checks.push({
              name: "db.source_id_hint",
              ok: true,
              warning: true,
              detail: `dbhub.toml defines multiple sources (${sourceIds.join(
                ", ",
              )}). Recommend setting database.source_id in selftest/config.yaml to avoid querying the wrong database.`,
            });
          }
        }
      } else if (expectedSourceId) {
        checks.push({
          name: "db.source_id_exists",
          ok: true,
          detail: `Could not infer dbhub.toml path from ${matchedCodexConfig}; verify source_id "${expectedSourceId}" via live ${matchedServerName} probe in Stage 0.`,
        });
      }
    }
  }

  // 5. UI driver & auth state checks (only if ui requested)
  let driver: BrowserDriver | undefined;
  if (params.capabilities.includes("ui")) {
    if ((config.browser.loading_mask_selectors ?? []).length === 0) {
      checks.push({
        name: "browser.loading_mask_selectors",
        ok: true,
        warning: true,
        detail:
          'browser.loading_mask_selectors 未配置（当前为空）。建议在 selftest/config.yaml 填入项目框架加载遮罩选择器（如 [".arco-spin-mask", ".el-loading-mask", ".ant-spin-spinning"]），避免 wait-ready/act 在遮罩消失前过早截图。',
      });
    }
    if (params.driverOverride) {
      const parsed = BrowserDriverSchema.safeParse(params.driverOverride);
      if (!parsed.success) {
        throw new CliError(
          `Invalid browser driver "${params.driverOverride}". Must be "agent-browser", "playwright-mcp", or "ego-browser".`,
          2,
        );
      }
      driver = parsed.data;
    } else {
      driver = config.browser.driver;
    }

    if (driver === "agent-browser") {
      const ok =
        params.hasAgentBrowserOverride !== undefined
          ? params.hasAgentBrowserOverride
          : hasBinary("agent-browser");
      const localChrome =
        params.localChromeOverride !== undefined
          ? params.localChromeOverride
          : detectLocalChrome();

      if (ok) {
        checks.push({
          name: "ui.driver.agent-browser",
          ok: true,
          detail: localChrome
            ? `agent-browser CLI found in PATH (local Chrome detected: ${localChrome})`
            : "agent-browser CLI found in PATH (未在标准路径检测到本机 Chrome；若未执行过 `agent-browser install` 且启动报错，请补跑 `agent-browser install` 或设置 AGENT_BROWSER_EXECUTABLE_PATH)",
        });
      } else {
        checks.push({
          name: "ui.driver.agent-browser",
          ok: false,
          detail: localChrome
            ? `未在 PATH 中检测到 agent-browser（已检测到本机 Chrome: ${localChrome}，无需重复下载浏览器）。请运行 \`npm install -g agent-browser\` 完成安装（或切回 playwright-mcp）。`
            : "未在 PATH 中检测到 agent-browser，且标准路径下未检测到本机 Chrome。请运行 `npm install -g agent-browser && agent-browser install` 完成安装（若 Chrome 装在自定义路径，可只安装 CLI 并通过 AGENT_BROWSER_EXECUTABLE_PATH 指定路径；或切回 playwright-mcp）。",
        });
      }
    } else if (driver === "playwright-mcp") {
      const pwAlias = config.browser.mcp_server.trim() || "playwright";
      let pwMatchedConfig: string | null = null;
      let pwMatchedName: string | null = null;
      let pwMatchedSection: string | null = null;
      let pwViaFallback = false;

      for (const cfgPath of codexConfigs) {
        const text = readFileSync(cfgPath, "utf8");
        const section = extractTomlSection(text, `mcp_servers.${pwAlias}`);
        if (section !== null) {
          pwMatchedConfig = cfgPath;
          pwMatchedName = pwAlias;
          pwMatchedSection = section;
          break;
        }
      }

      if (!pwMatchedName && pwAlias === "playwright") {
        for (const cfgPath of codexConfigs) {
          const text = readFileSync(cfgPath, "utf8");
          const autoMatch = extractMcpServerSections(text).find((s) =>
            /@playwright\/mcp|playwright-mcp/i.test(s.body),
          );
          if (autoMatch) {
            pwMatchedConfig = cfgPath;
            pwMatchedName = autoMatch.name;
            pwMatchedSection = autoMatch.body;
            pwViaFallback = true;
            break;
          }
        }
      }

      checks.push({
        name: "ui.driver.playwright-mcp",
        ok: Boolean(pwMatchedName),
        ...(pwViaFallback ? { warning: true } : {}),
        detail: pwMatchedName
          ? pwViaFallback
            ? `Auto-discovered Playwright MCP under alias [mcp_servers.${pwMatchedName}] in ${pwMatchedConfig}. Recommend setting browser.mcp_server: ${pwMatchedName} in selftest/config.yaml.`
            : `Found [mcp_servers.${pwMatchedName}] in ${pwMatchedConfig}`
          : `Missing [mcp_servers.${pwAlias}] in .codex/config.toml or ~/.codex/config.toml. Set browser.mcp_server if using an alias, or run 'selftest mcp render --playwright'.`,
      });

      if (pwMatchedSection !== null) {
        const expectedHeadless = config.browser.playwright_mcp.headless;
        const hasHeadless =
          /--headless\b/.test(pwMatchedSection) ||
          /PLAYWRIGHT_MCP_HEADLESS\s*=\s*["']?(?:true|1)["']?/i.test(
            pwMatchedSection,
          );
        const matches = expectedHeadless === hasHeadless;

        if (matches) {
          checks.push({
            name: "ui.driver.playwright-mcp.headless",
            ok: true,
            detail: expectedHeadless
              ? `Playwright MCP in ${pwMatchedConfig} ([mcp_servers.${pwMatchedName}]) has --headless enabled (matches config.yaml headless=true)`
              : `Playwright MCP in ${pwMatchedConfig} ([mcp_servers.${pwMatchedName}]) is headed (matches config.yaml headless=false)`,
          });
        } else if (params.allowHeadedMismatch) {
          checks.push({
            name: "ui.driver.playwright-mcp.headless",
            ok: true,
            warning: true,
            detail: `Headless mismatch explicitly bypassed via --allow-headed-mismatch (config.yaml headless=${expectedHeadless}, but [mcp_servers.${pwMatchedName}] in ${pwMatchedConfig} has headless=${hasHeadless}).`,
          });
        } else {
          const actionHint = expectedHeadless
            ? `在 args 中添加 "--headless"（保留你原有的 --browser 等参数）`
            : `从 args 中移除 "--headless"`;
          checks.push({
            name: "ui.driver.playwright-mcp.headless",
            ok: false,
            detail: `配置不一致已阻断：selftest/config.yaml 设定 playwright_mcp.headless=${expectedHeadless}，但当前生效的 Codex MCP 配置 ${pwMatchedConfig} ([mcp_servers.${pwMatchedName}]) 实际为 headless=${hasHeadless}。请${actionHint}（或确认后由 Agent 帮你修改），改完后必须重启 Codex 或新开会话重载 Playwright MCP 再继续。如本轮确因验证码/人工调试需临时例外，经确认后可传 --allow-headed-mismatch。`,
          });
        }
      }
    } else if (driver === "ego-browser") {
      const binOk =
        params.hasEgoBrowserOverride !== undefined
          ? params.hasEgoBrowserOverride
          : hasBinary("ego-browser");
      checks.push({
        name: "ui.driver.ego-browser.binary",
        ok: binOk,
        detail: binOk
          ? "ego-browser CLI found in PATH"
          : "ego-browser CLI not found in PATH. Install ego lite or add ego-browser to PATH.",
      });

      const globalProfile = (
        params.egoProfileOverride ?? config.browser.ego.profile_id
      ).trim();
      const requestedRoles = params.roles ?? [];

      if (requestedRoles.length === 0) {
        const hasProfile = globalProfile.length > 0;
        checks.push({
          name: "ui.driver.ego-browser.profile",
          ok: hasProfile,
          detail: hasProfile
            ? `Using ego-browser profile "${globalProfile}"`
            : "未指定 ego-browser Profile。请在 selftest/config.yaml 设置 browser.ego.profile_id，运行 `selftest config set-ego-profile --profile <id>`，或在启动测试的 prompt 中告知 Agent 要使用的 Profile。",
        });
      } else {
        for (const role of requestedRoles) {
          const roleCfg = config.browser.roles[role];
          const resolvedProfile = (
            roleCfg?.ego_profile_id?.trim() || globalProfile
          ).trim();
          checks.push({
            name: `ui.auth.${role}`,
            ok: resolvedProfile.length > 0,
            detail:
              resolvedProfile.length > 0
                ? `Role "${role}" will use ego-browser profile "${resolvedProfile}"`
                : `Role "${role}" 未指定 ego-browser Profile。请配置 roles.${role}.ego_profile_id 或 browser.ego.profile_id（或在启动测试的 prompt 中告知 Agent）。`,
          });
        }
      }
    }

    if (driver === "agent-browser" || driver === "playwright-mcp") {
      for (const role of params.roles ?? []) {
        const roleCfg = config.browser.roles[role];
        if (!roleCfg) {
          checks.push({
            name: `ui.auth.${role}`,
            ok: false,
            detail: `Role "${role}" is not defined in browser.roles in config.yaml`,
          });
          continue;
        }
        if (!roleCfg.state_file) {
          checks.push({
            name: `ui.auth.${role}`,
            ok: false,
            detail: `Role "${role}" has no state_file configured (required for ${driver})`,
          });
          continue;
        }
        const statePath = resolvePathFromRepo(repoRoot, roleCfg.state_file);
        if (!existsSync(statePath)) {
          checks.push({
            name: `ui.auth.${role}`,
            ok: false,
            detail: `Auth state file missing for role "${role}": ${statePath}`,
          });
          continue;
        }
        try {
          const content = readFileSync(statePath, "utf8").trim();
          JSON.parse(content);
          checks.push({
            name: `ui.auth.${role}`,
            ok: content.length > 2,
            detail:
              content.length > 2
                ? `Auth state file JSON syntax OK (${statePath}); NOTE: does NOT prove live session — Stage 0 must verify live login via verify_url and role identity check`
                : `Auth state file is empty (${statePath})`,
          });
        } catch {
          checks.push({
            name: `ui.auth.${role}`,
            ok: false,
            detail: `Auth state file is not valid JSON (${statePath})`,
          });
        }
      }
    }
  }

  // 6. Lark / Feishu PRD document access check (fail-closed if Lark URL provided)
  const larkUrls = (params.prdUrls ?? []).filter((u) =>
    /(?:feishu\.cn|larkoffice\.com|larksuite\.com|doubao\.com\/(?:docx|wiki))/i.test(
      u,
    ),
  );
  if (larkUrls.length > 0) {
    if (params.larkCliChecker) {
      const custom = params.larkCliChecker();
      checks.push({ name: "prd.lark_access", ...custom });
    } else if (!hasBinary("lark-cli")) {
      checks.push({
        name: "prd.lark_access",
        ok: false,
        detail: `检测到飞书文档 PRD 链接（${larkUrls.length} 个），但本机未安装 lark-cli，Agent 无法读取飞书文档内容。请先安装并登录 lark-cli，或将飞书 PRD 导出为本地 Markdown/文本后传入（严禁在无 PRD 内容时凭空编造清单）。`,
      });
    } else {
      try {
        const out = execFileSync("lark-cli", ["auth", "status"], {
          encoding: "utf8",
          timeout: 5000,
          stdio: ["ignore", "pipe", "pipe"],
        });
        const loggedOut = /not logged in|未登录|unauthenticated|expired/i.test(out);
        checks.push({
          name: "prd.lark_access",
          ok: !loggedOut,
          detail: loggedOut
            ? "本机 lark-cli 尚未登录或授权已过期，无法读取飞书 PRD 链接。请运行 `lark-cli auth login` 或直接粘贴/导出 PRD 文本。"
            : `lark-cli 已就绪，可读取 ${larkUrls.length} 个飞书 PRD 链接`,
        });
      } catch {
        checks.push({
          name: "prd.lark_access",
          ok: false,
          detail:
            "本机 lark-cli 登录状态检测失败，无法读取飞书 PRD 链接。请运行 `lark-cli auth login` 确认授权，或直接导出/粘贴 PRD 文本。",
        });
      }
    }
  }

  for (const capability of params.capabilities) {
    if (capability!=="db" && capability!=="ui") continue;
    const db = capability==="db";
    const failed = checks.filter(c=>c.name.startsWith(capability+".") && !c.ok);
    checks.push({name:capability+".readiness",ok:!failed.length,warning:!failed.length,
      detail:failed.length ? "Static checks failed: "+failed.map(c=>c.name).join(", ") :
        db ? "Configuration only. Session MCP availability, SELECT 1 and source identity still unverified."
           : "Configuration only. Route, page readiness, live identity and organization still unverified."});
  }
  let assets;
  if (loaded.config.execution?.assets?.enabled) {
    const items = readAssets(loaded.workspaceRoot);
    assets = { total: items.length, verified: items.filter(a=>a.meta.status==="verified").length,
      stale: items.filter(a=>a.meta.status==="stale").length };
    checks.push({name:"assets", ok:true, detail: assets.total+" total, "+assets.verified+" verified, "+assets.stale+" stale"});
  }
  const conflict = runConflictWarning(loaded, {
    roles: params.roles, driver, profile: params.egoProfileOverride, excludeRunId: params.runId,
  });
  if (conflict) checks.push({ name: "workspace.run_conflict", ok: true, warning: true, detail: conflict });
  const ok = checks.every((c) => c.ok);
  return {
    ok,
    ...(assets ? {assets} : {}),
    capabilities: params.capabilities,
    ...(driver ? { driver } : {}),
    checks,
  };
}
