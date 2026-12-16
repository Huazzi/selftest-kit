import { join, resolve } from "node:path";
import { loadConfig, resolveTargetRepos } from "../core/config.js";
import {
  checkExpectations,
  loadAllExpectations,
  proposeExpectations,
  transitionExpectationStatus,
} from "../core/expectation-store.js";
import { getDiffFiles } from "../core/git.js";
import { computePrdFingerprints } from "../core/prd-fingerprint.js";
import { ExpectationStatusSchema } from "../core/schemas.js";
import { CliError } from "../utils/output.js";

export function expectCheckCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  baseRef?: string;
  requirementVersion?: string;
  prdPaths?: string[];
  dryRun?: boolean;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const targets = resolveTargetRepos(loaded, params.baseRef);
  const diffPathSet = new Set<string>();

  for (const target of targets) {
    for (const f of getDiffFiles(target.path, target.baseBranch)) {
      diffPathSet.add(f.path);
      if (target.role !== "single") {
        diffPathSet.add(`${target.role}:${f.path}`);
      }
    }
  }

  const prdFingerprints =
    params.prdPaths && params.prdPaths.length > 0
      ? computePrdFingerprints(params.prdPaths, params.cwd)
      : undefined;

  const expectationsDir = join(loaded.workspaceRoot, "expectations");

  return checkExpectations({
    expectationsDir,
    diffPaths: Array.from(diffPathSet),
    requirementVersion: params.requirementVersion,
    prdFingerprints,
    dryRun: params.dryRun,
  });
}

export function expectProposeCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  feature: string;
  filePath: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const expectationsDir = join(loaded.workspaceRoot, "expectations");
  const incomingYamlPath = resolve(params.cwd, params.filePath);

  return proposeExpectations({
    expectationsDir,
    feature: params.feature,
    incomingYamlPath,
  });
}

export function expectConfirmCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  id: string;
  confirmedBy: string;
  source?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const expectationsDir = join(loaded.workspaceRoot, "expectations");

  return transitionExpectationStatus({
    expectationsDir,
    id: params.id,
    targetStatus: "confirmed",
    confirmedBy: params.confirmedBy,
    source: params.source,
  });
}

export function expectRetireCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  id: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const expectationsDir = join(loaded.workspaceRoot, "expectations");

  return transitionExpectationStatus({
    expectationsDir,
    id: params.id,
    targetStatus: "retired",
  });
}

export function expectListCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  status?: string;
}) {
  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });
  const expectationsDir = join(loaded.workspaceRoot, "expectations");
  let all = loadAllExpectations(expectationsDir);

  if (params.status) {
    const parsed = ExpectationStatusSchema.safeParse(params.status);
    if (!parsed.success) {
      throw new CliError(
        `Invalid status "${params.status}". Expected: proposed | confirmed | needs_review | retired`,
        2,
      );
    }
    all = all.filter((e) => e.item.status === parsed.data);
  }

  return all.map((e) => ({
    id: e.item.id,
    feature: e.feature,
    status: e.item.status,
    title: e.item.title,
    source: e.item.source,
    confirmed_by: e.item.confirmed_by ?? null,
    confirmed_at: e.item.confirmed_at ?? null,
    layers: e.item.scope.layers,
  }));
}
