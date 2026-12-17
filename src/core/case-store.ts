import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { z } from "zod";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

export const CANONICAL_CASE_STATUSES = [
  "通过",
  "失败",
  "部分覆盖",
  "阻塞",
  "未执行",
  "待确认",
] as const;

export type CanonicalCaseStatus = (typeof CANONICAL_CASE_STATUSES)[number];

const STATUS_ALIASES: Record<string, CanonicalCaseStatus> = {
  通过: "通过",
  pass: "通过",
  passed: "通过",
  失败: "失败",
  fail: "失败",
  failed: "失败",
  偏离: "失败",
  偏离预期: "失败",
  deviated: "失败",
  部分覆盖: "部分覆盖",
  部分通过: "部分覆盖",
  partial: "部分覆盖",
  阻塞: "阻塞",
  blocked: "阻塞",
  未执行: "未执行",
  未覆盖: "未执行",
  暂缓: "未执行",
  untested: "未执行",
  skip: "未执行",
  待确认: "待确认",
  pending: "待确认",
};

export function normalizeCanonicalCaseStatus(raw: string): CanonicalCaseStatus {
  const key = raw.trim().toLowerCase();
  const mapped = STATUS_ALIASES[raw.trim()] ?? STATUS_ALIASES[key];
  if (!mapped) {
    throw new CliError(
      `Invalid case status "${raw}". Expected one of: ${CANONICAL_CASE_STATUSES.join(" | ")} (or pass/fail/partial/blocked/untested/pending).`,
      2,
    );
  }
  return mapped;
}

export const CaseEvidenceSchema = z.object({
  label: z.string().min(1),
  path: z.string().min(1),
});

export const CaseFollowUpSchema = z.object({
  reason: z.string().min(1),
  owner: z.string().min(1),
  next: z.string().min(1),
  done: z.string().min(1),
});

export const StoredCaseResultSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  layer: z.string().optional(),
  status: z.enum(CANONICAL_CASE_STATUSES),
  expectationSource: z.string().optional(),
  mappedReqs: z.array(z.string()).optional(),
  dimensions: z.array(z.string()).optional(),
  verifiedReqs: z.array(z.string()).optional(),
  failedReqs: z.array(z.string()).optional(),
  partialReqs: z.array(z.string()).optional(),
  actualAndGaps: z.string().default(""),
  evidence: z.array(CaseEvidenceSchema).default([]),
  followUp: CaseFollowUpSchema.optional(),
  updatedAt: z.string().optional(),
});

export type StoredCaseResult = z.infer<typeof StoredCaseResultSchema>;

export const CaseResultsFileSchema = z.object({
  round: z.string().optional(),
  updatedAt: z.string().optional(),
  cases: z.array(StoredCaseResultSchema).default([]),
});

export type CaseResultsFile = z.infer<typeof CaseResultsFileSchema>;

export function caseResultsFilePath(runDir: string, round: string): string {
  return join(runDir, `case-results-${round}.json`);
}

export function parseEvidenceSpecs(
  rawSpecs: string[],
  round: string,
  runDir?: string,
): Array<{ label: string; path: string }> {
  const out: Array<{ label: string; path: string }> = [];
  for (const raw of rawSpecs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    let label = "";
    let target = trimmed;
    if (eqIdx > 0) {
      label = trimmed.slice(0, eqIdx).trim();
      target = trimmed.slice(eqIdx + 1).trim();
    }
    if (!target) {
      throw new CliError(
        `Invalid --evidence "${raw}". Expected "label=evidence/${round}/file.png" or "evidence/${round}/file.png".`,
        2,
      );
    }
    const normalizedPath =
      target.includes("/") || (runDir && existsSync(join(runDir, target)))
        ? target
        : `evidence/${round}/${target}`;
    out.push({
      label: label || basename(normalizedPath),
      path: normalizedPath,
    });
  }
  return out;
}

