import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  caseResultsFilePath, StoredCaseResultSchema,
  type CaseAssertion,
  type CaseFollowUp,
  deriveCaseReqsFromChecks,
  deriveCaseStatusFromChecks,
  EvidenceRequirements,
  loadCaseResultsFile,
  normalizeCanonicalCaseStatus,
  parseCheckSpec,
  parseEvidenceSpecs,
  type StoredCaseResult,
  upsertCaseResult,
} from "../core/case-store.js";
import { lintCharterMarkdown } from "../core/charter-linter.js";
import { loadConfig, resolveEffectiveRepoMode } from "../core/config.js";
import { reportAssets } from "../core/assets.js";
import { coverageText, reviewCore } from "../core/core-coverage.js";
import { renderStatusBlock, syncReportStatusBlock } from "../core/report-status.js";
import { deliveryMarker } from "../core/round-revision.js";
import { decideRound, renderDecision, reportRecommendation } from "../core/round-decision.js";
import {
  isActiveDefect,
  loadDefectsFile,
  resolveRoundDefects,
  renderDefectsForReport,
} from "../core/defect-store.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import {
  computeRoundPace,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import {
  computeCoverageCounts,
  groupPending,
} from "../ui-server/report-parser.js";
import { detailedTiming } from "../core/timing.js";
import { replaceTimingBlock, timingBlock } from "../core/timing-report.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { readCleanupScript } from "./cleanup.js";

function splitCsvIds(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const cleaned = raw
    .split(/[、,，\s]+/)
    .map((s) => s.trim().toUpperCase())
    .filter((s) => s && !/^[-—]+$/.test(s));
  return cleaned;
}

