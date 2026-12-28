import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, sep } from "node:path";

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
  ".htm",
  ".html",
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
    name: "generation-token",
    regex: /\b(?:generation|expected)[_-]?token["']?\s*[:=]\s*["']?(?!\[REDACTED\]|\*{3}|REDACTED|null\b)[\w.-]{6,}/i,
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

  const root = realpathSync(targetPath);
  const findings: SanitizeFinding[] = [];
  const activeDirs = new Set<string>(), scanned = new Set<string>();
  let scannedFiles = 0, skippedBinaryFiles = 0;

  function visit(file: string): void {
    try {
      const real = realpathSync(file);
      const rel = relative(root, real);
      if (isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep) || activeDirs.has(real)) {
        findings.push({ file, line: 0, rule: "unsafe-symlink", snippet: "链接越界或形成目录循环" });
        return;
      }
      if (scanned.has(real)) return;
      const info = statSync(real);
      if (!(info.mode & 0o444)) {
        findings.push({ file, line: 0, rule: "unreadable-file", snippet: "缺少读取权限" });
        return;
      }
      if (info.isDirectory()) {
        const entries = readdirSync(real);
        activeDirs.add(real);
        for (const entry of entries) {
          if (entry !== "node_modules" && entry !== ".git") visit(join(real, entry));
        }
        activeDirs.delete(real);
      } else if (info.isFile()) {
        if (!isScannableTextFile(real) && !isScannableTextFile(file)) {
          skippedBinaryFiles++;
          return;
        }
        const content = readFileSync(real, "utf8");
        findings.push(...scanTextForSecrets(content, file));
        scannedFiles++;
      }
      scanned.add(real);
    } catch {
      findings.push({ file, line: 0, rule: "unreadable-file", snippet: "文件、目录或链接不可读" });
    }
  }
  visit(targetPath);

  return { scannedFiles, skippedBinaryFiles, findings, clean: findings.length === 0 };
}
