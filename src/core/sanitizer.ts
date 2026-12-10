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
  findings: SanitizeFinding[];
  clean: boolean;
}

const SCANNABLE_EXTENSIONS = new Set([
  ".md",
  ".txt",
  ".json",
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
];

function redactSnippet(lineText: string): string {
  const trimmed = lineText.trim();
  if (trimmed.length <= 12) return "***REDACTED***";
  return `${trimmed.slice(0, 8)}...***REDACTED***`;
}

function collectFiles(targetPath: string, out: string[]): void {
  const st = statSync(targetPath);
  if (st.isFile()) {
    out.push(targetPath);
    return;
  }
  if (st.isDirectory()) {
    for (const entry of readdirSync(targetPath)) {
      if (entry === "node_modules" || entry === ".git") continue;
      const full = join(targetPath, entry);
      const entryStat = statSync(full);
      if (entryStat.isDirectory()) {
        collectFiles(full, out);
      } else if (
        entryStat.isFile() &&
        SCANNABLE_EXTENSIONS.has(extname(entry).toLowerCase())
      ) {
        out.push(full);
      }
    }
  }
}

export function sanitizeScan(targetPath: string): SanitizeReport {
  if (!existsSync(targetPath)) {
    throw new Error(`Path not found for sanitize scan: ${targetPath}`);
  }

  const files: string[] = [];
  collectFiles(targetPath, files);
  const findings: SanitizeFinding[] = [];

  for (const file of files) {
    const content = readFileSync(file, "utf8");
    const lines = content.split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const lineText = lines[idx] ?? "";
      for (const rule of SECRET_RULES) {
        if (rule.regex.test(lineText)) {
          findings.push({
            file,
            line: idx + 1,
            rule: rule.name,
            snippet: redactSnippet(lineText),
          });
        }
      }
    }
  }

  return {
    scannedFiles: files.length,
    findings,
    clean: findings.length === 0,
  };
}