export function runRecordCaseCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  id: string;
  title?: string;
  layer?: string;
  dimensions?: string;
  status?: string;
  source?: string;
  plan?: string;
  checks?: string[];
  forCheck?: string;
  blockedBy?: string;
  requirements?: string[];
  renameCheck?: string;
  reqs?: string;
  bindings?: string[];
  dryRun?: boolean;
  rebind?: string;
  bindingReason?: string;
  verifiedReqs?: string;
  passedReqs?: string;
  failedReqs?: string;
  partialReqs?: string;
  summary?: string;
  evidence?: string[];
  reason?: string;
  owner?: string;
  next?: string;
  done?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  const caseId = params.id.trim();
  const existingFile = loadCaseResultsFile(runDir, params.round);
  const existing = existingFile.cases.find((c) => c.id === caseId);

  const hasPlanOrChecks = Boolean(
    params.plan?.trim() || (params.checks && params.checks.length > 0),
  );
  if (!params.status && !hasPlanOrChecks && !params.bindings?.length && !existing) {
    throw new CliError(
      "Provide --status or use assertion-driven --plan / --check to auto-derive scenario status.",
      2,
    );
  }

  let followUp: CaseFollowUp | undefined;
  if ([params.reason, params.owner, params.next, params.done].some(v => v !== undefined)) {
    const reason = params.reason?.trim();
    const next = params.next?.trim();
    if (!reason || !next || params.owner?.trim() === "" || params.done?.trim() === "") {
      throw new CliError("Follow-up requires --reason and --next. Optional --owner and --done must be nonempty.", 2);
    }
    followUp = {
      reason,
      ...(params.owner ? { owner: params.owner.trim() } : {}),
      next,
      ...(params.done ? { done: params.done.trim() } : {}),
    };
  }

  const newEvidence = parseEvidenceSpecs(params.evidence ?? [], params.round, runDir);
  const boundReqs = splitCsvIds(params.reqs);

  // Merge assertions (--plan declares pending assertions; --check updates/inserts status)
  let mergedChecks: CaseAssertion[] | undefined = existing?.checks
    ? existing.checks.map((c) => ({ ...c }))
    : undefined;

  const used = new Set<string>();
  for (const c of mergedChecks ?? []) {
    if (!c.id) continue;
    if (used.has(c.id)) throw new CliError("Duplicate assertion ID " + c.id, 2);
    used.add(c.id);
  }
  let sequence = 0;
  function newAssertionId() {
    let id: string;
    do { id = "A" + String(++sequence).padStart(2, "0"); } while (used.has(id));
    used.add(id);
    return id;
  }
  function findCheck(selector: string) {
    if (!/^@A\d+$/i.test(selector)) return mergedChecks?.find(c => c.text === selector);
    const check = mergedChecks?.find(c => c.id === selector.slice(1).toUpperCase());
    if (!check) throw new CliError("Unknown assertion ID " + selector, 2);
    return check;
  }
  function original(check: CaseAssertion) {
    const byId = check.id ? existing?.checks?.find(c => c.id === check.id) : undefined;
    return byId ?? existing?.checks?.find(c => !c.id && c.text === check.text);
  }
  function wasDecided(check: CaseAssertion) {
    // Older ledgers have no marker. Inspect the saved verdict before changing it.
    return check.everDecided || check.status === "pass" || check.status === "fail";
  }
  if (params.blockedBy !== undefined && (params.forCheck === undefined || followUp)) {
    throw new CliError("--blocked-by requires --for-check and cannot be used with --reason / --next.", 2);
  }
  const selector = params.forCheck?.trim();
  if (selector !== undefined && !/^@A\d+$/i.test(selector)) {
    throw new CliError("Expected one stable assertion ID for --for-check (e.g. @A01).", 2);
  }
  const target = selector ? findCheck(selector) : undefined;
  if (params.renameCheck !== undefined) {
    const match = /^(@A\d+)=(.+)$/i.exec(params.renameCheck.trim());
    const text = match?.[2]?.trim();
    if (!match || !text || /^@A\d+$/i.test(text)) throw new CliError("Expected --rename-check '@A01=text'", 2);
    const check = findCheck(match[1]!)!;
    if (mergedChecks?.some(c => c !== check && c.text === text)) throw new CliError("Duplicate assertion text", 2);
    check.text = text;
  }

  let addedBinding = false;
  if (params.bindings?.length) {
    if (hasPlanOrChecks || params.rebind || params.reqs || params.status || params.verifiedReqs ||
        params.passedReqs || params.failedReqs || params.partialReqs) {
      throw new CliError("Use --bind separately from --plan, --check, --req, --status and manual verdicts",2);
    }
    const seen = new Set<string>();
    mergedChecks ??= [];
    for (const raw of params.bindings) {
      const split = raw.lastIndexOf("=");
      const text = raw.slice(0,split).trim();
      const ids = raw.slice(split+1).trim();
      const after = [...new Set(splitCsvIds(ids))];
      const check = findCheck(text);
      const key = check?.text ?? text;
      if (split<1 || !text || seen.has(key) || !/^(?:-|REQ-\d+(?:\s*[,，、]\s*REQ-\d+)*)$/i.test(ids)) {
        throw new CliError("Expected unique --bind 'assertion=REQ-01,REQ-02' or 'assertion=-'",2);
      }
      seen.add(key);
      if (!check) {
        if (!after.length || params.bindingReason!==undefined) throw new CliError("Unknown assertion for correction",2);
        mergedChecks.push({id:newAssertionId(),text,status:"pending",reqs:after});
        addedBinding = true;
        continue;
      }
      const before = check.reqs ?? [];
      if (before.length===after.length && before.every(id=>after.includes(id))) continue;
      const reason = params.bindingReason?.trim();
      if (!reason) throw new CliError("Changing an existing binding requires --binding-reason",2);
      check.bindingHistory = [...(check.bindingHistory??[]),{at:new Date().toISOString(),reason,before,after}];
      check.reqs=after;
    }
  } else if (params.rebind !== undefined) {
    const check = findCheck(params.rebind.trim());
    const reason = params.bindingReason?.trim();
    if (hasPlanOrChecks || !check || !reason || !params.reqs?.trim() ||
        (!boundReqs?.length && params.reqs.trim() !== "-")) {
      throw new CliError("Use --rebind <existing assertion> --req <IDs or -> --binding-reason <reason> separately from --plan/--check.", 2);
    }
    const before = check.reqs ?? [];
    const after = [...new Set(boundReqs)];
    check.bindingHistory = [...(check.bindingHistory ?? []), {
      at: new Date().toISOString(), reason, before, after,
    }];
    check.reqs = after;
  } else if (params.bindingReason !== undefined && !params.requirements?.length) {
    throw new CliError("Use --binding-reason with --bind, --rebind or --require-evidence.", 2);
  }

  if (params.plan?.trim()) {
    mergedChecks = mergedChecks ?? [];
    const plannedTexts = params.plan
      .split(/[;；\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const text of plannedTexts) {
      const found = findCheck(text);
      if (!found) {
        mergedChecks.push({
          id: newAssertionId(),
          text,
          status: "pending",
          ...(boundReqs && boundReqs.length > 0 ? { reqs: boundReqs } : {}),
        });
      } else if (boundReqs && boundReqs.length > 0) {
        found.reqs = [...new Set([...(found.reqs ?? []), ...boundReqs])];
      }
    }
  }

  if (params.checks && params.checks.length > 0) {
    mergedChecks = mergedChecks ?? [];
    for (const rawCheck of params.checks) {
      const parsed = parseCheckSpec(rawCheck);
      const decided = parsed.status === "pass" || parsed.status === "fail";
      const found = findCheck(parsed.text);
      if (target && (params.checks.length !== 1 || found !== target)) {
        throw new CliError("--for-check can only accompany a single --check for the same assertion.", 2);
      }
      if (found) {
        found.id ??= newAssertionId();
        const newDecision = found.status !== parsed.status && decided;
        const blockerChanged = (found.status === "blocked") !== (parsed.status === "blocked");
        if (decided || wasDecided(found)) found.everDecided = true;
        found.status = parsed.status;
        if (decided) delete found.followUp;
        if (found.status !== "blocked") delete found.blockedBy;
        if (boundReqs && boundReqs.length > 0) {
          found.reqs = [...new Set([...(found.reqs ?? []), ...boundReqs])];
        }
        if (newDecision || blockerChanged || newEvidence.length > 0) {
          // The scenario keeps history. Only this observation can prove the new result.
          found.evidence = newEvidence;
        }
      } else {
        mergedChecks.push({
          id: newAssertionId(),
          text: parsed.text,
          status: parsed.status,
          ...(decided ? { everDecided: true } : {}),
          ...(boundReqs && boundReqs.length > 0 ? { reqs: boundReqs } : {}),
          ...(newEvidence.length > 0 ? { evidence: newEvidence } : {}),
        });
      }
    }
  }

  if (target && params.blockedBy !== undefined) {
    if (target.status !== "blocked") throw new CliError("--blocked-by requires a blocked assertion.", 2);
    const id = params.blockedBy.trim().toUpperCase();
    const file = loadDefectsFile(runDir, params.round);
    const matches = file?.defects.filter(d => d.id.toUpperCase() === id);
    if (file?.round !== params.round || !matches?.[0] || !matches.every(isActiveDefect)) {
      throw new CliError("--blocked-by requires an active defect in this round. Check " + id, 2);
    }
    target.blockedBy = matches[0].id;
    delete target.followUp;
  } else if (target && followUp) {
    if (target.status === "pass" || target.status === "fail") {
      throw new CliError("--for-check follow-ups require a pending or blocked assertion.", 2);
    }
    target.followUp = followUp;
    delete target.blockedBy;
  }
  const usesSharedReason = !mergedChecks?.length || mergedChecks.some(c =>
    (c.status === "pending" || c.status === "blocked") && !c.followUp && !c.blockedBy);
  const caseFollowUp = target ? existing?.followUp : followUp ?? existing?.followUp;

  const configured = new Set<CaseAssertion>();
  for (const spec of params.requirements ?? []) {
    const split = spec.lastIndexOf("=");
    const check = split > 0 && findCheck(spec.slice(0, split).trim());
    const rules = spec.slice(split + 1).split(",").map(s => s.trim());
    if (!check || configured.has(check) || !EvidenceRequirements.safeParse(rules).success) {
      throw new CliError("Expected one --require-evidence 'assertion=http,page:after,db:result' per existing assertion. Use role, path, request or action with http, json:path or array:path.", 2);
    }
    configured.add(check);
    check.id ??= newAssertionId();
    const after = [...new Set(rules)];
    const previous = original(check);
    if (previous && wasDecided(previous)) {
      check.everDecided = true;
      // The implicit file rule checks the response body, even when HTTP alone would pass.
      const before = previous.requirements ?? ["file"];
      if (before.some(rule => !after.includes(rule))) {
        if (params.bindings?.length || params.rebind !== undefined) {
          throw new CliError("Submit evidence corrections separately from --bind or --rebind.", 2);
        }
        const reason = params.bindingReason?.trim();
        if (!reason) throw new CliError("Changing evidence rules for @" + check.id + " requires --binding-reason.", 2);
        check.requirementHistory = [...(check.requirementHistory ?? []), {
          at: new Date().toISOString(), reason, before, after,
        }];
      }
    }
    check.requirements = after;
  }

  // Merge scenario-level evidence incrementally when using --plan/--check
  const finalEvidence = (() => {
    if (hasPlanOrChecks && existing?.evidence?.length) {
      const evMap = new Map(existing.evidence.map((e) => [e.path, e]));
      for (const ev of newEvidence) evMap.set(ev.path, ev);
      return [...evMap.values()];
    }
    return newEvidence.length > 0 ? newEvidence : (existing?.evidence ?? []);
  })();

  // Auto-derive status from assertions when --plan/--check is active and --status not explicitly forced
  const status = params.status
    ? normalizeCanonicalCaseStatus(params.status)
    : (hasPlanOrChecks || addedBinding) && mergedChecks && mergedChecks.length > 0
      ? deriveCaseStatusFromChecks(mergedChecks)
      : existing!.status;

  // Re-evaluate only the bindings touched by a status or membership change.
  // Evidence, notes and repeated identical checks preserve adjudicated results.
  const affected = new Set<string>();
  for (const check of mergedChecks ?? []) {
    const previous = original(check);
    const before = previous?.reqs ?? [];
    const after = check.reqs ?? [];
    for (const id of [...before, ...after]) {
      if (previous?.status !== check.status || before.includes(id) !== after.includes(id)) {
        affected.add(id.trim().toUpperCase());
      }
    }
  }
  const derived = affected.size ? deriveCaseReqsFromChecks(mergedChecks ?? []) : null;
  function mergeReqs(key: "verifiedReqs" | "failedReqs" | "partialReqs") {
    if (!derived) return existing?.[key];
    return [
      ...(existing?.[key] ?? []).filter(id => !affected.has(id.trim().toUpperCase())),
      ...derived[key].filter(id => affected.has(id)),
    ];
  }

  const hasExplicitReqFlags =
    params.verifiedReqs !== undefined ||
    params.passedReqs !== undefined ||
    params.failedReqs !== undefined ||
    params.partialReqs !== undefined;

  const mergedVerified = hasExplicitReqFlags
    ? params.verifiedReqs !== undefined || params.passedReqs !== undefined
      ? [
          ...new Set([
            ...(splitCsvIds(params.verifiedReqs) ?? []),
            ...(splitCsvIds(params.passedReqs) ?? []),
          ]),
        ]
      : undefined
    : mergeReqs("verifiedReqs");

  const mergedFailed = hasExplicitReqFlags
    ? params.failedReqs !== undefined
      ? splitCsvIds(params.failedReqs) ?? []
      : undefined
    : mergeReqs("failedReqs");

  const mergedPartial = hasExplicitReqFlags
    ? params.partialReqs !== undefined
      ? splitCsvIds(params.partialReqs) ?? []
      : undefined
    : mergeReqs("partialReqs");

  const dims = params.dimensions !== undefined
    ? splitCsvIds(params.dimensions)
    : existing?.dimensions;

  const item: StoredCaseResult = {
    id: caseId,
    ...(existing?.mappedReqs ? { mappedReqs: existing.mappedReqs } : {}),
    ...(params.title?.trim()
      ? { title: params.title.trim() }
      : existing?.title
        ? { title: existing.title }
        : {}),
    ...(params.layer?.trim()
      ? { layer: params.layer.trim() }
      : existing?.layer
        ? { layer: existing.layer }
        : {}),
    ...(dims && dims.length > 0 ? { dimensions: dims } : {}),
    status,
    ...(params.source?.trim()
      ? { expectationSource: params.source.trim() }
      : existing?.expectationSource
        ? { expectationSource: existing.expectationSource }
        : {}),
    ...(mergedVerified !== undefined ? { verifiedReqs: mergedVerified } : {}),
    ...(mergedFailed !== undefined ? { failedReqs: mergedFailed } : {}),
    ...(mergedPartial !== undefined ? { partialReqs: mergedPartial } : {}),
    ...(mergedChecks && mergedChecks.length > 0 ? { checks: mergedChecks } : {}),
    actualAndGaps:
      params.summary !== undefined
        ? params.summary.trim()
        : (existing?.actualAndGaps ?? ""),
    evidence: finalEvidence,
    ...(usesSharedReason && caseFollowUp ? { followUp: caseFollowUp } : {}),
  };

  const changes = (mergedChecks ?? []).flatMap(c => {
    const old = original(c);
    const before = old?.reqs ?? [], after = c.reqs ?? [];
    const requirementCorrection = c.requirementHistory?.[old?.requirementHistory?.length ?? 0];
    return old?.status === c.status && old.text === c.text && old.id === c.id &&
      old.blockedBy === c.blockedBy && JSON.stringify(old.followUp) === JSON.stringify(c.followUp) &&
      JSON.stringify(old.requirements) === JSON.stringify(c.requirements) &&
      JSON.stringify(before) === JSON.stringify(after) ? [] :
      [{ id: c.id, text: c.text, requirements: c.requirements, requirementCorrection, before, after, from: old?.status, to: c.status,
        blockedBy: c.blockedBy, followUp: c.followUp }];
  });
  StoredCaseResultSchema.parse({...item,updatedAt:new Date().toISOString()});
  const saved = params.dryRun ? {filePath:caseResultsFilePath(runDir,params.round),replaced:!!existing,file:existingFile}
    : upsertCaseResult(runDir, params.round, item);
  if (!params.dryRun) syncReportStatusBlock(runDir, roundObj, "facts");
  const review = reviewCore(runDir, params.round);

  return {
    runId: runFile.runId,
    round: params.round,
    dryRun: !!params.dryRun, changes,
    filePath: saved.filePath,
    replaced: saved.replaced,
    rederivedReqs: hasExplicitReqFlags ? [] : [...affected],
    totalRecordedCases: saved.file.cases.length,
    item,
    effectiveStatus: params.dryRun ? undefined : review.matrix.rows.find(r => r.caseId === caseId)?.result,
    coreCoverage: review.coreCoverage,
    reqCoverage: review.reqCoverage,
    assertionCoverage: review.assertionCoverage,
  };
}

