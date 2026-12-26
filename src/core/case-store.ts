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

export const CASE_ASSERTION_STATUSES = [
  "pass",
  "fail",
  "pending",
  "blocked",
] as const;

export type CaseAssertionStatus = (typeof CASE_ASSERTION_STATUSES)[number];

// A response path is relative to the archived JSON body. "$" means the body itself.
function validRequirement(rule: string): boolean {
  return /^(?:http|page|(?:json|array):(?:\$|[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*))$/u.test(rule)
    || /^(?:page:[\p{L}\p{N}_.-]+(?:@[\p{L}\p{N}_-]+)?|db:[\p{L}\p{N}_.-]+)$/u.test(rule)
    || /^(?:role:[\p{L}\p{N}_-]+|path:\/[\p{L}\p{N}_.~/-]*|(?:request|action):[\w.:-]{1,128})$/u.test(rule);
}

// An origin constraint alone cannot replace proof of an actual response.
export const EvidenceRequirements = z.array(z.string().refine(validRequirement)).min(1).refine(rules =>
  !rules.some(rule => /^(role|request|action|path):/.test(rule)) ||
    rules.some(rule => /^(http$|json:|array:)/.test(rule)));

export const CaseFollowUpSchema = z.object({
  reason: z.string().min(1),
  owner: z.string().min(1).optional(),
  next: z.string().min(1),
  done: z.string().min(1).optional(),
});

export type CaseFollowUp = z.infer<typeof CaseFollowUpSchema>;

export const CaseAssertionSchema = z.object({
  id: z.string().regex(/^A\d+$/).optional(),
  requirements: EvidenceRequirements.optional(),
  everDecided: z.boolean().optional(),
  requirementHistory: z.array(z.object({
    at: z.string().datetime(),
    reason: z.string().trim().min(1),
    before: z.union([EvidenceRequirements, z.tuple([z.literal("file")])]),
    after: EvidenceRequirements,
  })).optional(),
  text: z.string().min(1),
  status: z.enum(CASE_ASSERTION_STATUSES).default("pending"),
  followUp: CaseFollowUpSchema.optional(),
  blockedBy: z.string().min(1).optional(),
  reqs: z.array(z.string()).optional(),
  bindingHistory: z.array(z.object({
    at: z.string(), reason: z.string().min(1), before: z.array(z.string()), after: z.array(z.string()),
  })).optional(),
  evidence: z.array(CaseEvidenceSchema).optional(),
  note: z.string().optional(),
});

export type CaseAssertion = z.infer<typeof CaseAssertionSchema>;

const ASSERTION_STATUS_ALIASES: Record<string, CaseAssertionStatus> = {
  pass: "pass",
  passed: "pass",
  ok: "pass",
  通过: "pass",
  fail: "fail",
  failed: "fail",
  失败: "fail",
  pending: "pending",
  todo: "pending",
  untested: "pending",
  待测: "pending",
  未执行: "pending",
  blocked: "blocked",
  block: "blocked",
  阻塞: "blocked",
};

export function normalizeAssertionStatus(raw: string): CaseAssertionStatus {
  const key = raw.trim().toLowerCase();
  const mapped = ASSERTION_STATUS_ALIASES[raw.trim()] ?? ASSERTION_STATUS_ALIASES[key];
  if (!mapped) {
    throw new CliError(
      `Invalid assertion status "${raw}". Expected pass | fail | pending | blocked (or 通过/失败/待测/阻塞).`,
      2,
    );
  }
  return mapped;
}

/**
 * Parses `--check` expressions supporting both `"断言文本=pass"` and `"pass:断言文本"`.
 */
export function parseCheckSpec(raw: string): { text: string; status: CaseAssertionStatus } {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new CliError("Empty --check expression.", 2);
  }
  // Form 1: "<text>=<status>" (use last '=' so assertion text may contain '=')
  const lastEq = trimmed.lastIndexOf("=");
  if (lastEq > 0 && lastEq < trimmed.length - 1) {
    const right = trimmed.slice(lastEq + 1).trim();
    const key = right.toLowerCase();
    if (ASSERTION_STATUS_ALIASES[right] || ASSERTION_STATUS_ALIASES[key]) {
      const text = trimmed.slice(0, lastEq).trim();
      if (text) {
        return { text, status: normalizeAssertionStatus(right) };
      }
    }
  }
  // Form 2: "<status>:<text>"
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    const left = trimmed.slice(0, colonIdx).trim();
    const key = left.toLowerCase();
    if (ASSERTION_STATUS_ALIASES[left] || ASSERTION_STATUS_ALIASES[key]) {
      const text = trimmed.slice(colonIdx + 1).trim();
      if (text) {
        return { text, status: normalizeAssertionStatus(left) };
      }
    }
  }
  throw new CliError(
    `Invalid --check "${raw}". Use "<断言文本>=pass|fail|pending|blocked" or "pass|fail|pending|blocked:<断言文本>".`,
    2,
  );
}

