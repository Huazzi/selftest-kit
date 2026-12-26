import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { CliError } from "../utils/output.js";
import { isGitRepo } from "./git.js";
import { ConfigSchema, type RepoMode, type SelftestConfig } from "./schemas.js";

export interface LoadedConfig {
  config: SelftestConfig;
  configPath: string;
  workspaceRoot: string;
  repoRoot: string;
}

export function deriveEnvLabel(envCfg: LoadedConfig["config"]["env"]): string {
  const candidate =
    envCfg.frontend_base_url || envCfg.api_base_url || envCfg.health_check_url;
  if (candidate) {
    try {
      return new URL(candidate).host;
    } catch {
      return candidate;
    }
  }
  return "local";
}

export function resolvePathFromRepo(repoRoot: string, rawPath: string): string {
  return isAbsolute(rawPath) ? rawPath : resolve(repoRoot, rawPath);
}

export function resolveDefaultWorkspaceRoot(
  cwd: string,
  explicitWorkspace?: string,
): string {
  if (explicitWorkspace) {
    return resolvePathFromRepo(cwd, explicitWorkspace);
  }
  if (process.env.SELFTEST_HOME) {
    return resolvePathFromRepo(cwd, process.env.SELFTEST_HOME);
  }
  return resolve(cwd, "selftest");
}

export function loadConfig(
  cwd: string,
  options?: { configPath?: string; workspaceRoot?: string },
): LoadedConfig {
  const defaultWorkspace = resolveDefaultWorkspaceRoot(
    cwd,
    options?.workspaceRoot,
  );
  const configPath = options?.configPath
    ? resolvePathFromRepo(cwd, options.configPath)
    : join(defaultWorkspace, "config.yaml");

  if (!existsSync(configPath)) {
    throw new CliError(
      `Config file not found at ${configPath}. Run "selftest init" first.`,
      2,
    );
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = parseYaml(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new CliError(
      `Failed to parse YAML config at ${configPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      2,
    );
  }

  const parsed = ConfigSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    throw new CliError(
      `Invalid config at ${configPath}:\n${parsed.error.issues
        .map((i) => `  - ${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("\n")}`,
      2,
      parsed.error.issues,
    );
  }

  const workspaceRoot = options?.workspaceRoot
    ? resolvePathFromRepo(cwd, options.workspaceRoot)
    : process.env.SELFTEST_HOME
      ? resolvePathFromRepo(cwd, process.env.SELFTEST_HOME)
      : resolvePathFromRepo(cwd, parsed.data.project.workspace_root);

  return {
    config: parsed.data,
    configPath,
    workspaceRoot,
    repoRoot: cwd,
  };
}

export interface ResolvedRepoTarget {
  role: "single" | "backend" | "frontend";
  path: string;
  baseBranch: string;
}

export function resolveEffectiveRepoMode(loaded: LoadedConfig): RepoMode {
  if (loaded.config.project.repo_mode) {
    return loaded.config.project.repo_mode;
  }
  // Legacy fallback for config.yaml files created before repo_mode existed
  const reposCfg = loaded.config.project.repos;
  if (reposCfg?.backend || reposCfg?.frontend) {
    return "multi";
  }
  return isGitRepo(loaded.repoRoot) ? "single" : "none";
}

export function resolveTargetRepos(
  loaded: LoadedConfig,
  baseRefOverride?: string,
): ResolvedRepoTarget[] {
  const mode = resolveEffectiveRepoMode(loaded);
  if (mode === "none") {
    return [];
  }

  const reposCfg = loaded.config.project.repos;
  const targets: ResolvedRepoTarget[] = [];

  if (reposCfg?.backend) {
    targets.push({
      role: "backend",
      path: resolvePathFromRepo(loaded.repoRoot, reposCfg.backend.path),
      baseBranch:
        baseRefOverride ||
        reposCfg.backend.base_branch ||
        loaded.config.project.base_branch,
    });
  }

  if (reposCfg?.frontend) {
    targets.push({
      role: "frontend",
      path: resolvePathFromRepo(loaded.repoRoot, reposCfg.frontend.path),
      baseBranch:
        baseRefOverride ||
        reposCfg.frontend.base_branch ||
        loaded.config.project.base_branch,
    });
  }

  if (targets.length === 0 && mode === "single") {
    targets.push({
      role: "single",
      path: loaded.repoRoot,
      baseBranch: baseRefOverride || loaded.config.project.base_branch,
    });
  }

  return targets;
}
