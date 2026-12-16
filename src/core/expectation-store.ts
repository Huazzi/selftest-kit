import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { minimatch } from "minimatch";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { atomicWriteFile, ensureDir } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import {
  ExpectationFileSchema,
  type ExpectationItem,
  ExpectationItemSchema,
  type PrdFingerprint,
} from "./schemas.js";

export interface LoadedExpectation {
  filePath: string;
  feature: string;
  item: ExpectationItem;
}

function readExpectationFile(filePath: string): ExpectationItem[] {
  const raw = readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(raw);
  } catch (err) {
    throw new CliError(
      `Failed to parse expectation YAML ${filePath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      2,
    );
  }
  const parsed = ExpectationFileSchema.safeParse(parsedYaml);
  if (!parsed.success) {
    throw new CliError(
      `Invalid expectation schema in ${filePath}:\n${parsed.error.issues
        .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
        .join("\n")}`,
      2,
      parsed.error.issues,
    );
  }
  return parsed.data;
}

function writeExpectationFile(filePath: string, items: ExpectationItem[]): void {
  const validated = ExpectationFileSchema.parse(items);
  atomicWriteFile(filePath, stringifyYaml(validated, { lineWidth: 100 }));
}

export function loadAllExpectations(expectationsDir: string): LoadedExpectation[] {
  if (!existsSync(expectationsDir)) return [];
  const files = readdirSync(expectationsDir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .sort();

  const result: LoadedExpectation[] = [];
  for (const file of files) {
    const filePath = join(expectationsDir, file);
    const feature = basename(file).replace(/\.(yaml|yml)$/, "");
    const items = readExpectationFile(filePath);
    for (const item of items) {
      result.push({ filePath, feature, item });
    }
  }
  return result;
}

export interface InvalidatedExpectation {
  id: string;
  title: string;
  feature: string;
  reasons: string[];
}

export interface ExpectCheckResult {
  total: number;
  reusableConfirmed: Array<{
    id: string;
    title: string;
    feature: string;
    layers: string[];
    api?: string;
    page?: string;
    roles: string[];
  }>;
  newlyInvalidated: InvalidatedExpectation[];
  alreadyNeedsReview: Array<{ id: string; title: string; feature: string }>;
  proposedPending: Array<{ id: string; title: string; feature: string }>;
}

export function checkExpectations(params: {
  expectationsDir: string;
  diffPaths: string[];
  requirementVersion?: string;
  prdFingerprints?: PrdFingerprint[];
  dryRun?: boolean;
}): ExpectCheckResult {
  const all = loadAllExpectations(params.expectationsDir);
  const byFile = new Map<string, ExpectationItem[]>();

  for (const entry of all) {
    const list = byFile.get(entry.filePath) ?? [];
    list.push(entry.item);
    byFile.set(entry.filePath, list);
  }

  const reusableConfirmed: ExpectCheckResult["reusableConfirmed"] = [];
  const newlyInvalidated: InvalidatedExpectation[] = [];
  const alreadyNeedsReview: ExpectCheckResult["alreadyNeedsReview"] = [];
  const proposedPending: ExpectCheckResult["proposedPending"] = [];
  const dirtyFiles = new Set<string>();

  for (const entry of all) {
    const { item, feature, filePath } = entry;
    if (item.status === "retired") continue;

    if (item.status === "proposed") {
      proposedPending.push({ id: item.id, title: item.title, feature });
      continue;
    }

    if (item.status === "needs_review") {
      alreadyNeedsReview.push({ id: item.id, title: item.title, feature });
      continue;
    }

    // status === "confirmed" -> check invalidation triggers
    const reasons: string[] = [];
    const triggerPaths = item.invalidate_on?.paths ?? [];
    for (const pattern of triggerPaths) {
      const matched = params.diffPaths.filter((p) =>
        minimatch(p, pattern, { dot: true, matchBase: true }),
      );
      if (matched.length > 0) {
        reasons.push(`git diff matched "${pattern}" (${matched.join(", ")})`);
      }
    }

    if (
      params.requirementVersion &&
      item.invalidate_on?.requirement_version &&
      item.invalidate_on.requirement_version !== params.requirementVersion
    ) {
      reasons.push(
        `requirement_version changed (${item.invalidate_on.requirement_version} -> ${params.requirementVersion})`,
      );
    }

    // PRD file fingerprint invalidation (works in both zero-repo and repo modes!)
    const currentPrds = params.prdFingerprints ?? [];
    const boundPrds = item.invalidate_on?.prd_sources ?? [];
    if (currentPrds.length > 0 && boundPrds.length > 0) {
      for (const bound of boundPrds) {
        const matchedCurrent = currentPrds.find(
          (cp) =>
            cp.path === bound.path ||
            basename(cp.path) === basename(bound.path),
        );
        if (matchedCurrent && matchedCurrent.sha256 !== bound.sha256) {
          reasons.push(
            `PRD fingerprint changed for "${bound.path}" (${bound.sha256.slice(0, 8)} -> ${matchedCurrent.sha256.slice(0, 8)})`,
          );
        }
      }
    }

    if (reasons.length > 0) {
      item.status = "needs_review";
      dirtyFiles.add(filePath);
      newlyInvalidated.push({ id: item.id, title: item.title, feature, reasons });
    } else {
      reusableConfirmed.push({
        id: item.id,
        title: item.title,
        feature,
        layers: item.scope.layers,
        api: item.scope.api,
        page: item.scope.page,
        roles: item.scope.roles,
      });
    }
  }

  if (!params.dryRun) {
    for (const filePath of dirtyFiles) {
      const items = byFile.get(filePath);
      if (items) writeExpectationFile(filePath, items);
    }
  }

  return {
    total: all.length,
    reusableConfirmed,
    newlyInvalidated,
    alreadyNeedsReview,
    proposedPending,
  };
}

export function proposeExpectations(params: {
  expectationsDir: string;
  feature: string;
  incomingYamlPath: string;
}): { filePath: string; addedIds: string[]; updatedIds: string[] } {
  if (!existsSync(params.incomingYamlPath)) {
    throw new CliError(
      `Proposal file not found: ${params.incomingYamlPath}`,
      2,
    );
  }
  const rawContent = readFileSync(params.incomingYamlPath, "utf8");
  let rawParsed: unknown;
  try {
    rawParsed = parseYaml(rawContent);
  } catch (err) {
    throw new CliError(
      `Invalid YAML in ${params.incomingYamlPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      2,
    );
  }

  const rawItems = Array.isArray(rawParsed) ? rawParsed : [rawParsed];
  const sanitizedIncoming: ExpectationItem[] = rawItems.map((obj) => {
    const forced = {
      ...(typeof obj === "object" && obj !== null ? obj : {}),
      // Hard guardrail: Agent proposals MUST always be "proposed", never "confirmed"
      status: "proposed",
      confirmed_by: null,
      confirmed_at: null,
    };
    const res = ExpectationItemSchema.safeParse(forced);
    if (!res.success) {
      throw new CliError(
        `Invalid proposed expectation:\n${res.error.issues
          .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
          .join("\n")}`,
        2,
        res.error.issues,
      );
    }
    return res.data;
  });

  ensureDir(params.expectationsDir);
  const safeFeature = params.feature
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  const targetPath = join(params.expectationsDir, `${safeFeature}.yaml`);
  const existing = existsSync(targetPath) ? readExpectationFile(targetPath) : [];

  const addedIds: string[] = [];
  const updatedIds: string[] = [];

  for (const item of sanitizedIncoming) {
    const idx = existing.findIndex((e) => e.id === item.id);
    if (idx >= 0) {
      if (existing[idx]!.status === "confirmed") {
        throw new CliError(
          `Refused to overwrite confirmed expectation "${item.id}". Create a new ID or let a human confirm changes.`,
          1,
        );
      }
      existing[idx] = item;
      updatedIds.push(item.id);
    } else {
      existing.push(item);
      addedIds.push(item.id);
    }
  }

  writeExpectationFile(targetPath, existing);
  return { filePath: targetPath, addedIds, updatedIds };
}