export function loadCaseResultsFile(
  runDir: string,
  round: string,
): CaseResultsFile {
  const filePath = caseResultsFilePath(runDir, round);
  if (!existsSync(filePath)) {
    return { round, cases: [] };
  }
  const raw = JSON.parse(readFileSync(filePath, "utf8")) as {
    round?: string;
    updatedAt?: string;
    cases?: Array<Record<string, unknown>>;
  };
  const normalizedCases: StoredCaseResult[] = [];
  for (const item of raw.cases ?? []) {
    const id = String(item.id ?? item.caseId ?? "").trim();
    if (!id) continue;
    const statusRaw = String(item.status ?? item.result ?? "未执行");
    const status = normalizeCanonicalCaseStatus(statusRaw);
    const evList: Array<{ label: string; path: string }> = [];
    for (const ev of (Array.isArray(item.evidence) ? item.evidence : []) as Array<
      string | { label?: string; path?: string; target?: string }
    >) {
      if (typeof ev === "string" && ev.trim()) {
        const trimmedEv = ev.trim();
        const p =
          trimmedEv.includes("/") || existsSync(join(runDir, trimmedEv))
            ? trimmedEv
            : `evidence/${round}/${trimmedEv}`;
        evList.push({ label: basename(p), path: p });
      } else if (ev && typeof ev === "object") {
        const rawP = String(ev.path ?? ev.target ?? "").trim();
        if (rawP) {
          const p =
            rawP.includes("/") || existsSync(join(runDir, rawP))
              ? rawP
              : `evidence/${round}/${rawP}`;
          evList.push({
            label: String(ev.label ?? "").trim() || basename(p),
            path: p,
          });
        }
      }
    }
    normalizedCases.push(
      StoredCaseResultSchema.parse({
        id,
        ...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
        ...(typeof item.layer === "string" && item.layer ? { layer: item.layer } : {}),
        status,
        ...(typeof (item.expectationSource ?? item.source) === "string" &&
        String(item.expectationSource ?? item.source).trim()
          ? { expectationSource: String(item.expectationSource ?? item.source).trim() }
          : {}),
        ...(Array.isArray(item.mappedReqs) ? { mappedReqs: item.mappedReqs } : {}),
        ...(Array.isArray(item.dimensions) ? { dimensions: item.dimensions } : {}),
        ...(Array.isArray(item.verifiedReqs) ? { verifiedReqs: item.verifiedReqs } : {}),
        ...(Array.isArray(item.failedReqs) ? { failedReqs: item.failedReqs } : {}),
        ...(Array.isArray(item.partialReqs) ? { partialReqs: item.partialReqs } : {}),
        actualAndGaps: String(item.actualAndGaps ?? item.summary ?? item.notes ?? "").trim(),
        evidence: evList,
        ...(item.followUp && typeof item.followUp === "object"
          ? { followUp: item.followUp }
          : {}),
        ...(typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {}),
      }),
    );
  }
  return {
    round: raw.round ?? round,
    updatedAt: raw.updatedAt,
    cases: normalizedCases,
  };
}

export function upsertCaseResult(
  runDir: string,
  round: string,
  incoming: StoredCaseResult,
): { filePath: string; file: CaseResultsFile; replaced: boolean } {
  const parsed = StoredCaseResultSchema.parse({
    ...incoming,
    updatedAt: new Date().toISOString(),
  });
  const file = loadCaseResultsFile(runDir, round);
  const idx = file.cases.findIndex((c) => c.id === parsed.id);
  let replaced = false;
  if (idx >= 0) {
    file.cases[idx] = parsed;
    replaced = true;
  } else {
    file.cases.push(parsed);
  }
  file.round = round;
  file.updatedAt = parsed.updatedAt;
  ensureDir(runDir);
  const filePath = caseResultsFilePath(runDir, round);
  atomicWriteFile(filePath, `${JSON.stringify(file, null, 2)}\n`);
  return { filePath, file, replaced };
}
