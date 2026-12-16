import {
  loadConfig,
  resolveEffectiveRepoMode,
  resolveTargetRepos,
} from "../core/config.js";
import { analyzeDiff, type DispatchAnalysis } from "../core/diff-analyzer.js";
import {
  type DiffFileEntry,
  getCurrentBranch,
  getDiffFiles,
  getHeadCommit,
} from "../core/git.js";
import type { RepoMode } from "../core/schemas.js";

export interface RepoDispatchSummary {
  role: "single" | "backend" | "frontend";
  path: string;
  branch: string;
  commit: string;
  baseRef: string;
  changedCount: number;
}

export interface DispatchCommandResult {
  repoMode: RepoMode;
  branch: string;
  commit: string;
  baseRef: string;
  repos: RepoDispatchSummary[];
  analysis: DispatchAnalysis;
}

export function runDispatchAnalyze(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  baseRef?: string;
}): DispatchCommandResult {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });

  const repoMode = resolveEffectiveRepoMode(loaded);
  const targets = resolveTargetRepos(loaded, params.baseRef);

  // Pure black-box mode (no local repository attached)
  if (repoMode === "none" || targets.length === 0) {
    return {
      repoMode: "none",
      branch: "blackbox",
      commit: "none",
      baseRef: "none",
      repos: [],
      analysis: {
        changeType: "none",
        conservativeEscalation: false,
        escalationReasons: [],
        escalationMatchedFiles: [],
        defaultEntry: loaded.config.browser.enabled ? "browser" : "api-tests",
        recommendedCapabilities: {
          api: Boolean(loaded.config.env.api_base_url),
          db: loaded.config.database.enabled,
          ui: loaded.config.browser.enabled,
        },
        summary: {
          totalFiles: 0,
          backendFiles: [],
          frontendFiles: [],
          testFiles: [],
          otherFiles: [],
        },
      },
    };
  }

  const allDiffFiles: DiffFileEntry[] = [];
  const repoSummaries: RepoDispatchSummary[] = [];

  for (const target of targets) {
    const files = getDiffFiles(target.path, target.baseBranch).map((f) => ({
      ...f,
      role: target.role,
    }));
    allDiffFiles.push(...files);
    repoSummaries.push({
      role: target.role,
      path: target.path,
      branch: getCurrentBranch(target.path),
      commit: getHeadCommit(target.path),
      baseRef: target.baseBranch,
      changedCount: files.length,
    });
  }

  const analysis = analyzeDiff(allDiffFiles, loaded.config);

  const isSingle =
    repoSummaries.length === 1 && repoSummaries[0]?.role === "single";
  const branch = isSingle
    ? repoSummaries[0]!.branch
    : repoSummaries.map((r) => `${r.role}:${r.branch}`).join(" | ");
  const commit = isSingle
    ? repoSummaries[0]!.commit
    : repoSummaries.map((r) => `${r.role}:${r.commit}`).join(" | ");
  const baseRef = isSingle
    ? repoSummaries[0]!.baseRef
    : repoSummaries.map((r) => `${r.role}:${r.baseRef}`).join(" | ");

  return {
    repoMode,
    branch,
    commit,
    baseRef,
    repos: repoSummaries,
    analysis,
  };
}
