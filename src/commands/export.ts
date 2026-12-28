import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../core/config.js";
import {
  inferEvidenceKind,
  ImpactKindSchema,
  loadDefectsFile,
  normalizeDefectSeverity,
  normalizeDefectSide,
  normalizeDefectStatus,
  resolveRoundDefects,
  StoredDefectSchema,
  upsertDefect,
  type DefectEvidence,
  type StoredDefect,
} from "../core/defect-store.js";
import { exportVersion } from "../core/export-delivery.js";
import { buildBugsExport } from "../core/export-bugs.js";
import {
  buildOverviewExport,
  type OverviewImageMode,
} from "../core/export-overview.js";
import { findRunDir, loadRunFile, saveRunFile } from "../core/run-store.js";
import { syncReportStatusBlock } from "../core/report-status.js";
import { RoundVerdictSchema } from "../core/schemas.js";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

function splitCsv(raw?: string): string[] {
  if (!raw) return [];
  return raw
    .split(/[、,，\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseBugEvidenceSpecs(specs: string[], round: string): DefectEvidence[] {
  const out: DefectEvidence[] = [];
  for (const raw of specs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    let label = "";
    let relPath = "";
    if (eq > 0 && eq < trimmed.length - 1) {
      label = trimmed.slice(0, eq).trim();
      relPath = trimmed.slice(eq + 1).trim();
    } else {
      relPath = trimmed;
      label = trimmed.split("/").pop() || trimmed;
    }
    if (!relPath.includes("/") && !relPath.startsWith("evidence/")) {
      relPath = `evidence/${round}/${relPath}`;
    }
    out.push({
      label,
      path: relPath,
      kind: inferEvidenceKind(relPath, label),
    });
  }
  return out;
}

export function runBugCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  list?: boolean;
  file?: string;
  id?: string;
  title?: string;
  severity?: string;
  status?: string;
  side?: string;
  cases?: string;
  reqs?: string;
  dimensions?: string;
  impact?: string;
  impactKind?: string;
  prdRef?: string;
  prdExcerpt?: string;
  preconditions?: string;
  roles?: string;
  routes?: string[];
  apis?: string[];
  steps?: string[];
  dataNote?: string;
  expected?: string;
  actual?: string;
  acceptance?: string[];
  evidence?: string[];
  codeHint?: string;
  codeFiles?: string[];
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  if (params.list) {
    const resolved = resolveRoundDefects({ runDir, round: params.round });
    return {
      mode: "list" as const,
      runId: runFile.runId,
      round: params.round,
      source: resolved.source,
      count: resolved.defects.length,
      defects: resolved.defects,
    };
  }

  let incoming: StoredDefect;
  if (params.file) {
    if (params.impactKind !== undefined) throw new CliError("Set impactKind in the complete --file object.", 2);
    const abs = resolve(params.cwd, params.file);
    if (!existsSync(abs)) {
      throw new CliError(`Defect JSON file not found: ${abs}`, 2);
    }
    const raw = JSON.parse(readFileSync(abs, "utf8"));
    const parsed = StoredDefectSchema.safeParse(raw);
    if (!parsed.success) {
      const fields = parsed.error.issues.map(issue => issue.path.join(".") || "defect");
      throw new CliError("Invalid defect --file fields: " + fields.join(", "), 2);
    }
    incoming = parsed.data;
  } else {
    if (!params.id?.trim()) {
      throw new CliError("Provide --id <BUG-01> (or --file <defect.json> or --list).", 2);
    }
    const bugId = params.id.trim().toUpperCase();
    const existingFile = loadDefectsFile(runDir, params.round);
    const existing = existingFile?.defects.find((d) => d.id.toUpperCase() === bugId);

    const title = params.title?.trim() || existing?.title;
    if (!title) {
      throw new CliError("Provide --title when creating a new defect.", 2);
    }

    const newEv = parseBugEvidenceSpecs(params.evidence ?? [], params.round);
    const mergedEv = [...(existing?.evidence ?? [])];
    for (const ev of newEv) {
      const idx = mergedEv.findIndex((x) => x.path === ev.path);
      if (idx >= 0) mergedEv[idx] = ev;
      else mergedEv.push(ev);
    }

    const hasCodeHint = Boolean(
      params.codeHint?.trim() || (params.codeFiles && params.codeFiles.length > 0),
    );

    const kind = ImpactKindSchema.optional().safeParse(params.impactKind);
    if (!kind.success) throw new CliError("Expected --impact-kind " + ImpactKindSchema.options.join(" | "), 2);
    incoming = {
      id: bugId,
      title,
      severity: params.severity
        ? normalizeDefectSeverity(params.severity)
        : (existing?.severity ?? "P2"),
      status: params.status
        ? normalizeDefectStatus(params.status)
        : (existing?.status ?? "open"),
      side: params.side
        ? normalizeDefectSide(params.side)
        : (existing?.side ?? "unknown"),
      cases:
        params.cases !== undefined
          ? splitCsv(params.cases).map((s) => s.toUpperCase())
          : (existing?.cases ?? []),
      reqs:
        params.reqs !== undefined
          ? splitCsv(params.reqs).map((s) => s.toUpperCase())
          : (existing?.reqs ?? []),
      dimensions:
        params.dimensions !== undefined
          ? splitCsv(params.dimensions).map((s) => s.toUpperCase())
          : (existing?.dimensions ?? []),
      impact: params.impact?.trim() ?? existing?.impact ?? "",
      impactKind: kind.data ?? existing?.impactKind,
      prdBasis: {
        ref: params.prdRef?.trim() ?? existing?.prdBasis.ref ?? "",
        excerpt: params.prdExcerpt?.trim() ?? existing?.prdBasis.excerpt ?? "",
      },
      repro: {
        preconditions: params.preconditions?.trim() ?? existing?.repro.preconditions ?? "",
        roles:
          params.roles !== undefined
            ? splitCsv(params.roles)
            : (existing?.repro.roles ?? []),
        routes:
          params.routes && params.routes.length > 0
            ? params.routes.map((r) => r.trim()).filter(Boolean)
            : (existing?.repro.routes ?? []),
        apis:
          params.apis && params.apis.length > 0
            ? params.apis.map((a) => a.trim()).filter(Boolean)
            : (existing?.repro.apis ?? []),
        steps:
          params.steps && params.steps.length > 0
            ? params.steps.map((s) => s.trim()).filter(Boolean)
            : (existing?.repro.steps ?? []),
        dataNote: params.dataNote?.trim() ?? existing?.repro.dataNote ?? "",
      },
      expected: params.expected?.trim() ?? existing?.expected ?? "",
      actual: params.actual?.trim() ?? existing?.actual ?? "",
      acceptance:
        params.acceptance && params.acceptance.length > 0
          ? params.acceptance.map((a) => a.trim()).filter(Boolean)
          : (existing?.acceptance ?? []),
      evidence: mergedEv,
      codeHints: hasCodeHint
        ? {
            inspected: true,
            summary: params.codeHint?.trim() ?? existing?.codeHints.summary ?? null,
            files:
              params.codeFiles && params.codeFiles.length > 0
                ? params.codeFiles.map((f) => f.trim()).filter(Boolean)
                : (existing?.codeHints.files ?? []),
          }
        : (existing?.codeHints ?? { inspected: false, summary: null, files: [] }),
    };
  }

  const res = upsertDefect(runDir, params.round, incoming);
  syncReportStatusBlock(runDir, roundObj, "facts");
  return {
    mode: "upsert" as const,
    runId: runFile.runId,
    round: params.round,
    filePath: res.filePath,
    created: res.created,
    defect: res.defect,
    totalDefects: res.file.defects.length,
  };
}

export function runVerdictCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  recommendation: string;
  headline: string;
  reasons?: string[];
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  const recNorm = params.recommendation.trim().toLowerCase();
  const mappedRec =
    recNorm === "pass" || recNorm === "可提测" || recNorm === "建议提测"
      ? "pass"
      : recNorm === "conditional" || recNorm === "有风险提测" || recNorm === "有条件提测"
        ? "conditional"
        : recNorm === "block" || recNorm === "不建议提测"
          ? "block"
          : null;
  if (!mappedRec) {
    throw new CliError(
      `Invalid --recommendation "${params.recommendation}". Expected pass | conditional | block.`,
      2,
    );
  }

  const verdict = RoundVerdictSchema.parse({
    recommendation: mappedRec,
    headline: params.headline.trim(),
    reasons: (params.reasons ?? []).map((r) => r.trim()).filter(Boolean),
  });
  roundObj.verdict = verdict;
  saveRunFile(runDir, runFile);
  syncReportStatusBlock(runDir, roundObj, "facts");

  return {
    runId: runFile.runId,
    round: params.round,
    verdict,
  };
}

export function exportOverviewCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  format?: "html" | "text";
  expectedRevision?: string;
  images?: OverviewImageMode;
  out?: string;
  dryRun?: boolean;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const format = params.format ?? "html";
  const result = buildOverviewExport({
    runDir,
    round: params.round,
    config: loaded.config,
    expectedRevision: params.expectedRevision,
    images: format === "text" ? "none" : params.images ?? "defects",
  });

  if (format === "text") {
    let outPath: string | null = null;
    if (params.out && !params.dryRun) {
      outPath = resolve(params.cwd, params.out);
      ensureDir(dirname(outPath));
      atomicWriteFile(outPath, `${result.textSummary}\n`);
    }
    return {
      format: "text" as const,
      delivery: exportVersion(result.delivery),
      dryRun: Boolean(params.dryRun),
      outPath,
      fileName: result.fileName.replace(/\.html$/i, ".txt"),
      textSummary: result.textSummary,
      defectCount: result.defectCount,
      pendingCount: result.pendingCount,
      safety: result.safety,
    };
  }

  const defaultOut = join(runDir, "exports", result.fileName);
  const outPath = params.out ? resolve(params.cwd, params.out) : defaultOut;
  if (!params.dryRun) {
    ensureDir(dirname(outPath));
    atomicWriteFile(outPath, result.html);
  }

  return {
    format: "html" as const,
    delivery: exportVersion(result.delivery),
    dryRun: Boolean(params.dryRun),
    outPath,
    fileName: result.fileName,
    estimatedBytes: result.estimatedHtmlBytes,
    defectCount: result.defectCount,
    pendingCount: result.pendingCount,
    imageCount: result.imageCount,
    safety: result.safety,
  };
}

