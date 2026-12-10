import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function ensureDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true });
}

export function atomicWriteFile(
  filePath: string,
  content: string,
  mode?: number,
): void {
  const dir = dirname(filePath);
  ensureDir(dir);
  const tmpPath = join(
    dir,
    `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  writeFileSync(tmpPath, content, { encoding: "utf8", mode });
  renameSync(tmpPath, filePath);
}

export function readTextIfExists(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return readFileSync(filePath, "utf8");
}

export function findPackageRoot(): string {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const pkgPath = join(current, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
          name?: string;
        };
        if (pkg.name === "selftest-kit") {
          return current;
        }
      } catch {
        // continue climbing
      }
    }
    const parent = resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  throw new Error("Unable to locate selftest-kit package root.");
}
