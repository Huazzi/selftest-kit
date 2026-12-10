import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";

export interface DiffFileEntry {
  status: string;
  path: string;
  role?: "single" | "backend" | "frontend";
}

function runGitRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runGit(cwd: string, args: string[]): string {
  return runGitRaw(cwd, args).trim();
}

export function isGitRepo(cwd: string): boolean {
  try {
    return runGit(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true";
  } catch {
    return false;
  }
}

export function getCurrentBranch(cwd: string): string {
  try {
    const branch = runGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    return branch || "HEAD";
  } catch {
    return "unknown";
  }
}

export function getHeadCommit(cwd: string): string {
  try {
    return runGit(cwd, ["rev-parse", "--short", "HEAD"]) || "unknown";
  } catch {
    return "unknown";
  }
}

export function refExists(cwd: string, ref: string): boolean {
  try {
    runGit(cwd, ["rev-parse", "--verify", "--quiet", ref]);
    return true;
  } catch {
    return false;
  }
}

export function getDiffFiles(cwd: string, baseRef?: string): DiffFileEntry[] {
  const map = new Map<string, string>();

  // 1. Committed changes vs baseRef (if baseRef exists)
  if (baseRef && refExists(cwd, baseRef)) {
    try {
      const out = runGit(cwd, ["diff", "--name-status", `${baseRef}...HEAD`]);
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        const status = parts[0]?.trim() ?? "M";
        const filePath = (parts[2] ?? parts[1] ?? "").trim();
        if (filePath) map.set(filePath, status);
      }
    } catch {
      // ignore if repo has no common ancestor or initial commit
    }
  }

  // 2. Uncommitted working tree + staged + untracked changes
  // Use runGitRaw to preserve the leading status column (e.g. " M path")!
  try {
    const statusOut = runGitRaw(cwd, ["status", "--porcelain"]);
    for (const line of statusOut.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const statusCode = line.slice(0, 2).trim() || "M";
      let filePath = line.slice(3).trim();
      const arrowIdx = filePath.indexOf(" -> ");
      if (arrowIdx >= 0) {
        filePath = filePath.slice(arrowIdx + 4).trim();
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }
      if (filePath && !filePath.startsWith("selftest/")) {
        map.set(filePath, statusCode);
      }
    }
  } catch {
    // not a git repo or git unavailable
  }

  return Array.from(map.entries())
    .map(([path, status]) => ({ path, status }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function ensureGitExclude(
  cwd: string,
  entries: string[],
): { updated: boolean; added: string[]; excludePath: string | null } {
  if (!isGitRepo(cwd)) {
    return { updated: false, added: [], excludePath: null };
  }

  const gitDirRaw = runGit(cwd, ["rev-parse", "--git-dir"]);
  const gitDir = gitDirRaw.startsWith("/") ? gitDirRaw : join(cwd, gitDirRaw);
  const infoDir = join(gitDir, "info");
  const excludePath = join(infoDir, "exclude");
  ensureDir(infoDir);

  const existing = existsSync(excludePath)
    ? readFileSync(excludePath, "utf8")
    : "";
  const lines = new Set(
    existing
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean),
  );

  const added: string[] = [];
  for (const entry of entries) {
    if (!lines.has(entry)) {
      added.push(entry);
    }
  }

  if (added.length === 0) {
    return { updated: false, added: [], excludePath };
  }

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  const header = existing.includes("# selftest-kit")
    ? ""
    : "\n# selftest-kit (local only, do not commit)\n";
  const nextContent = `${existing}${prefix}${header}${added.join("\n")}\n`;
  atomicWriteFile(excludePath, nextContent);
  return { updated: true, added, excludePath };
}
