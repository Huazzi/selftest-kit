import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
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
import { decisionHeading, deliveryMarker } from "../core/report-format.js";
import { blockedRetestNote, coreRiskTable, decideRound, renderDecision, reportRecommendation } from "../core/round-decision.js";
import {
  isActiveDefect,
  loadDefectsFile,
  renderDefectBrief,
  renderDefectsForReport,
} from "../core/defect-store.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import {
  computeRoundPace,
  readStepLog,
  summarizeStepLog,
} from "../core/step-log.js";
import {
  computeCoverageCounts, parseStructuredReport,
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
  return [...new Set(cleaned)];
}

function checkReqs(check?: CaseAssertion) {
  return new Set(check?.reqs?.map(id => id.trim().toUpperCase()).filter(Boolean));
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

  const requestedId = params.id.trim();
  const existingFile = loadCaseResultsFile(runDir, params.round);
  const existing = existingFile.cases.find(c => c.id === requestedId)
    ?? existingFile.cases.find(c => c.id.toUpperCase() === requestedId.toUpperCase());
  const caseId = existing?.id ?? requestedId;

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
  if (params.reqs !== undefined && params.rebind === undefined &&
      (!hasPlanOrChecks || !boundReqs?.length)) {
    throw new CliError("Use --req <IDs> with --plan or --check. To clear use --bind '@A01=-' --binding-reason <reason>.", 2);
  }

  // Resolve selectors to the same working copy, even across renames and ID assignment.
  const originals = new Map<CaseAssertion, CaseAssertion>();
  let mergedChecks = existing?.checks?.map(saved => {
    const check = { ...saved };
    originals.set(check, saved);
    return check;
  });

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

  function replaceBinding(check: CaseAssertion, after: string[]) {
    const before = checkReqs(check);
    if (before.size === after.length && after.every(id => before.has(id))) return;
    if (before.size || wasDecided(check)) {
      const reason = params.bindingReason?.trim();
      if (!reason) throw new CliError(`${caseId} changing an existing binding requires --binding-reason`, 2);
      check.bindingHistory = [...(check.bindingHistory ?? []), {
        at: new Date().toISOString(), reason, before: check.reqs ?? [], after,
      }];
    }
    check.reqs = after;
  }

  if (params.bindings?.length) {
    if (hasPlanOrChecks || [params.rebind, params.reqs, params.status, params.verifiedReqs,
        params.passedReqs, params.failedReqs, params.partialReqs].some(value => value !== undefined)) {
      throw new CliError("Use --bind separately from --plan, --check, --req, --status and manual verdicts",2);
    }
    const seen = new Set<string>();
    mergedChecks ??= [];
    for (const raw of params.bindings) {
      const split = raw.lastIndexOf("=");
      const text = raw.slice(0,split).trim();
      const ids = raw.slice(split+1).trim();
      const after = splitCsvIds(ids)!;
      const check = findCheck(text);
      const key = check?.text ?? text;
      if (split<1 || !text || seen.has(key) || !/^(?:-|REQ-\d+(?:\s*[,，、]\s*REQ-\d+)*)$/i.test(ids)) {
        throw new CliError("Expected unique --bind 'assertion=REQ-01,REQ-02' or 'assertion=-'",2);
      }
      seen.add(key);
      if (!check) {
        if (!after.length || params.bindingReason!==undefined) throw new CliError("Unknown assertion for correction",2);
        mergedChecks.push({id:newAssertionId(),text,status:"pending",reqs:after});
        continue;
      }
      replaceBinding(check, after);
    }
  } else if (params.rebind !== undefined) {
    const check = findCheck(params.rebind.trim());
    const reason = params.bindingReason?.trim();
    if (hasPlanOrChecks || !check || !reason || !boundReqs ||
        (!boundReqs.length && params.reqs?.trim() !== "-")) {
      throw new CliError("Use --rebind <existing assertion> --req <IDs or -> --binding-reason <reason> separately from --plan/--check.", 2);
    }
    replaceBinding(check, boundReqs);
  } else if (params.bindingReason !== undefined && !params.requirements?.length) {
    throw new CliError("Use --binding-reason with --bind, --rebind or --require-evidence.", 2);
  }

  const targets = new Set<CaseAssertion>();
  function selectOrAdd(text: string): CaseAssertion {
    let check = findCheck(text);
    if (!check) {
      check = { id: newAssertionId(), text, status: "pending" };
      (mergedChecks ??= []).push(check);
    }
    targets.add(check);
    return check;
  }
  for (const text of params.plan?.split(/[;；\n]+/) ?? []) {
    if (text.trim()) selectOrAdd(text.trim());
  }

  for (const rawCheck of params.checks ?? []) {
    const parsed = parseCheckSpec(rawCheck);
    const found = selectOrAdd(parsed.text);
    if (target && (params.checks?.length !== 1 || found !== target)) {
      throw new CliError("--for-check can only accompany a single --check for the same assertion.", 2);
    }
    if (found.status === parsed.status && !newEvidence.length) continue;
    found.id ??= newAssertionId();
    const decided = parsed.status === "pass" || parsed.status === "fail";
    const newDecision = found.status !== parsed.status && decided;
    const blockerChanged = (found.status === "blocked") !== (parsed.status === "blocked");
    if (decided || wasDecided(found)) found.everDecided = true;
    found.status = parsed.status;
    if (decided) delete found.followUp;
    if (found.status !== "blocked") delete found.blockedBy;
    if (newDecision || blockerChanged || newEvidence.length > 0) {
      // The scenario keeps history. Only this observation can prove the new result.
      found.evidence = newEvidence;
    }
  }

  // Validate the complete target set against saved bindings, before deriving any results.
  if (targets.size && boundReqs?.length) {
    const changed = [...targets].filter(check => {
      const before = checkReqs(originals.get(check));
      return boundReqs.some(req => !before.has(req));
    });
    if (changed.length && targets.size > 1 && boundReqs.length > 1) {
      const names = [...targets].map(check => originals.get(check)?.id ? "@" + check.id : check.text);
      throw new CliError(`${caseId} ${names.join("、")}: ambiguous --req for multiple assertions. Specify each target separately, e.g. --bind '日期=REQ-19' --bind '打卡=REQ-28'. Use --binding-reason for corrections.`, 2);
    }
    for (const check of changed) {
      const saved = originals.get(check);
      if (saved && (checkReqs(saved).size || wasDecided(saved))) {
        const name = saved.id ? "@" + saved.id : saved.text;
        throw new CliError(`${caseId} ${name}: omit --req to preserve the binding. To correct it use --bind '${name}=REQ-01,REQ-02' --binding-reason <reason> separately.`, 2);
      }
      check.reqs = boundReqs;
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
    const previous = originals.get(check);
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
    if (hasPlanOrChecks && newEvidence.length > 0 && existing?.evidence?.length) {
      const evMap = new Map(existing.evidence.map((e) => [e.path, e]));
      for (const ev of newEvidence) evMap.set(ev.path, ev);
      return [...evMap.values()];
    }
    return newEvidence.length > 0 ? newEvidence : (existing?.evidence ?? []);
  })();

  // Respect a manual decision when only notes, evidence or bindings changed.
  const statusChanged = mergedChecks?.some(check => originals.get(check)?.status !== check.status);
  const status = params.status
    ? normalizeCanonicalCaseStatus(params.status)
    : statusChanged && mergedChecks
      ? deriveCaseStatusFromChecks(mergedChecks)
      : existing?.status;
  if (!status) throw new CliError("Provide at least one assertion or a scenario status.", 2);

  // Re-evaluate only the bindings touched by a status or membership change.
  // Evidence, notes and repeated identical checks preserve adjudicated results.
  const affected = new Set<string>();
  for (const check of mergedChecks ?? []) {
    const previous = originals.get(check);
    const before = checkReqs(previous);
    const after = checkReqs(check);
    for (const id of [...before, ...after]) {
      if (previous?.status !== check.status || before.has(id) !== after.has(id)) {
        affected.add(id);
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
    const old = originals.get(c);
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
  const write = !params.dryRun && (!existing || !isDeepStrictEqual(existing, {
    ...item, ...(existing.updatedAt ? { updatedAt: existing.updatedAt } : {}),
  }));
  const saved = !write ? {filePath:caseResultsFilePath(runDir,params.round),replaced:!!existing,file:existingFile}
    : upsertCaseResult(runDir, params.round, item);
  if (write) syncReportStatusBlock(runDir, roundObj, "facts");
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
      // Authors may append a second observation before refreshing the document.
      blocks[name] = blocks[name] ? blocks[name] + "\n\n" + body : body;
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

function wrapNarrative(name: string, body?: string): string {
  if (!body?.trim()) return "";
  return `<!-- selftest:narrative:${name}:start -->\n${body}\n<!-- selftest:narrative:${name}:end -->`;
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
  decision: ReturnType<typeof decideRound>;
  cleanupWarning?: string;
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
  const decision = decideRound({ round: roundObj, review });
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

  const dbTableRowsMd = Array.from(recordsByTable, ([table, ids]) =>
    `| ${escapeCell(table)} | ${ids.length} | ${escapeCell(ids.join(", "))} |`);

  const timingSummaryLine = pace
    ? pace.segments.length > 1
      ? `共 ${pace.segments.length} 段执行（当前段目标 ${pace.targetMin} 分钟）｜ 累计有效执行 ${(pace.totalActiveSec / 60).toFixed(1)} 分钟（${pace.segments.map((s) => `段${s.index} ${(s.elapsedSec / 60).toFixed(1)}m`).join(" + ")}；段间等待 ${(pace.interSegmentWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
      : `目标 ${pace.targetMin} 分钟 ｜ 确认后墙钟 ${(pace.rawElapsedSec / 60).toFixed(1)} 分钟 ｜ 有效执行 ${(pace.elapsedSec / 60).toFixed(1)} 分钟（扣除外部等待 ${(pace.externalWaitSec / 60).toFixed(1)} 分钟）｜ UI 步骤 ${stepSummary?.uiStepsTotal ?? 0}（失败 ${stepSummary?.uiStepsFailed ?? 0}）｜ API 请求 ${stepSummary?.apiStepsTotal ?? 0}（失败 ${stepSummary?.apiStepsFailed ?? 0}）`
    : "未采集步骤日志（step-log 不存在）";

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

  const cleanup = readCleanupScript(runDir, runFile, roundObj, loaded.config.database.cleanup_table_order);
  const cleanupFile = cleanup.fileName;
  const structured = review.defectSource === "defects-json";
  const structuredDefects = structured ? review.defects.map(defect => {
    const active = decision.activeDefects.find(card => card.id === defect.id);
    const note = active && blockedRetestNote(active);
    return note ? { ...defect, acceptance: [...defect.acceptance, note] } : defect;
  }) : [];
  const detailsMarkdown = [
    `# 执行明细：${title} · ${params.round}`,
    "",
    `> 主报告见 [report-${params.round}.md](report-${params.round}.md) ｜ 自测清单见 [charter.md](charter.md)`,
    "",
    `> **元信息**：\`runId=${runFile.runId}\` ｜ 轮次 \`${params.round}\` ｜ 仓库模式 \`${repoMode}\` ｜ 本地工作区 \`${runFile.branch}\` (\`${roundObj.commit}\`)${
      roundObj.targetRef ? ` ｜ 目标版本 \`${roundObj.targetRef}\`` : ""
    } ｜ 测试服部署版本 \`${roundObj.deployedVersion ?? "未知"}\` ｜ 环境 \`${runFile.env}\` ｜ 驱动 \`${roundObj.browserDriver ?? "none"}\``,
    "",
    `> 核证与审阅状态请用 \`selftest run review --run ${runFile.runId} --round ${params.round}\` 查看。`,
    `> [结构化结果](case-results-${params.round}.json) · [数据库账本](run.json)`,
    "",
    "## 1. 完整覆盖矩阵（按业务场景与需求点）",
    "",
    `> 本表由本轮场景结果和清单生成。${decision.coreRisks.length ? `受阻原因见[主报告](report-${params.round}.md#3-核心验证受阻)。` : ""}`,
    "",
    "| 场景 / 用例 | 对应需求点 | 维度标签 | 预期来源（PRD / EXP） | 结果 | 已验证断言与剩余缺口 | 完整通过REQ | 失败REQ | 部分验证REQ | 证据 |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...matrixRowsMd,
    "",
    "### 范围与进度", "",
    `- **需求点覆盖**：${reqSummaryDetail}`,
    ...(reqCov?.warnings ?? []).map(warning => "- **覆盖复核** " + warning),
    ...(review.assertionCoverage
      ? [
          `- **独立断言进度**：共 ${review.assertionCoverage.total} 条（已闭环 ${review.assertionCoverage.completed}/${review.assertionCoverage.total} = ${review.assertionCoverage.percent}%：通过 ${review.assertionCoverage.passed} / 失败 ${review.assertionCoverage.failed} / 阻塞 ${review.assertionCoverage.blocked} / 待补 ${review.assertionCoverage.pending}）`,
        ]
      : []),
    `- **场景统计（六态）**：共 ${counts.total} 项（通过 ${counts.pass} / 失败 ${counts.fail} / 部分覆盖 ${counts.partial} / 阻塞 ${counts.blocked} / 未执行 ${counts.untested} / 待确认 ${counts.pending}）；${coreLine}`,
    charterLint
      ? `- 清单维度分布：\`FUNC\` ${charterLint.dimensionCounts.FUNC} ｜ \`RULE\` ${charterLint.dimensionCounts.RULE} ｜ \`ERR\` ${charterLint.dimensionCounts.ERR} ｜ \`VIEW\` ${charterLint.dimensionCounts.VIEW} ｜ \`CONS\` ${charterLint.dimensionCounts.CONS}`
      : "- 详见执行明细。",
    "",
    `- 判定记录　${decision.reason}`,
    "",
    ...(review.assertionCoverage?.observations.length ? [
      "### 1.1 断言证据核查",
      "",
      ...review.assertionCoverage.observations.map(o =>
        `- ${o.caseId} ${o.assertionId ?? "旧断言"} ${escapeCell(o.text)} · ${o.requirement} · ${o.reason}` +
        (o.target ? ` [证据](${o.target})` : "")),
      "",
    ] : []),
    ...(preservedDetails["api-db"] ? [
      "## 2. 接口与数据对账明细", "", wrapNarrative("api-db", preservedDetails["api-db"]), "",
    ] : []),
    ...(preservedDetails["ui-view"] ? [
      "## 3. UI 与页面展示（VIEW）明细", "", wrapNarrative("ui-view", preservedDetails["ui-view"]), "",
    ] : []),
    "## 4. 数据明细与执行过程记录",
    "",
    "### 4.1 已登记数据库记录明细",
    `共 ${recordsByTable.size} 张表 ${roundRecords.length} 行，未核销例外 ${roundUnregistered.length} 项。`,
    "",
    ...(dbTableRowsMd.length ? ["| 表 | 行数 | 精确 ID |", "| --- | --- | --- |", ...dbTableRowsMd, ""] : []),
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
    detailed ? `- 最终耗时以[主报告末尾的耗时构成](report-${params.round}.md)为准。` : `- ${timingSummaryLine}`,
    `- 单测配置　${loaded.config.backend.run_unit_tests ? "已启用，结果以实际执行记录为准" : "未启用"}`,
    "",
    ...(structuredDefects.length ? ["## 5. 缺陷与复现依据", "", renderDefectsForReport(structuredDefects), ""] : []),
    ...reportAssets(runDir, params.round),
  ].join("\n");

  // Preserve authored text separately from regenerated cards. It must never become a new finding.
  const narrative = preservedReport.verdict?.replace(/^-\s*\*\*提测建议\*\*[：:].*$/gm, "").trim();
  const previous = existingReportMd && reportRecommendation(existingReportMd);
  const superseded = roundObj.amendments.length || (previous && previous !== decision.recommendation);
  const manualCondition = decision.reviewNote;
  const riskNotes = preservedReport.defects
    ?.replace(/^(?:本轮无已证实违反 PRD \/ 已确认预期的独立产品缺陷。|暂无有效实测结果。)$/gm, "").trim();
  // Previously, generated full cards shared the defects anchor with handwritten notes.
  // Remove only that renderer's known fields, including cards since closed or renamed.
  let observations = riskNotes;
  let handCards = "";
  if (structured && riskNotes) {
    observations = riskNotes.replace(/^### \[[^\]\n]+\] [^\n]+\r?\n- \*\*严重度 \/ 状态\*\*：[^\n]*(?:\r?\n- \*\*(?:对应需求与维度|影响范围|预期依据|最小复现|预期与实际|核心证据|修复验收|源码排查线索（仅供参考）)\*\*：[^\n]*)*/gm, "").trim();
  } else if (review.defectSource === "report-md-legacy") {
    if (riskNotes && /^### \[/m.test(riskNotes)) {
      handCards = wrapNarrative("defects", riskNotes);
      observations = undefined;
    } else {
      handCards = parseStructuredReport({ reportMarkdown: existingReportMd, detailsMarkdown: null, roundName: params.round })
        .defects.map(card => card.rawMarkdown).join("\n\n");
    }
  }
  const cards = [
    ...structuredDefects.filter(isActiveDefect).map(renderDefectBrief),
    ...decision.uncardedFailures.map(({ caseId, observation }) =>
      ["- 失败场景 " + caseId, observation, "待归并为缺陷"].filter(Boolean).join(" · ")),
    handCards,
    !structured && !handCards && decision.uncardedFailures.length &&
      "<存在失败场景，请在此按产品短卡片格式逐项列出独立缺陷 [BUG-01] 及核心证据链接>",
  ].filter(Boolean);
  const explanations = [
    ...(!manualCondition && roundObj.verdict ? [roundObj.verdict.headline, ...roundObj.verdict.reasons] : []),
    ...(narrative && superseded ? ["> 以下保留原报告说明，以最新判定为准。"] : []),
    wrapNarrative("verdict", narrative),
    wrapNarrative("defects", observations),
  ].filter(Boolean);
  const cleanupLink = cleanup.blocked
    ? (cleanup.warning ? "" : "尚未生成清理脚本")
    : `[清理脚本](${cleanupFile})（${roundObj.cleanup.executedAt ? "已登记清理" : "执行前需另行授权"}）`;
  const reportMarkdown = params.timingOnly ? replaceTimingBlock(existingReportMd!, timing) : [
    `# 自测报告：${title} · ${params.round}`,
    cleanup.warning && "> **清理提示**　" + cleanup.warning,
    renderStatusBlock(roundObj, decision),
    decisionHeading,
    renderDecision(decision),
    ...(cards.length ? ["## 2. 待处理问题（产品视角）", ...cards] : []),
    ...(decision.coreRisks.length ? [
      "## 3. 核心验证受阻", coreRiskTable(decision).markdownTable,
    ] : []),
    "## 数据清理与附件索引",
    [`[执行明细](details-${params.round}.md)`, "[自测清单](charter.md)", cleanupLink].filter(Boolean).join(" · "),
    explanations.length && ["<details>", "<summary>人工说明</summary>", "", ...explanations, "", "</details>"].join("\n"),
    timing.trimEnd(),
    deliveryMarker,
  ].filter(Boolean).join("\n\n") + "\n";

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
    decision,
    cleanupWarning: cleanup.warning,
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
