import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sanitizeScan, type SanitizeReport } from "./sanitizer.js";

export interface EvidenceLinkIssue {
  target: string;
  line: number;
  reason: string;
}

export interface EvidenceVerifyReport {
  ok: boolean;
  runDir: string;
  reportPath: string;
  totalLocalLinks: number;
  validLinks: string[];
  missingLinks: EvidenceLinkIssue[];
  emptyFiles: EvidenceLinkIssue[];
  escapedPaths: EvidenceLinkIssue[];
  sanitize: SanitizeReport;
  warnings: string[];
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel);
}

/**
 * Extracts local relative Markdown link targets `[text](target)` and `![alt](target)`,
 * ignoring fenced code blocks and external URLs / anchors.
 */
export function extractLocalMarkdownLinks(
  markdown: string,
): Array<{ target: string; line: number }> {
  const results: Array<{ target: string; line: number }> = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;

  const linkRegex = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    linkRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(line)) !== null) {
      let rawTarget = (match[1] ?? "").trim();
      if (!rawTarget) continue;
      if (rawTarget.startsWith("<") && rawTarget.endsWith(">")) {
        rawTarget = rawTarget.slice(1, -1).trim();
      }
      // Skip external URLs, anchors, mailto, and file:// URIs
      if (
        /^(?:https?:|mailto:|file:|data:|javascript:)/i.test(rawTarget) ||
        rawTarget.startsWith("#")
      ) {
        continue;
      }
      // Strip #fragment and ?query
      const cleanTarget = rawTarget.split("#")[0]!.split("?")[0]!.trim();
      if (!cleanTarget) continue;
      try {
        results.push({ target: decodeURIComponent(cleanTarget), line: idx + 1 });
      } catch {
        results.push({ target: cleanTarget, line: idx + 1 });
      }
    }
  }

  return results;
}

export function verifyRunEvidence(params: {
  runDir: string;
  round: string;
  reportFileName?: string;
}): EvidenceVerifyReport {
  const absRunDir = resolve(params.runDir);
  const reportPath = params.reportFileName
    ? resolve(absRunDir, params.reportFileName)
    : join(absRunDir, `report-${params.round}.md`);

  if (!existsSync(reportPath)) {
    throw new Error(`Report file not found: ${reportPath}`);
  }

  const realRunDir = realpathSync(absRunDir);
  const reportDir = dirname(reportPath);
  const markdown = readFileSync(reportPath, "utf8");
  const links = extractLocalMarkdownLinks(markdown);

  const validLinks: string[] = [];
  const missingLinks: EvidenceLinkIssue[] = [];
  const emptyFiles: EvidenceLinkIssue[] = [];
  const escapedPaths: EvidenceLinkIssue[] = [];
  const warnings: string[] = [];
  const seen = new Set<string>();

  for (const link of links) {
    const key = `${link.target}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (isAbsolute(link.target)) {
      escapedPaths.push({
        target: link.target,
        line: link.line,
        reason: "Evidence link must be a relative path inside the run directory",
      });
      continue;
    }

    const resolved = resolve(reportDir, link.target);
    if (!isInsideDir(absRunDir, resolved)) {
      escapedPaths.push({
        target: link.target,
        line: link.line,
        reason: "Path escapes the run directory boundary",
      });
      continue;
    }

    if (!existsSync(resolved)) {
      missingLinks.push({
        target: link.target,
        line: link.line,
        reason: "Referenced evidence file does not exist",
      });
      continue;
    }

    const realResolved = realpathSync(resolved);
    if (!isInsideDir(realRunDir, realResolved)) {
      escapedPaths.push({
        target: link.target,
        line: link.line,
        reason: "Symlink resolves outside the run directory boundary",
      });
      continue;
    }

    const st = statSync(realResolved);
    if (!st.isFile()) {
      missingLinks.push({
        target: link.target,
        line: link.line,
        reason: "Referenced path is not a regular file",
      });
      continue;
    }

    if (st.size === 0) {
      emptyFiles.push({
        target: link.target,
        line: link.line,
        reason: "Evidence file is empty (0 bytes)",
      });
      continue;
    }

    validLinks.push(link.target);
  }

  if (links.length === 0) {
    warnings.push(
      `No local evidence file links found in ${reportPath}. Every pass/fail conclusion should attach evidence.`,
    );
  }

  const sanitize = sanitizeScan(absRunDir);

  const ok =
    missingLinks.length === 0 &&
    emptyFiles.length === 0 &&
    escapedPaths.length === 0 &&
    sanitize.clean;

  return {
    ok,
    runDir: absRunDir,
    reportPath,
    totalLocalLinks: seen.size,
    validLinks,
    missingLinks,
    emptyFiles,
    escapedPaths,
    sanitize,
    warnings,
  };
}