function isPlaceholderNarrative(body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return true;
  return /<(?:请用|存在失败场景|按需补充|待补充|填写)/.test(trimmed);
}

/**
 * Extracts user-authored narrative blocks between paired anchors
 * `<!-- selftest:narrative:<name>:start -->` ... `<!-- selftest:narrative:<name>:end -->`
 * (or legacy single anchor `<!-- selftest:narrative:<name> -->` up to the next `## ` heading).
 */
export function extractNarrativeBlocks(markdown: string | null): Record<string, string> {
  if (!markdown) return {};
  const blocks: Record<string, string> = {};
  const pairedRe =
    /<!--\s*selftest:narrative:([a-z0-9_-]+):start\s*-->\r?\n([\s\S]*?)\r?\n<!--\s*selftest:narrative:\1:end\s*-->/gi;
  let m: RegExpExecArray | null;
  while ((m = pairedRe.exec(markdown)) !== null) {
    const name = m[1]!;
    const body = m[2]!.trim();
    if (body && !isPlaceholderNarrative(body)) {
      blocks[name] = body;
    }
  }
  // Fallback for legacy single-tag anchors without `:start`/`:end`
  const legacyRe = /<!--\s*selftest:narrative:([a-z0-9_-]+)\s*-->\r?\n([\s\S]*?)(?=\r?\n##\s|$)/gi;
  while ((m = legacyRe.exec(markdown)) !== null) {
    const name = m[1]!;
    if (blocks[name]) continue;
    // Legacy verdict block had mixed auto lines below `- **直接理由**：`; only preserve whole block for defects/api-db/ui-view
    if (name === "verdict") continue;
    const body = m[2]!.trim();
    if (body && !isPlaceholderNarrative(body)) {
      blocks[name] = body;
    }
  }
  return blocks;
}

function wrapNarrative(name: string, preserved: Record<string, string>, fallback: string): string[] {
  const body = preserved[name] ?? fallback;
  return [
    `<!-- selftest:narrative:${name}:start -->`,
    body,
    `<!-- selftest:narrative:${name}:end -->`,
  ];
}

function escapeCell(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim() || "—";
}

function extractTitleFromCharter(charterMd: string | null, fallback: string): string {
  if (!charterMd) return fallback;
  const heading = charterMd.split(/\r?\n/).find((l) => l.startsWith("# "));
  if (!heading) return fallback;
  return (
    heading
      .replace(/^#\s*/, "")
      .replace(/^(?:产品验收)?自测清单[：:]\s*/, "")
      .trim() || fallback
  );
}

export interface ReportRenderResult {
  runId: string;
  round: string;
  reportPath: string;
  detailsPath: string;
  written: string[];
  skipped: string[];
  reportMarkdown: string;
  detailsMarkdown: string;
  stats: {
    totalCases: number;
    counts: ReturnType<typeof computeCoverageCounts>;
    dbTables: number;
    dbRows: number;
    unregisteredRows: number;
    reqCoverageText: string;
  };
}

export function reportRenderCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  runId: string;
  round: string;
  write?: boolean;
  force?: boolean;
  timingOnly?: boolean;
}): ReportRenderResult {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const runsDir = join(loaded.workspaceRoot, "runs");
  const runDir = findRunDir(runsDir, params.runId);
  const runFile = loadRunFile(runDir);
  const roundObj = runFile.rounds.find((r) => r.round === params.round);
  if (!roundObj) {
    throw new CliError(`Round "${params.round}" not found in run ${params.runId}.`, 2);
  }

  const charterPath = join(runDir, "charter.md");
  const charterMd = existsSync(charterPath)
    ? readFileSync(charterPath, "utf8")
    : null;
  const charterLint = charterMd ? lintCharterMarkdown(charterMd) : undefined;
  const title = extractTitleFromCharter(charterMd, runFile.slug ?? runFile.runId);
  const repoMode = resolveEffectiveRepoMode(loaded);

  const stored = loadCaseResultsFile(runDir, params.round);
  const reportPath = join(runDir, `report-${params.round}.md`);
  const detailsPath = join(runDir, `details-${params.round}.md`);
  const existingDetailsMd = existsSync(detailsPath)
    ? readFileSync(detailsPath, "utf8")
    : null;
  const existingReportMd = existsSync(reportPath)
    ? readFileSync(reportPath, "utf8")
    : null;
  const preservedDetails = extractNarrativeBlocks(existingDetailsMd);
  const preservedReport = extractNarrativeBlocks(existingReportMd);
  const review = reviewCore(runDir, params.round, reportPath);
  const resolved = review.matrix;
  const counts = resolved.counts;
  const reqCov = review.reqCoverage;
  const reqCoverageLine = coverageText(reqCov);

  // Step log & timing metrics
  const steps = readStepLog(runDir, params.round);
  const detailed = loaded.config.execution?.metrics?.detailed_timing;
  if (params.timingOnly && (!detailed || !existingReportMd || params.force)) {
    throw new CliError("--timing-only requires detailed_timing and an existing report without --force", 2);
  }
  const stepSummary = steps.length > 0 ? summarizeStepLog(steps) : null;
  const pace =
    steps.length > 0
      ? computeRoundPace(steps, { live: !detailed && roundObj.status === "open" })
      : null;

  const timing = detailed
    ? timingBlock(detailedTiming(steps, roundObj.startedAt), roundObj.metrics?.tokenUsage) : "";

  // DB records for this round
  const roundRecords = runFile.records.filter((r) => r.round === params.round);
  const roundUnregistered = runFile.unregistered.filter(
    (u) => u.round === params.round && !u.resolution,
  );
  const recordsByTable = new Map<string, string[]>();
  for (const rec of roundRecords) {
    const list = recordsByTable.get(rec.table) ?? [];
    list.push(rec.id);
    recordsByTable.set(rec.table, list);
  }

  // --- 1. Build details-R<n>.md ---
  const storedById = new Map(stored.cases.map((c) => [c.id, c]));
  const matrixRowsMd =
    resolved.rows.length > 0
      ? resolved.rows.map((row) => {
          const shortId = row.caseId.split(/\s+/)[0]!;
          const sc = storedById.get(shortId);
          const meta = charterLint?.caseMeta?.[shortId];
          const mappedReqs =
            (sc?.mappedReqs?.length
              ? sc.mappedReqs
              : charterLint?.caseReqs?.[shortId]) ?? [];
          const dims = sc?.dimensions?.length
            ? sc.dimensions
            : (meta?.dimensions ?? []);
          const expSource =
            row.expectationSource ??
            sc?.expectationSource ??
            meta?.expectationSource ??
            "";
          const verified = row.verifiedReqs ?? sc?.verifiedReqs ?? [];
          const failed = row.failedReqs ?? sc?.failedReqs ?? [];
          const partial = row.partialReqs ?? sc?.partialReqs ?? [];
          const checks = row.checks ?? [];
          const checkSummary =
            checks.length > 0
              ? (() => {
                  const p = checks.filter((c) => c.status === "pass").map((c) => c.text);
                  const f = checks.filter((c) => c.status === "fail").map((c) => c.text);
                  const o = checks
                    .filter((c) => c.status === "pending" || c.status === "blocked")
                    .map((c) => c.text);
                  const parts = [
                    p.length > 0 ? `✓ ${p.join("、")}` : "",
                    f.length > 0 ? `✗ ${f.join("、")}` : "",
                    o.length > 0 ? `○ ${o.join("、")}` : "",
                  ].filter(Boolean);
                  return `断言 ${p.length + f.length}/${checks.length}（${parts.join("；")}）`;
                })()
              : "";
          const summaryCell = [row.summary, checkSummary].filter(Boolean).join("；");
          const evLinks =
            row.evidenceLinks.length > 0
              ? row.evidenceLinks
                  .map((e) => `[${e.label}](${e.target})`)
                  .join("、")
              : "—";
          return `| ${escapeCell(row.caseId)} | ${escapeCell(mappedReqs.join("、"))} | ${escapeCell(dims.join(", "))} | ${escapeCell(expSource)} | ${escapeCell(row.result)} | ${escapeCell(summaryCell)} | ${escapeCell(verified.join("、"))} | ${escapeCell(failed.join("、"))} | ${escapeCell(partial.join("、"))} | ${evLinks} |`;
        })
      : ["| — | — | — | — | 未执行 | 尚未通过 `selftest run case` 录入场景结果 | — | — | — | — |"];

  const dbTableRowsMd =
    recordsByTable.size > 0
      ? Array.from(recordsByTable.entries()).map(
          ([table, ids]) =>
            `| ${escapeCell(table)} | ${ids.length} | ${escapeCell(ids.join(", "))} |`,
        )
      : ["| — | 0 | 无 |"];

  const timingSummaryLine = pace
    ? pace.segments.length > 1
      ? `共 ${pace.segments.length} 段执行（当前段目标 ${pace.targetMin} 分钟）｜ 累计有效执行 ${(pace.totalActiveSec / 60).toFixed(1)} 分钟（${pace.segments.map((s) => `段${s.index} ${(s.elapsedSec / 60).toFixed(1)}m`).join(" + ")}；段间等待 ${(pace.interSegmentWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
      : `目标 ${pace.targetMin} 分钟 ｜ 确认后墙钟 ${(pace.rawElapsedSec / 60).toFixed(1)} 分钟 ｜ 有效执行 ${(pace.elapsedSec / 60).toFixed(1)} 分钟（扣除外部等待 ${(pace.externalWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
    : "未采集步骤日志（step-log 不存在）";

  const detailsMarkdown = [
    `# 执行明细：${title} · ${params.round}`,
    "",
    `> 主报告见 [report-${params.round}.md](report-${params.round}.md) ｜ 自测清单见 [charter.md](charter.md) ｜ \`runId=${runFile.runId}\``,
    "",
    "## 1. 完整覆盖矩阵（按业务场景与需求点）",
    "",
    "> 本表由 `selftest report render` 基于 `case-results-" +
      params.round +
      ".json` 与 `charter.md` 确定性生成；处理动作见主报告 [待补验证](report-" +
      params.round +
      ".md#3-待补验证)。",
    "",
    "| 场景 / 用例 | 对应需求点 | 维度标签 | 预期来源（PRD / EXP） | 结果 | 已验证断言与剩余缺口 | 完整通过REQ | 失败REQ | 部分验证REQ | 证据 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...matrixRowsMd,
    "",
    ...(review.assertionCoverage ? [
      "### 1.1 断言证据核查",
      "",
      ...review.assertionCoverage.observations.map(o =>
        `- ${o.caseId} ${o.assertionId ?? "旧断言"} ${escapeCell(o.text)} · ${o.requirement} · ${o.reason}` +
        (o.target ? ` [证据](${o.target})` : "")),
      "",
    ] : []),
    "## 2. 接口与数据对账明细",
    "",
    ...wrapNarrative(
      "api-db",
      preservedDetails,
      "- <按需补充关键接口入参、响应要点与只读 SQL 核对>",
    ),
    "",
    "## 3. UI 与页面展示（VIEW）明细",
    "",
    ...wrapNarrative(
      "ui-view",
      preservedDetails,
      "- <按需补充页面交互、控制台健康度与双视口截图观察；主观观感归入探索发现>",
    ),
    "",
    "## 4. 数据明细与执行过程记录",
    "",
    "### 4.1 已登记数据库记录明细",
    "| 表 | 行数 | 精确 ID |",
    "| --- | --- | --- |",
    ...dbTableRowsMd,
    "",
    ...(roundUnregistered.length > 0
      ? [
          "### 4.2 未登记 / 共享副作用记录",
          ...roundUnregistered.map(
            (u) => `- \`${u.table}\`（${u.case} / ${u.createdBy}）：${u.reason}`,
          ),
          "",
        ]
      : []),
    "### 4.3 指标口径",
    detailed ? `- 最终耗时以[主报告第 6 节](report-${params.round}.md)为准。` : `- ${timingSummaryLine}`,
    "",
  ].join("\n");

  // --- 2. Build report-R<n>.md ---
  const reqSummaryDetail = (() => {
    if (!reqCov) return "未在 charter.md 检测到 REQ 列表";
    const active = reqCov.verified ?? reqCov.validVerified;
    const passedIds = active?.passedIds ?? active?.ids ?? [];
    const failedIds = active?.failedIds ?? [];
    const partialIds = active?.partialIds ?? [];
    const coveredSet = new Set([...passedIds, ...failedIds, ...partialIds]);
    const allDefined = charterLint
      ? [...charterLint.coveredReqs, ...charterLint.uncoveredReqs]
      : [];
    const unverifiedIds = allDefined.filter((id) => !coveredSet.has(id));
    const parts = [
      reqCoverageLine,
      passedIds.length > 0 ? `完整通过：${passedIds.join("、")}` : "完整通过：无",
      failedIds.length > 0 ? `已证实失败：${failedIds.join("、")}` : "",
      partialIds.length > 0 ? `部分验证：${partialIds.join("、")}` : "",
      unverifiedIds.length > 0 ? `未覆盖：${unverifiedIds.join("、")}` : "",
    ].filter(Boolean);
    return parts.join("；");
  })();

  const coreLine = review.coreCoverage
    ? `核心场景 ${review.coreCoverage.total} 项（通过 ${review.coreCoverage.passed} / 失败 ${review.coreCoverage.failed} / 部分覆盖 ${review.coreCoverage.partial} / 未闭环 ${review.coreCoverage.unfinished.length}）`
    : "未定义核心执行组";

  // Build grouped pending actions table from stored followUp objects
  // Include failed cases that carry explicit followUp OR still have pending/blocked assertions
  const rawFollowUpRows: string[][] = [];
  const evidenceActions = review.assertionCoverage
    ? [...review.assertionCoverage.supplements, ...review.assertionCoverage.reviews] : [];
  for (const c of stored.cases) {
    const row = resolved.rows.find(r => r.caseId === c.id);
    const actions = evidenceActions.filter(a => a.caseId === c.id);
    for (const action of actions) {
      rawFollowUpRows.push([
        c.id, [action.assertionId, action.text, action.reason].filter(Boolean).join(" · "),
        c.followUp?.owner ?? "测试", action.next, "材料可核对并已按业务预期判定该断言",
      ]);
    }
    const openChecks = (row?.checks ?? []).filter(
      (chk) => (chk.status === "pending" || chk.status === "blocked") && !actions.some(a => a.text === chk.text),
    );
    const status = row?.result ?? c.status;
    const requiresFollowUp = ["部分覆盖", "阻塞", "未执行", "待确认"].includes(status);
    if (status === "通过" && !openChecks.length) continue;
    if (!requiresFollowUp && !c.followUp && openChecks.length === 0) continue;
    if (c.followUp) {
      rawFollowUpRows.push([
        c.id,
        c.followUp.reason,
        c.followUp.owner ?? "—",
        c.followUp.next,
        c.followUp.done ?? "—",
      ]);
    } else if (openChecks.length > 0) {
      const names = openChecks.map((x) => x.text).join("、");
      rawFollowUpRows.push([
        c.id,
        `尚有 ${openChecks.length} 条独立断言未闭环：${names}`,
        "测试",
        `续测并补齐断言：${names}`,
        `全部剩余断言均获本地证据并确认通过或提交缺陷`,
      ]);
    } else if (requiresFollowUp && !actions.length) {
      rawFollowUpRows.push([
        c.id,
        "<待补充缺口原因>",
        "<待指定负责人>",
        "<待补充下一步操作>",
        "<待补充验收标准>",
      ]);
    }
  }
  const pendingHeaders = ["关联用例", "原因", "建议负责人", "下一步", "验收标准"];
  const groupedPending =
    rawFollowUpRows.length > 0
      ? groupPending({ headers: pendingHeaders, rows: rawFollowUpRows })
      : { headers: pendingHeaders, rows: [] };

  const pendingTableMd =
    groupedPending.rows.length > 0
      ? [
          `| ${groupedPending.headers.join(" | ")} |`,
          `| ${groupedPending.headers.map(() => "---").join(" | ")} |`,
          ...groupedPending.rows.map(
            (r) => `| ${r.map((cell) => escapeCell(cell)).join(" | ")} |`,
          ),
        ]
      : ["暂无待补验证项。"];

  const cleanup = readCleanupScript(runDir, runFile, roundObj, loaded.config.database.cleanup_table_order);
  const cleanupFile = cleanup.fileName;
  const resolvedDefects = resolveRoundDefects({ runDir, round: params.round, reportMarkdown: existingReportMd });
  const structuredDefects = resolvedDefects.source === "defects-json" ? resolvedDefects.defects : [];
  const decision = decideRound({
    round: roundObj, review, defects: resolvedDefects.defects, reportMarkdown: existingReportMd,
  });
  // Older anchored narratives included the generated label. Only the explanation is editable.
  const narrative = preservedReport.verdict?.replace(/^-\s*\*\*提测建议\*\*[：:].*$/gm, "").trim();
  const previous = existingReportMd && reportRecommendation(existingReportMd);
  const superseded = roundObj.verdict || roundObj.amendments.length ||
    (previous && previous !== decision.recommendation);
  const verdictNotes = superseded
    ? narrative ? ["> 以下保留原报告说明，以最新判定为准。", ...wrapNarrative("verdict", {}, narrative)] : []
    : wrapNarrative("verdict", {}, narrative || "- **直接理由**：<请用 1–2 句写明产品级因果判断>");
  const riskNotes = preservedReport.defects
    ?.replace(/^(?:本轮无已证实违反 PRD \/ 已确认预期的独立产品缺陷。|暂无有效实测结果。)$/gm, "").trim();
  const defectsDefault =
    structuredDefects.length > 0
      ? renderDefectsForReport(structuredDefects)
      : decision.failureCount > 0
        ? "<存在失败场景，请在此按产品短卡片格式逐项列出独立缺陷 [BUG-01] 及核心证据链接>"
        : review.evidencedCount ? "本轮无已证实违反 PRD / 已确认预期的独立产品缺陷。" : "暂无有效实测结果。";

  const reportMarkdown = params.timingOnly ? replaceTimingBlock(existingReportMd!, timing) : [
    `# 自测报告：${title} · ${params.round}`,
    "",
    renderStatusBlock(roundObj, decision),
    deliveryMarker,
    `> 查看当前核证与人工审核状态：\`selftest run review --run ${runFile.runId} --round ${params.round}\``,
    "",
    `> **元信息**：\`runId=${runFile.runId}\` ｜ 轮次 \`${params.round}\` ｜ 仓库模式 \`${repoMode}\` ｜ 本地工作区 \`${runFile.branch}\` (\`${roundObj.commit}\`)${
      roundObj.targetRef ? ` ｜ 目标版本 \`${roundObj.targetRef}\`` : ""
    } ｜ 测试服部署版本 \`${roundObj.deployedVersion ?? "未知"}\` ｜ 环境 \`${runFile.env}\` ｜ 驱动 \`${roundObj.browserDriver ?? "none"}\` ｜ 清单 [charter.md](charter.md) ｜ 完整明细 [details-${params.round}.md](details-${params.round}.md)`,
    "",
    "## 1. 结论摘要",
    "",
    renderDecision(decision),
    ...verdictNotes,
    `- **需求点覆盖**：${reqSummaryDetail}`,
    ...(reqCov?.warnings ?? []).map(warning => "- **覆盖复核** " + warning),
    ...(review.assertionCoverage
      ? [
          `- **独立断言进度**：共 ${review.assertionCoverage.total} 条（已闭环 ${review.assertionCoverage.completed}/${review.assertionCoverage.total} = ${review.assertionCoverage.percent}%：通过 ${review.assertionCoverage.passed} / 失败 ${review.assertionCoverage.failed} / 阻塞 ${review.assertionCoverage.blocked} / 待补 ${review.assertionCoverage.pending}）`,
        ]
      : []),
    `- **场景统计（六态）**：共 ${counts.total} 项（通过 ${counts.pass} / 失败 ${counts.fail} / 部分覆盖 ${counts.partial} / 阻塞 ${counts.blocked} / 未执行 ${counts.untested} / 待确认 ${counts.pending}）；${coreLine}`,
    timing && pace
      ? `- **执行时间与步数**：目标 ${pace.targetMin} 分钟，耗时见第 6 节。UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}），API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
      : `- **执行时间与步数**：${timingSummaryLine}`,
    `- **已有单测（可选）**：${loaded.config.backend.run_unit_tests ? "已启用（请填写单测结果）" : "未启用（`backend.run_unit_tests: false`，默认跳过）"}`,
    "",
    "## 2. 待处理问题（产品视角）",
    "",
    ...(structuredDefects.length > 0
      ? [
          "<!-- selftest:narrative:defects:start -->",
          defectsDefault,
          "<!-- selftest:narrative:defects:end -->",
        ]
      : wrapNarrative("defects", {}, resolvedDefects.defects.length && riskNotes
          ? riskNotes : [defectsDefault, riskNotes].filter(Boolean).join("\n\n"))),
    "",
    "## 3. 待补验证",
    "",
    ...pendingTableMd,
    "",
    "## 4. 产品维度覆盖摘要",
    "",
    charterLint
      ? `- 清单维度分布：\`FUNC\` ${charterLint.dimensionCounts.FUNC} ｜ \`RULE\` ${charterLint.dimensionCounts.RULE} ｜ \`ERR\` ${charterLint.dimensionCounts.ERR} ｜ \`VIEW\` ${charterLint.dimensionCounts.VIEW} ｜ \`CONS\` ${charterLint.dimensionCounts.CONS}`
      : "- 详见执行明细。",
    "",
    "## 5. 数据清理与附件索引",
    "",
    cleanup.blocked
      ? `- **数据库登记**：共 ${recordsByTable.size} 张表 ${roundRecords.length} 行，未核对例外 ${roundUnregistered.length} 条。**禁止执行清理**，请核对账本及 \`database.cleanup_table_order\` 后重新生成清理脚本。`
      : `- **数据库登记**：共 ${recordsByTable.size} 张表 ${roundRecords.length} 行，未登记/共享副作用 ${roundUnregistered.length} 条；清理脚本 [${cleanupFile}](${cleanupFile})（精确 \`WHERE id IN\`，**仅生成、未执行**；人工核对行数执行后运行 \`selftest cleanup mark-cleaned --run ${runFile.runId} --round ${params.round}\`）`,
    ...(roundUnregistered.length > 0
      ? roundUnregistered.map(
          (u) => `  - 共享/未登记：\`${u.table}\`（${u.case}）— ${u.reason}`,
        )
      : []),
    `- **附件索引**：[执行明细](details-${params.round}.md) · [自测清单](charter.md) · [结构化结果](case-results-${params.round}.json)${cleanup.blocked ? "" : ` · [清理SQL](${cleanupFile})`} · [DB账本](run.json)`,
    "",
    ...(timing ? [timing] : []),
    ...reportAssets(runDir, params.round),
    "> 范围说明：本报告数据摘要段由 `selftest report render` 确定性生成；阶段 0–4 未修改业务源码与已有单测；未执行数据库清理。",
    "",
  ].join("\n");

  const written: string[] = [];
  const skipped: string[] = [];
  if (params.write && params.timingOnly) {
    atomicWriteFile(reportPath, reportMarkdown);
    written.push(reportPath);
  } else if (params.write) {
    if (!existsSync(detailsPath) || params.force) {
      atomicWriteFile(detailsPath, detailsMarkdown);
      written.push(detailsPath);
    } else {
      skipped.push(detailsPath);
    }
    if (!existsSync(reportPath) || params.force) {
      atomicWriteFile(reportPath, reportMarkdown);
      written.push(reportPath);
    } else {
      skipped.push(reportPath);
    }
  }

  return {
    runId: runFile.runId,
    round: params.round,
    reportPath,
    detailsPath,
    written,
    skipped,
    reportMarkdown,
    detailsMarkdown: params.timingOnly ? existingDetailsMd ?? "" : detailsMarkdown,
    stats: {
      totalCases: counts.total,
      counts,
      dbTables: recordsByTable.size,
      dbRows: roundRecords.length,
      unregisteredRows: roundUnregistered.length,
      reqCoverageText: reqCoverageLine,
    },
  };
}
