import { loadConfig, resolveTargetRepos } from "../core/config.js";
import { analyzeDiff, type DispatchAnalysis } from "../core/diff-analyzer.js";
import {
  type DiffFileEntry,
  getCurrentBranch,
  getDiffFiles,
  getHeadCommit,
} from "../core/git.js";

export interface RepoDispatchSummary {
  role: "single" | "backend" | "frontend";
  path: string;
  branch: string;
  commit: string;
  baseRef: string;
  changedCount: number;
}

export interface DispatchCommandResult {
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

  const targets = resolveTargetRepos(loaded, params.baseRef);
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
    branch,
    commit,
    baseRef,
    repos: repoSummaries,
    analysis,
  };
}