export function exportBugsCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  bugs?: string;
  expectedRevision?: string;
  layout?: "flat" | "split";
  out?: string;
  dryRun?: boolean;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runDir = findRunDir(join(loaded.workspaceRoot, "runs"), params.runId);
  const bugIds = params.bugs !== undefined ? splitCsv(params.bugs) : undefined;
  const result = buildBugsExport({
    runDir,
    round: params.round,
    config: loaded.config,
    expectedRevision: params.expectedRevision,
    bugIds,
    layout: params.layout ?? "flat",
  });

  const defaultOut = join(runDir, "exports", result.fileName);
  const outPath = params.out ? resolve(params.cwd, params.out) : defaultOut;
  if (!params.dryRun) {
    ensureDir(dirname(outPath));
    writeFileSync(outPath, result.zipBuffer);
  }

  return {
    delivery: exportVersion(result.delivery),
    dryRun: Boolean(params.dryRun),
    outPath,
    fileName: result.fileName,
    layout: result.layout,
    defectSource: result.defectSource,
    includedBugs: result.includedDefects.map((d) => ({
      id: d.id,
      severity: d.severity,
      side: d.side,
      title: d.title,
    })),
    evidenceFiles: result.evidenceFiles.map((e) => ({
      archivePath: e.archivePath,
      sourceRelPath: e.sourceRelPath,
      kind: e.kind,
      origin: e.origin,
      size: e.size,
    })),
    totalEvidenceInRound: result.totalEvidenceInRound,
    filteredOutCount: result.filteredOutCount,
    zipBytes: result.estimatedZipBytes,
    safety: result.safety,
  };
}
