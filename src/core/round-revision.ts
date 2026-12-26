import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { resolveCoverageMatrix } from "../ui-server/report-parser.js";
import { readTextIfExists } from "../utils/fs.js";
import { localEvidenceFile } from "./assertion-evidence.js";
import type { CharterReview } from "./charter-review.js";
import { sortTablesChildFirst } from "./cleanup-planner.js";
import { resolveRoundDefects } from "./defect-store.js";
import { extractLocalMarkdownLinks } from "./evidence-verifier.js";
import type { RunFile } from "./schemas.js";
import { readStepLog } from "./step-log-file.js";
import { stableReportText } from "./timing-report.js";

export const deliveryMarker = "<!-- selftest:delivery:v2 -->";

export function digest(value: unknown) {
  return createHash("sha256").update(Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest("hex");
}

export function roundRevision(
  runDir: string, run: RunFile, round: string, charter: CharterReview, cleanupTableOrder: string[] = [],
) {
  const root = realpathSync(runDir);
  const target = run.rounds.find(r => r.round === round)!;
  const report = `report-${round}.md`;
  const cases = `case-results-${round}.json`, defects = `defects-${round}.json`;
  const facts = new Map<string, string | null>();
  const documents = new Map<string, string | null>();
  const seen = new Map<string, string>();
  let legacy = false;

  // Resolve every reference within this archive, including transitive Markdown links.
  // Mutable shared ledgers are projected by round below instead of hashing run.json as a whole.
  function visit(ref: string, proof: boolean) {
    const file = localEvidenceFile(root, ref);
    const entries = proof ? facts : documents;
    if (!file) { entries.set(ref, null); return; }
    const name = relative(root, file);
    if (["run.json", "charter.md", `step-log-${round}.jsonl`, `delivery-${round}.json`].includes(name)) return;
    const key = JSON.stringify([ref, name]);
    const known = seen.get(name);
    if (known) { entries.set(key, known); return; }
    const bytes = readFileSync(file);
    const markdown = /\.md$/i.test(name) ? bytes.toString("utf8") : undefined;
    const fingerprint = digest(name === report && markdown ? stableReportText(markdown) : bytes);
    seen.set(name, fingerprint);
    entries.set(key, fingerprint);
    if (markdown === undefined) return;
    if (name === report) legacy = !markdown.includes(deliveryMarker);
    // Like verifyRunEvidence, resolve relative links against the reference, not its symlink destination.
    const base = dirname(decodeURIComponent(ref.split(/[?#]/)[0]!));
    for (const { target } of extractLocalMarkdownLinks(markdown)) {
      if (isAbsolute(target)) continue;
      const path = join(base, target);
      visit(encodeURIComponent(path), path.startsWith("evidence" + sep) || path === cases || path === defects);
    }
  }

  // Assertion paths can be URL-encoded, while exports also accept literal local names.
  function evidence(path: string) {
    visit(path, true);
    const literal = path.replace(/\\/g, "/").replace(/^\.\//, "").trim();
    if (literal !== path || /[%?#]/.test(literal)) visit(encodeURIComponent(literal), true);
  }

  visit(cases, true);
  visit(defects, true);
  visit(report, false);
  visit(`details-${round}.md`, false);
  for (const name of readdirSync(root).sort()) {
    if (name.startsWith(`report-${round}-`) && name.endsWith(".md")) visit(encodeURIComponent(name), false);
  }
  const reportMarkdown = readTextIfExists(join(root, report));
  const matrix = resolveCoverageMatrix({
    runDir: root, roundName: round, reportMarkdown,
    detailsMarkdown: readTextIfExists(join(root, `details-${round}.md`)),
  });
  for (const row of matrix.rows) {
    for (const link of row.evidenceLinks) evidence(link.target);
    for (const check of row.checks ?? []) for (const link of check.evidence ?? []) evidence(link.target);
  }
  for (const bug of resolveRoundDefects({ runDir: root, round, reportMarkdown }).defects) {
    for (const link of bug.evidence) evidence(link.path);
  }

  let steps: ReturnType<typeof readStepLog> = [];
  let invalidLog = false;
  try { steps = readStepLog(root, round).filter(s => s.round === round); }
  catch { invalidLog = true; }
  const factsRevision = digest({
    runId: run.runId, round, scope: charter.revision, approval: charter.status,
    verdict: target.verdict, amendments: target.amendments,
    source: matrix.source, evidence: [...facts].sort(), invalidLog,
    captures: steps.filter(s => s.pageCapture || s.archive)
      .map(s => [s.case, s.ok, s.pageCapture, s.archive]),
  });
  const records = run.records.filter(r => r.round === round);
  // A new conflict invalidates the cleanup warning before the next render. Other valid orders do not.
  const { conflict: cleanupConflict } = sortTablesChildFirst(records, cleanupTableOrder);
  const reportRevision = digest({
    slug: run.slug, date: target.startedAt.slice(0, 10), documents: [...documents].sort(),
    records, cleanupConflict,
    unregistered: run.unregistered.filter(r => r.round === round),
    actions: steps.filter(s => s.case && !s.event).map(s => [s.case, s.kind, s.action, s.ok, s.note]),
  });
  return { factsRevision, reportRevision, legacy, invalidLog };
}
