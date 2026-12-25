import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export interface SanitizeFinding {
  file: string;
  line: number;
  rule: string;
  snippet: string;
}

export interface SanitizeReport {
  scannedFiles: number;
  skippedBinaryFiles: number;
  findings: SanitizeFinding[];
  clean: boolean;
}

const SCANNABLE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".sql",
  ".log",
  ".har",
  ".toml",
]);

interface SecretRule {
  name: string;
  regex: RegExp;
}

const SECRET_RULES: SecretRule[] = [
  {
    name: "bearer-token",
    regex: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  },
  {
    name: "jwt-token",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  },
  {
    name: "db-dsn-password",
    regex: /(?:mysql|postgres|postgresql|mariadb|mongodb|redis):\/\/[^/\s:@]+:[^/\s@]{3,}@/i,
  },
  {
    name: "private-key-block",
    regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
  },
  {
    name: "credential-assignment",
    regex:
      /(?:password|passwd|db_password|api_key|apikey|secret_key|access_token|refresh_token|client_secret)\s*[:=]\s*["']?(?!\$\{|<|\*{3}|REDACTED|null\b|""|'')[^\s"',;]{6,}/i,
  },
  {
    name: "cookie-header",
    regex: /(?:^|[\s"])(?:Cookie|Set-Cookie)\s*[:=]\s*[^\n]{16,}/i,
  },
  {
    name: "cn-mobile-in-sensitive-field",
    regex:
      /(?:phone|mobile|tel|telephone|username|user_name|account|login_name|loginName|contact)["']?\s*[:=]\s*["']?1[3-9]\d{9}\b/i,
  },
];

export function containsSecret(text: string) {
  return SECRET_RULES.some(rule => rule.regex.test(text));
}

function redactSnippet(lineText: string): string {
  const trimmed = lineText.trim();
  if (trimmed.length <= 12) return "***REDACTED***";
  return `${trimmed.slice(0, 8)}...***REDACTED***`;
}

function collectFiles(
  targetPath: string,
  out: string[],
  counters: { skippedBinaryFiles: number },
): void {
  const st = statSync(targetPath);
  if (st.isFile()) {
    if (SCANNABLE_EXTENSIONS.has(extname(targetPath).toLowerCase())) {
      out.push(targetPath);
    } else {
      counters.skippedBinaryFiles += 1;
    }
    return;
  }
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(targetPath, entry);
      const entryStat = statSync(full);
      if (entryStat.isDirectory()) {
        collectFiles(full, out, counters);
      } else if (entryStat.isFile()) {
        if (SCANNABLE_EXTENSIONS.has(extname(entry).toLowerCase())) {
          out.push(full);
        } else {
          counters.skippedBinaryFiles += 1;
        }
      }
    }
  }
}

export function isScannableTextFile(filePath: string): boolean {
  return SCANNABLE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

export function scanTextForSecrets(
  content: string,
  virtualFileName: string,
): SanitizeFinding[] {
  const findings: SanitizeFinding[] = [];
  const lines = content.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx] ?? "";
    for (const rule of SECRET_RULES) {
      if (rule.regex.test(lineText)) {
        findings.push({
          file: virtualFileName,
          line: idx + 1,
          rule: rule.name,
          snippet: redactSnippet(lineText),
        });
      }
    }
  }
  return findings;
}

const LOCAL_ABS_PATH_RE =
  /(?:file:\/\/)?(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/[^\s`'"<>)\]}，。；、]+|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\[^\s`'"<>)\]}，。；、]+)/g;

export function detectLocalAbsolutePaths(content: string): string[] {
  return Array.from(new Set(content.match(LOCAL_ABS_PATH_RE) ?? []));
}

export function cleanLocalAbsolutePaths(content: string): {
  cleaned: string;
  replacedCount: number;
} {
  let replacedCount = 0;
  const cleaned = content.replace(LOCAL_ABS_PATH_RE, (match) => {
    replacedCount += 1;
    const normalized = match.replace(/^file:\/\//, "").replace(/\\/g, "/");
    // Preserve project-relative tail if a standard source or evidence path is visible
    const tailMatch = normalized.match(
      /\/((?:src|ui|tests|evidence|backend|frontend)\/.+)$/,
    );
    if (tailMatch) return tailMatch[1]!;
    const parts = normalized.split("/").filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1]! : "<local-path>";
  });
  return { cleaned, replacedCount };
}

export function isForbiddenExportRelPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.includes("..")) {
    return true;
  }
  const lower = normalized.toLowerCase();
  if (
    lower === "dbhub.toml" ||
    lower.endsWith("/dbhub.toml") ||
    lower.startsWith("auth/") ||
    lower.includes("/auth/") ||
    lower.startsWith(".vars/") ||
    lower.includes("/.vars/") ||
    /(?:^|\/)\.env(?:\.|$)/.test(lower)
  ) {
    return true;
  }
  return false;
}

export function sanitizeScan(targetPath: string): SanitizeReport {
  if (!existsSync(targetPath)) {
    throw new Error(`Path not found for sanitize scan: ${targetPath}`);
  }

  const files: string[] = [];
  const counters = { skippedBinaryFiles: 0 };
  collectFiles(targetPath, files, counters);
  const findings: SanitizeFinding[] = [];

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    findings.push(...scanTextForSecrets(content, file));
  }

  return {
    scannedFiles: files.length,
    skippedBinaryFiles: counters.skippedBinaryFiles,
    findings,
    clean: findings.length === 0,
  };
}
