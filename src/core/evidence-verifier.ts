import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { sanitizeScan, type SanitizeReport } from "./sanitizer.js";

export interface EvidenceLinkIssue {
  sourceFile: string;
  target: string;
  line: number;
  reason: string;
}

export interface PlaceholderFinding {
  sourceFile: string;
  line: number;
  snippet: string;
}

export interface EvidenceVerifyReport {
  ok: boolean;
  runDir: string;
  reportPath: string;
  checkedMarkdownFiles: string[];
  totalLocalLinks: number;
  validLinks: string[];
  missingLinks: EvidenceLinkIssue[];
  emptyFiles: EvidenceLinkIssue[];
  escapedPaths: EvidenceLinkIssue[];
  placeholders: PlaceholderFinding[];
  sanitize: SanitizeReport;
  warnings: string[];
}

const REPORT_PLACEHOLDER_PATTERNS: RegExp[] = [
  /<请用[^>\n]{2,80}>/,
  /<存在失败场景[^>\n]{2,120}>/,
  /<待补充[^>\n]{2,80}>/,
  /<待指定[^>\n]{2,80}>/,
  /<按需补充[^>\n]{2,120}>/,
  /<填写[^>\n]{2,80}>/,
];

export function scanReportPlaceholders(
  markdown: string,
  sourceFile: string,
): PlaceholderFinding[] {
  const findings: PlaceholderFinding[] = [];
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    for (const re of REPORT_PLACEHOLDER_PATTERNS) {
      const m = line.match(re);
      if (m?.[0]) {
        findings.push({
          sourceFile,
          line: i + 1,
          snippet: m[0],
        });
        break;
      }
    }
  }
  return findings;
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(rel)
  );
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

  const validLinks: string[] = [];
  const validSet = new Set<string>();
  const missingLinks: EvidenceLinkIssue[] = [];
  const emptyFiles: EvidenceLinkIssue[] = [];
  const escapedPaths: EvidenceLinkIssue[] = [];
  const placeholders: PlaceholderFinding[] = [];
  const warnings: string[] = [];

  const seenPerSource = new Set<string>();
  const visitedMd = new Set<string>();
  const checkedMarkdownFiles: string[] = [];
  const mdQueue: string[] = [reportPath];
  let totalLinksDiscovered = 0;

  while (mdQueue.length > 0) {
    const currentMdPath = mdQueue.shift()!;
    const realCurrentMd = realpathSync(currentMdPath);
    if (visitedMd.has(realCurrentMd)) continue;
    visitedMd.add(realCurrentMd);

    const sourceRel = relative(realRunDir, realCurrentMd);
    checkedMarkdownFiles.push(sourceRel);

    const currentDir = dirname(currentMdPath);
    const markdown = readFileSync(currentMdPath, "utf8");
    placeholders.push(...scanReportPlaceholders(markdown, sourceRel));
    const links = extractLocalMarkdownLinks(markdown);

    for (const link of links) {
      const dedupeKey = `${sourceRel}::${link.target}`;
      if (seenPerSource.has(dedupeKey)) continue;
      seenPerSource.add(dedupeKey);
      totalLinksDiscovered += 1;

      if (isAbsolute(link.target)) {
        escapedPaths.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: "Evidence link must be a relative path inside the run directory",
        });
        continue;
      }

      const resolved = resolve(currentDir, link.target);
      if (!isInsideDir(absRunDir, resolved)) {
        escapedPaths.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: "Path escapes the run directory boundary",
        });
        continue;
      }

      if (!existsSync(resolved)) {
        missingLinks.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: "Referenced evidence file does not exist",
        });
        continue;
      }

      const realResolved = realpathSync(resolved);
      if (!isInsideDir(realRunDir, realResolved)) {
        escapedPaths.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: "Symlink resolves outside the run directory boundary",
        });
        continue;
      }

      const st = statSync(realResolved);
      let readable = false;
      try {
        accessSync(realResolved, constants.R_OK);
        readable = Boolean(st.mode & 0o444);
      } catch { /* Do not queue unreadable Markdown for recursive verification. */ }
      if (!st.isFile() || !readable) {
        missingLinks.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: st.isFile() ? "Referenced file is unreadable" : "Referenced path is not a regular file",
        });
        continue;
      }

      if (st.size === 0) {
        emptyFiles.push({
          sourceFile: sourceRel,
          target: link.target,
          line: link.line,
          reason: "Evidence file is empty (0 bytes)",
        });
        continue;
      }

      const normalizedRel = relative(realRunDir, realResolved);
      if (!validSet.has(normalizedRel)) {
        validSet.add(normalizedRel);
        validLinks.push(normalizedRel);
      }

      // Recursively verify referenced detail/compare/addendum Markdown files inside runDir
      // (skip charter.md, which is a planning input rather than a round evidence artifact).
      if (
        extname(realResolved).toLowerCase() === ".md" &&
        basename(realResolved).toLowerCase() !== "charter.md" &&
        !visitedMd.has(realResolved)
      ) {
        mdQueue.push(resolved);
      }
    }
  }

  if (totalLinksDiscovered === 0) {
    warnings.push(
      `No local evidence file links found in ${reportPath}. Every pass/fail conclusion should attach evidence.`,
    );
  }

  const sanitize = sanitizeScan(absRunDir);

  if (placeholders.length > 0) {
    warnings.push(
      `发现 ${placeholders.length} 处未替换模板占位符：${placeholders
        .slice(0, 5)
        .map((p) => `${p.sourceFile}:L${p.line} ${p.snippet}`)
        .join("；")}`,
    );
  }

  const ok =
    missingLinks.length === 0 &&
    emptyFiles.length === 0 &&
    escapedPaths.length === 0 &&
    placeholders.length === 0 &&
    sanitize.clean;

  return {
    ok,
    runDir: absRunDir,
    reportPath,
    checkedMarkdownFiles,
    totalLocalLinks: seenPerSource.size,
    validLinks,
    missingLinks,
    emptyFiles,
    escapedPaths,
    placeholders,
    sanitize,
    warnings,
  };
}
