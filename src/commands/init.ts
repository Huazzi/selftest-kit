import { execFileSync } from "node:child_process";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { ensureGitExclude, isGitRepo } from "../core/git.js";
import { resolveDefaultWorkspaceRoot } from "../core/config.js";
import { atomicWriteFile, ensureDir, findPackageRoot } from "../utils/fs.js";

function commandExists(cmd: string): boolean {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(lookup, [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export function installSkill(params: {
  cwd: string;
  global: boolean;
  targetDir?: string;
}): { source: string; destination: string; scope: string } {
  const pkgRoot = findPackageRoot();
  const source = join(pkgRoot, "skills", "selftest");
  const destination = params.targetDir
    ? resolve(params.cwd, params.targetDir)
    : params.global
      ? join(homedir(), ".agents", "skills", "selftest")
      : join(params.cwd, ".agents", "skills", "selftest");

  ensureDir(destination);
  cpSync(source, destination, { recursive: true, force: true });

  return {
    source,
    destination,
    scope: params.targetDir ? "custom" : params.global ? "global" : "local",
  };
}

export interface InitResult {
  workspaceRoot: string;
  createdFiles: string[];
  skippedFiles: string[];
  gitExclude: { updated: boolean; added: string[]; excludePath: string | null };
  skillInstalled: { destination: string; scope: string } | null;
  environmentCheck: {
    gitRepo: boolean;
    nodeVersion: string;
    hasAgentBrowser: boolean;
    hasEgoBrowser: boolean;
    hasNpx: boolean;
  };
}

export function runInit(params: {
  cwd: string;
  projectName?: string;
  workspaceRoot?: string;
  backendRepo?: string;
  frontendRepo?: string;
  blackbox?: boolean;
  localSkill?: boolean;
  force?: boolean;
}): InitResult {
  const pkgRoot = findPackageRoot();
  const workspaceRoot = resolveDefaultWorkspaceRoot(
    params.cwd,
    params.workspaceRoot,
  );
  const projectName = params.projectName || basename(params.cwd);

  ensureDir(workspaceRoot);
  ensureDir(join(workspaceRoot, "runs"));
  ensureDir(join(workspaceRoot, "expectations"));
  ensureDir(join(workspaceRoot, "auth"));

  const createdFiles: string[] = [];
  const skippedFiles: string[] = [];

  const writeFromTemplate = (
    tmplRelPath: string,
    destPath: string,
    replacements: Record<string, string>,
    mode?: number,
  ) => {
    if (existsSync(destPath) && !params.force) {
      skippedFiles.push(destPath);
      return;
    }
    const tmplPath = join(pkgRoot, "templates", tmplRelPath);
    let content = readFileSync(tmplPath, "utf8");
    for (const [k, v] of Object.entries(replacements)) {
      content = content.replaceAll(k, v);
    }
    atomicWriteFile(destPath, content, mode);
    createdFiles.push(destPath);
  };

  const relWorkspace = workspaceRoot.startsWith(params.cwd)
    ? `./${relative(params.cwd, workspaceRoot) || "selftest"}`
    : workspaceRoot;

  const inGitRepo = isGitRepo(params.cwd);
  const explicitMulti = Boolean(params.backendRepo || params.frontendRepo);
  const repoMode: "none" | "single" | "multi" = params.blackbox
    ? "none"
    : explicitMulti
      ? "multi"
      : inGitRepo
        ? "single"
        : "none";

  let reposBlock = `  # 【可选】前后端分离双仓库模式（repo_mode 为 multi 时填写；纯黑盒 none 或单仓 single 留空）
  # repos:
  #   backend:
  #     path: ./backend-springboot
  #     base_branch: origin/main
  #   frontend:
  #     path: ./frontend-vue
  #     base_branch: origin/main`;

  if (repoMode === "multi") {
    const lines = ["  repos:"];
    if (params.backendRepo) {
      lines.push(
        "    backend:",
        `      path: "${params.backendRepo}"`,
        "      base_branch: origin/main",
      );
    }
    if (params.frontendRepo) {
      lines.push(
        "    frontend:",
        `      path: "${params.frontendRepo}"`,
        "      base_branch: origin/main",
      );
    }
    reposBlock = lines.join("\n");
  }

  writeFromTemplate("config.yaml.tmpl", join(workspaceRoot, "config.yaml"), {
    "{{PROJECT_NAME}}": projectName,
    "{{WORKSPACE_ROOT}}": relWorkspace,
    "{{REPO_MODE}}": repoMode,
    "{{REPOS_BLOCK}}": reposBlock,
    "{{E2E_OUTPUT_DIR}}": `${relWorkspace}/e2e`,
  });

  writeFromTemplate(
    "project-notes.md.tmpl",
    join(workspaceRoot, "project-notes.md"),
    {
      "{{PROJECT_NAME}}": projectName,
    },
  );

  let skillInstalled: { destination: string; scope: string } | null = null;
  const excludeEntries: string[] = [];

  if (workspaceRoot.startsWith(params.cwd)) {
    const rel = relative(params.cwd, workspaceRoot).replace(/\/+$/, "");
    if (rel && !rel.startsWith("..")) {
      excludeEntries.push(`${rel}/`);
    }
  }

  if (params.localSkill) {
    const installed = installSkill({ cwd: params.cwd, global: false });
    skillInstalled = {
      destination: installed.destination,
      scope: installed.scope,
    };
    excludeEntries.push(".agents/skills/selftest/");
  }

  const gitExclude =
    excludeEntries.length > 0
      ? ensureGitExclude(params.cwd, excludeEntries)
      : { updated: false, added: [], excludePath: null };

  return {
    workspaceRoot,
    createdFiles,
    skippedFiles,
    gitExclude,
    skillInstalled,
    environmentCheck: {
      gitRepo: isGitRepo(params.cwd),
      nodeVersion: process.version,
      hasAgentBrowser: commandExists("agent-browser"),
      hasEgoBrowser: commandExists("ego-browser"),
      hasNpx: commandExists("npx"),
    },
  };
}