/**
 * Automatically derives canonical 6-state scenario status from its assertions.
 */
export function deriveCaseStatusFromChecks(
  checks: CaseAssertion[],
): CanonicalCaseStatus {
  if (checks.length === 0) return "未执行";
  if (checks.some((c) => c.status === "fail")) return "失败";
  const passCount = checks.filter((c) => c.status === "pass").length;
  if (passCount === checks.length) return "通过";
  if (passCount > 0) return "部分覆盖";
  if (checks.some((c) => c.status === "blocked")) return "阻塞";
  return "未执行";
}

/**
 * Derives case-level verified/failed/partial REQ lists from assertion bindings.
 */
export function deriveCaseReqsFromChecks(checks: CaseAssertion[]): {
  verifiedReqs: string[];
  failedReqs: string[];
  partialReqs: string[];
  hasReqBindings: boolean;
} {
  const byReq = new Map<string, Set<CaseAssertionStatus>>();
  for (const c of checks) {
    for (const req of c.reqs ?? []) {
      const norm = req.trim().toUpperCase();
      if (!norm) continue;
      const set = byReq.get(norm) ?? new Set<CaseAssertionStatus>();
      set.add(c.status);
      byReq.set(norm, set);
    }
  }
  const verifiedReqs: string[] = [];
  const failedReqs: string[] = [];
  const partialReqs: string[] = [];
  for (const [req, statuses] of byReq.entries()) {
    if (statuses.has("fail")) {
      failedReqs.push(req);
    } else if (statuses.has("pass") && !statuses.has("pending") && !statuses.has("blocked")) {
      verifiedReqs.push(req);
    } else if (statuses.has("pass")) {
      partialReqs.push(req);
    }
  }
  return {
    verifiedReqs,
    failedReqs,
    partialReqs,
    hasReqBindings: byReq.size > 0,
  };
}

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
  checks: z.array(CaseAssertionSchema).optional(),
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
        ...(Array.isArray(item.checks)
          ? {
              checks: (item.checks as Array<Record<string, unknown>>)
                .filter((c) => c && typeof c === "object" && typeof c.text === "string" && c.text.trim())
                .map((c) => ({
                  id: c.id,
                  requirements: c.requirements,
                  ...(c.everDecided !== undefined ? { everDecided: c.everDecided } : {}),
                  ...(c.requirementHistory !== undefined ? { requirementHistory: c.requirementHistory } : {}),
                  text: String(c.text).trim(),
                  status: normalizeAssertionStatus(String(c.status ?? "pending")),
                  ...(c.followUp !== undefined ? { followUp: c.followUp } : {}),
                  ...(c.blockedBy !== undefined ? { blockedBy: c.blockedBy } : {}),
                  ...(Array.isArray(c.reqs) ? { reqs: c.reqs.map(String) } : {}),
                  ...(Array.isArray(c.bindingHistory) ? { bindingHistory: c.bindingHistory } : {}),
                  ...(Array.isArray(c.evidence) ? { evidence: c.evidence } : {}),
                  ...(typeof c.note === "string" && c.note.trim() ? { note: c.note.trim() } : {}),
                })),
            }
          : {}),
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