export function transitionExpectationStatus(params: {
  expectationsDir: string;
  id: string;
  targetStatus: "confirmed" | "retired";
  confirmedBy?: string;
  source?: string;
  now?: Date;
}): { filePath: string; item: ExpectationItem } {
  const all = loadAllExpectations(params.expectationsDir);
  const match = all.find((e) => e.item.id === params.id);
  if (!match) {
    throw new CliError(
      `Expectation "${params.id}" not found in ${params.expectationsDir}`,
      1,
    );
  }

  const items = readExpectationFile(match.filePath);
  const item = items.find((i) => i.id === params.id)!;

  if (params.targetStatus === "confirmed") {
    if (!params.confirmedBy) {
      throw new CliError("--by <reviewer> is required to confirm an expectation.", 2);
    }
    if (item.status === "retired") {
      throw new CliError(
        `Cannot confirm retired expectation "${params.id}". Create a new versioned expectation instead.`,
        1,
      );
    }
    item.status = "confirmed";
    item.confirmed_by = params.confirmedBy;
    item.confirmed_at = (params.now ?? new Date()).toISOString().slice(0, 10);
    if (params.source) {
      item.source = params.source;
    }
  } else {
    item.status = "retired";
  }

  writeExpectationFile(match.filePath, items);
  return { filePath: match.filePath, item };
}
