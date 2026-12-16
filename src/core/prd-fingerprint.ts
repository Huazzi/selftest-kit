import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { PrdFingerprint } from "./schemas.js";

function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function collectFilesRecursive(dir: string, out: string[]): void {
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    if (name.startsWith(".") || name === "node_modules") continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectFilesRecursive(full, out);
    } else if (st.isFile()) {
      out.push(full);
    }
  }
}

/**
 * Computes deterministic SHA-256 fingerprints for one or more PRD files or directories.
 * Paths are normalized relative to `baseDir` when inside `baseDir`, else kept absolute.
 */
export function computePrdFingerprints(
  rawPaths: string[],
  baseDir: string,
): PrdFingerprint[] {
  const seen = new Set<string>();
  const results: PrdFingerprint[] = [];
  const normBase = resolve(baseDir);

  const normalizeLabel = (absPath: string): string => {
    const rel = relative(normBase, absPath).replaceAll("\\", "/");
    if (rel && !rel.startsWith("..") && !rel.startsWith("/")) {
      return rel;
    }
    return absPath.replaceAll("\\", "/");
  };

  for (const raw of rawPaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const abs = resolve(normBase, trimmed);
    if (!existsSync(abs)) continue;
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }

    const files: string[] = [];
    if (st.isDirectory()) {
      collectFilesRecursive(abs, files);
    } else if (st.isFile()) {
      files.push(abs);
    }

    for (const f of files) {
      const label = normalizeLabel(f);
      if (seen.has(label)) continue;
      seen.add(label);
      results.push({
        path: label,
        sha256: sha256File(f),
      });
    }
  }

  return results.sort((a, b) => a.path.localeCompare(b.path));
}
