import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import { cleanupMarkCleanedCommand, readCleanupScript } from "../commands/cleanup.js";
import { runDispatchAnalyze } from "../commands/dispatch.js";
import { runDoctor } from "../commands/doctor.js";
import {
  extractDbhubConfigPathFromToml,
  extractDbhubSourceIds,
  extractMcpServerSections,
  runPreflight,
} from "../commands/preflight.js";
import {
  loadConfig,
  resolveDefaultWorkspaceRoot,
  resolveEffectiveRepoMode,
  resolvePathFromRepo,
} from "../core/config.js";
import { resolveRoundDefects } from "../core/defect-store.js";
import { buildBugsExport, buildLocalFixPrompt, renderBugsExport } from "../core/export-bugs.js";
import { ExportRevisionError, exportVersion, withExportDelivery } from "../core/export-delivery.js";
import { buildOverviewExport, renderOverviewExport, type OverviewExportSafety } from "../core/export-overview.js";
import { verifyRunEvidence } from "../core/evidence-verifier.js";
import { ensureGitExclude, getCurrentBranch, isGitRepo } from "../core/git.js";
import {
  compareRounds,
  findRunDir,
  loadRunFile,
} from "../core/run-store.js";
import { blockedRetestNote, coreRiskTable, decideRound, readRoundDecision } from "../core/round-decision.js";
import { ConfigSchema, type RunFile, type SelftestConfig } from "../core/schemas.js";
import { readDelivery } from "../core/delivery.js";
import { reviewRoundCommand } from "../commands/review.js";
import { isExecutionStep, readStepLog } from "../core/step-log.js";
import { atomicWriteFile, ensureDir, findPackageRoot } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import {
  browseLocalDirectory,
  buildSelftestLaunchPrompt,
  CodexSessionManager,
  detectCodexStatus,
  type LaunchSessionRequest,
} from "./codex-bridge.js";
import {
  extractEvidenceCasePrefix,
  loadExternalResources,
  parseCoverageMatrixFromMarkdown,
  parseDetailsSections,
  parseStructuredReport,
  parseVisualComparisons,
  scanRoundAttachments,
  type CoverageMatrixRow,
} from "./report-parser.js";
import { coverageText, reviewCore } from "../core/core-coverage.js";

export type { CoverageMatrixRow };
export { parseCoverageMatrixFromMarkdown as parseCoverageMatrix };

export interface UiServerOptions {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  uiDistDir?: string;
  codexConfigPaths?: string[];
  codexBin?: string;
  codexArgs?: string[];
}

export interface RepoProbeInfo {
  path: string;
  resolvedPath: string;
  exists: boolean;
  isGitRepo: boolean;
  branch: string | null;
}

export interface EvidenceFileItem {
  name: string;
  relPath: string;
  category: "image" | "api-json" | "db-json" | "json" | "log" | "other";
  size: number;
  referenced: boolean;
  casePrefix: string;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".md": "text/markdown; charset=utf-8",
  ".sql": "text/plain; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".log": "text/plain; charset=utf-8",
  ".har": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error("Request body exceeds 2MB limit"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = relative(rootDir, candidatePath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) &&
    !isAbsolute(rel)
  );
}

function probeRepoPath(repoRoot: string, rawPath: string): RepoProbeInfo {
  const resolvedPath = resolvePathFromRepo(repoRoot, rawPath);
  const exists = existsSync(resolvedPath) && statSync(resolvedPath).isDirectory();
  const gitOk = exists && isGitRepo(resolvedPath);
  return {
    path: rawPath,
    resolvedPath,
    exists,
    isGitRepo: gitOk,
    branch: gitOk ? getCurrentBranch(resolvedPath) : null,
  };
}

/**
 * Discovers logical DBHub MCP aliases and `source_id` names from Codex config.toml -> dbhub.toml.
 * NEVER returns DSNs, passwords, or raw TOML file contents.
 */
function discoverDbhubHints(
  repoRoot: string,
  codexConfigPaths?: string[],
): { mcpAliases: string[]; sourceIds: string[] } {
  const paths = (
    codexConfigPaths ?? [
      join(repoRoot, ".codex", "config.toml"),
      join(homedir(), ".codex", "config.toml"),
    ]
  ).filter((p) => existsSync(p));

  const aliasSet = new Set<string>();
  const sourceIdSet = new Set<string>();

  for (const cfgPath of paths) {
    try {
      const sections = extractMcpServerSections(readFileSync(cfgPath, "utf8"));
      for (const sec of sections) {
        const isDbhub =
          sec.name === "dbhub" ||
          /\bdbhub\b|@bytebase\/dbhub|dbhub\.toml/i.test(sec.body);
        if (!isDbhub) continue;
        aliasSet.add(sec.name);
        const dbhubTomlPath = extractDbhubConfigPathFromToml(sec.body);
        if (dbhubTomlPath && existsSync(dbhubTomlPath)) {
          for (const sid of extractDbhubSourceIds(
            readFileSync(dbhubTomlPath, "utf8"),
          )) {
            sourceIdSet.add(sid);
          }
        }
      }
    } catch {
      // ignore unreadable codex config
    }
  }

  return {
    mcpAliases: Array.from(aliasSet),
    sourceIds: Array.from(sourceIdSet),
  };
}

function cleanConfigPayload(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const clone = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;

  const stripEmptyStr = (obj: Record<string, unknown> | undefined, keys: string[]) => {
    if (!obj) return;
    for (const k of keys) {
      if (typeof obj[k] === "string" && obj[k].trim() === "") {
        delete obj[k];
      }
    }
  };

  stripEmptyStr(clone.env as Record<string, unknown> | undefined, [
    "frontend_base_url",
    "api_base_url",
    "health_check_url",
  ]);
  stripEmptyStr(clone.backend as Record<string, unknown> | undefined, [
    "test_cmd",
    "openapi_url",
  ]);
  stripEmptyStr(clone.database as Record<string, unknown> | undefined, [
    "source_id",
    "dbhub_config",
  ]);

  const project = clone.project as Record<string, unknown> | undefined;
  if (project?.repos && typeof project.repos === "object") {
    const repos = project.repos as Record<string, unknown>;
    for (const side of ["backend", "frontend"]) {
      const r = repos[side] as Record<string, unknown> | undefined;
      if (!r || typeof r.path !== "string" || r.path.trim() === "") {
        delete repos[side];
      } else {
        stripEmptyStr(r, ["base_branch"]);
      }
    }
    if (Object.keys(repos).length === 0) {
      delete project.repos;
    }
  }

  const browser = clone.browser as Record<string, unknown> | undefined;
  if (browser) {
    stripEmptyStr(browser.playwright_mcp as Record<string, unknown> | undefined, [
      "storage_state",
      "output_dir",
    ]);
    stripEmptyStr(browser.ego as Record<string, unknown> | undefined, [
      "server_name",
    ]);
    if (browser.roles && typeof browser.roles === "object") {
      for (const roleVal of Object.values(
        browser.roles as Record<string, Record<string, unknown>>,
      )) {
        stripEmptyStr(roleVal, [
          "state_file",
          "ego_profile_id",
          "verify_url",
          "expired_indicator",
          "token_storage_key",
          "token_header",
        ]);
      }
    }
  }

  return clone;
}

function extractTitleFromCharter(runDir: string, fallback: string): string {
  const charterPath = join(runDir, "charter.md");
  if (!existsSync(charterPath)) return fallback;
  const firstHeading = readFileSync(charterPath, "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith("# "));
  if (!firstHeading) return fallback;
  return firstHeading
    .replace(/^#\s*/, "")
    .replace(/^(?:自测清单|产品验收自测清单)[：:]\s*/, "")
    .replace(/\s*[·・]\s*产品验收自测清单\s*$/, "")
    .trim() || fallback;
}

function hasRoundExecutionActivity(
  runDir: string,
  rf: RunFile,
  roundName: string,
): boolean {
  if (readStepLog(runDir, roundName).some(isExecutionStep)) return true;
  if (rf.records.some((r) => r.round === roundName)) return true;
  const evDir = join(runDir, "evidence", roundName);
  if (existsSync(evDir)) {
    try {
      const entries = readdirSync(evDir).filter((e) => e !== ".DS_Store");
      if (entries.length > 0) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

// Keep progress and previous-round context separate from the current recommendation.
function roundSummary(
  runDir: string,
  rf: RunFile,
  round: RunFile["rounds"][number],
  reportMarkdown: string | null,
  config: SelftestConfig,
  decision = readRoundDecision({ runDir, round, reportMarkdown }),
) {
  let executionStatus: string | null = null;
  const delivery = readDelivery(runDir, round.round, config);
  let previousConclusion: string | null = null;
  if (!reportMarkdown && round.status === "open") {
    for (let i = rf.rounds.indexOf(round) - 1; i >= 0; i -= 1) {
      const previous = rf.rounds[i]!;
      const reportPath = join(runDir, `report-${previous.round}.md`);
      if (!existsSync(reportPath)) continue;
      const prev = readRoundDecision({
        runDir, round: previous, reportMarkdown: readFileSync(reportPath, "utf8"),
      });
      previousConclusion = `上轮 ${previous.round}：${prev.headline}`;
      break;
    }
    if (delivery.invalidLog) {
      executionStatus = "步骤日志需复核";
    } else if (delivery.charter.status === "stale") {
      executionStatus = "清单需重新确认";
    } else if (previousConclusion || existsSync(join(runDir, `case-results-${round.round}.json`)) ||
        hasRoundExecutionActivity(runDir, rf, round.round)) {
      executionStatus = `${round.round} 执行中`;
    } else if (delivery.charter.status === "current") {
      executionStatus = "清单已确认，待执行";
    } else {
      executionStatus = existsSync(join(runDir, "charter.md")) ? "待确认清单" : "待执行";
    }
  }
  return {
    delivery,
    latestConclusion: decision.headline,
    latestConclusionDetail: decision.businessReason,
    recommendation: decision.recommendation,
    failureCount: decision.failureCount,
    uncardedFailures: decision.uncardedFailures,
    reviewNote: decision.conflict || decision.reviewNote,
    defectCount: decision.activeDefects.length,
    coreRiskCount: decision.coreRisks.length,
    verifiedScope: decision.verifiedScope,
    executionStatus,
    previousConclusion,
  };
}

// A failed preview must not expose source paths or excerpts of rejected evidence.
function exportSafety({ ok, imageFiles, findings, blockedReasons }: OverviewExportSafety) {
  return { ok, imageCount: imageFiles.length, issueCount: findings.length + blockedReasons.length };
}

function classifyEvidenceFile(
  absPath: string,
  name: string,
): EvidenceFileItem["category"] {
  const ext = extname(name).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"].includes(ext)) {
    return "image";
  }
  if (ext === ".json") {
    if (/-db\.json$|db-/i.test(name)) return "db-json";
    try {
      const sample = readFileSync(absPath, "utf8").slice(0, 600);
      if (sample.includes('"request"') && sample.includes('"response"')) {
        return "api-json";
      }
    } catch {
      // ignore
    }
    return "json";
  }
  if ([".log", ".txt", ".exit", ".sql"].includes(ext)) {
    return "log";
  }
  return "other";
}

function scanRoundEvidenceFiles(
  runDir: string,
  round: string,
  referencedSet: Set<string>,
): EvidenceFileItem[] {
  const evDir = join(runDir, "evidence", round);
  if (!existsSync(evDir)) return [];

  const items: EvidenceFileItem[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === ".DS_Store") continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const relPath = relative(runDir, full).replaceAll("\\", "/");
        items.push({
          name: entry,
          relPath,
          category: classifyEvidenceFile(full, entry),
          size: st.size,
          referenced: referencedSet.has(relPath) || referencedSet.has(entry),
          casePrefix: extractEvidenceCasePrefix(entry),
        });
      }
    }
  };
  walk(evDir);
  return items.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function resolveCurrentWorkspace(options: UiServerOptions): {
  configExists: boolean;
  configPath: string;
  workspaceRoot: string;
  repoRoot: string;
  config: SelftestConfig;
} {
  try {
    const loaded = loadConfig(options.cwd, {
      configPath: options.configPath,
      workspaceRoot: options.workspaceRoot,
    });
    return {
      configExists: true,
      configPath: loaded.configPath,
      workspaceRoot: loaded.workspaceRoot,
      repoRoot: loaded.repoRoot,
      config: loaded.config,
    };
  } catch {
    const workspaceRoot = resolveDefaultWorkspaceRoot(
      options.cwd,
      options.workspaceRoot,
    );
    const configPath = options.configPath
      ? resolvePathFromRepo(options.cwd, options.configPath)
      : join(workspaceRoot, "config.yaml");
    const defaultCfg = ConfigSchema.parse({
      project: { name: basename(options.cwd), workspace_root: "./selftest" },
      env: {
        frontend_base_url: "http://localhost:3000",
        api_base_url: "http://localhost:8080",
      },
    });
    return {
      configExists: false,
      configPath,
      workspaceRoot,
      repoRoot: options.cwd,
      config: defaultCfg,
    };
  }
}

export function createUiServer(options: UiServerOptions): {
  server: Server;
  start: (port: number) => Promise<{ url: string; port: number }>;
  close: () => Promise<void>;
} {
  const pkgRoot = findPackageRoot();
  const uiDistDir = options.uiDistDir ?? join(pkgRoot, "dist", "ui");
  const initialWs = resolveCurrentWorkspace(options);
  const codexManager = new CodexSessionManager({
    cwd: options.cwd,
    workspaceRoot: initialWs.workspaceRoot,
    configPath: initialWs.configPath,
    codexBin: options.codexBin,
    codexArgs: options.codexArgs,
  });

  const handleApi = async (
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    // 1. GET /api/workspace
    if (method === "GET" && pathname === "/api/workspace") {
      const ws = resolveCurrentWorkspace(options);
      sendJson(res, 200, {
        cwd: options.cwd,
        repoRoot: ws.repoRoot,
        workspaceRoot: ws.workspaceRoot,
        configPath: ws.configPath,
        configExists: ws.configExists,
        projectName: ws.config.project.name,
      });
      return;
    }

    // 2. GET /api/config
    if (method === "GET" && pathname === "/api/config") {
      const ws = resolveCurrentWorkspace(options);
      const repoProbes: Record<string, RepoProbeInfo> = {};
      if (ws.config.project.repos?.backend) {
        repoProbes.backend = probeRepoPath(
          ws.repoRoot,
          ws.config.project.repos.backend.path,
        );
      }
      if (ws.config.project.repos?.frontend) {
        repoProbes.frontend = probeRepoPath(
          ws.repoRoot,
          ws.config.project.repos.frontend.path,
        );
      }
      if (!ws.config.project.repos?.backend && !ws.config.project.repos?.frontend) {
        repoProbes.single = probeRepoPath(ws.repoRoot, ".");
      }

      const roleAuthStatus: Record<
        string,
        { exists: boolean; resolvedPath: string }
      > = {};
      for (const [roleName, roleCfg] of Object.entries(
        ws.config.browser.roles,
      )) {
        const statePath = roleCfg.state_file
          ? resolvePathFromRepo(ws.repoRoot, roleCfg.state_file)
          : join(ws.workspaceRoot, "auth", `${roleName}.json`);
        roleAuthStatus[roleName] = {
          exists: existsSync(statePath),
          resolvedPath: statePath,
        };
      }

      const dbhubHints = discoverDbhubHints(
        ws.repoRoot,
        options.codexConfigPaths,
      );

      sendJson(res, 200, {
        configExists: ws.configExists,
        configPath: ws.configPath,
        workspaceRoot: ws.workspaceRoot,
        config: ws.config,
        repoProbes,
        roleAuthStatus,
        dbhubHints,
      });
      return;
    }

    // 3. POST /api/probe-repo
    if (method === "POST" && pathname === "/api/probe-repo") {
      const body = (await readJsonBody(req)) as { path?: string };
      if (!body.path || typeof body.path !== "string") {
        sendJson(res, 400, { ok: false, error: "path is required" });
        return;
      }
      sendJson(res, 200, probeRepoPath(options.cwd, body.path));
      return;
    }

    // 4. PUT /api/config
    if (method === "PUT" && pathname === "/api/config") {
      const rawBody = await readJsonBody(req);
      const cleaned = cleanConfigPayload(rawBody);
      const parsed = ConfigSchema.safeParse(cleaned);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: "配置校验未通过，请检查标红字段",
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        });
        return;
      }

      const ws = resolveCurrentWorkspace(options);
      const nextWorkspace = resolvePathFromRepo(
        options.cwd,
        parsed.data.project.workspace_root,
      );
      ensureDir(nextWorkspace);
      ensureDir(join(nextWorkspace, "runs"));
      ensureDir(join(nextWorkspace, "expectations"));
      ensureDir(join(nextWorkspace, "auth"));

      const targetConfigPath = options.configPath
        ? resolvePathFromRepo(options.cwd, options.configPath)
        : join(nextWorkspace, "config.yaml");

      atomicWriteFile(
        targetConfigPath,
        stringifyYaml(parsed.data, { lineWidth: 100 }),
      );

      if (nextWorkspace.startsWith(options.cwd)) {
        const rel = relative(options.cwd, nextWorkspace).replace(/\/+$/, "");
        if (rel && !rel.startsWith("..")) {
          ensureGitExclude(options.cwd, [`${rel}/`]);
        }
      }

      sendJson(res, 200, {
        ok: true,
        configPath: targetConfigPath,
        config: parsed.data,
      });
      return;
    }

    // 5. GET /api/doctor
    if (method === "GET" && pathname === "/api/doctor") {
      const resDoctor = runDoctor({
        codexConfigPathOverride: options.codexConfigPaths?.[0],
      });
      sendJson(res, 200, resDoctor);
      return;
    }

    // 6. POST /api/preflight
    if (method === "POST" && pathname === "/api/preflight") {
      const body = (await readJsonBody(req)) as {
        capabilities?: string[];
        roles?: string[];
        driver?: string;
        skipHttp?: boolean;
      };
      const ws = resolveCurrentWorkspace(options);
      if (!ws.configExists) {
        sendJson(res, 400, {
          ok: false,
          error: "尚未保存 selftest/config.yaml，请先保存配置后再运行预检。",
        });
        return;
      }
      const capabilities =
        Array.isArray(body.capabilities) && body.capabilities.length > 0
          ? body.capabilities
          : ["api"];
      const roles =
        body.roles ??
        (capabilities.includes("ui") ? Object.keys(ws.config.browser.roles) : []);
      const resPreflight = await runPreflight({
        cwd: options.cwd,
        configPath: options.configPath,
        workspaceRoot: options.workspaceRoot,
        capabilities,
        roles,
        driverOverride: body.driver,
        skipHttp: Boolean(body.skipHttp),
        codexConfigPaths: options.codexConfigPaths,
      });
      sendJson(res, 200, resPreflight);
      return;
    }

    // 7. GET /api/runs
    if (method === "GET" && pathname === "/api/runs") {
      const ws = resolveCurrentWorkspace(options);
      const runsDir = join(ws.workspaceRoot, "runs");
      if (!existsSync(runsDir)) {
        sendJson(res, 200, { runs: [] });
        return;
      }

      const items: Array<ReturnType<typeof roundSummary> & {
        runId: string;
        slug: string;
        title: string;
        dirName: string;
        branch: string;
        env: string;
        latestRound: string;
        latestStartedAt: string;
        roundsCount: number;
        recordsCount: number;
        unregisteredCount: number;
        drivers: string[];
      }> = [];

      for (const entry of readdirSync(runsDir)) {
        const full = join(runsDir, entry);
        if (!statSync(full).isDirectory()) continue;
        if (!existsSync(join(full, "run.json"))) continue;
        try {
          const rf: RunFile = loadRunFile(full);
          const latest = rf.rounds[rf.rounds.length - 1]!;
          const reportPath = join(full, `report-${latest.round}.md`);
          const reportMd = existsSync(reportPath)
            ? readFileSync(reportPath, "utf8")
            : null;
          items.push({
            runId: rf.runId,
            slug: rf.slug ?? entry.replace(`${rf.runId}-`, ""),
            title: extractTitleFromCharter(full, rf.slug ?? rf.runId),
            dirName: entry,
            branch: rf.branch,
            env: rf.env,
            latestRound: latest.round,
            latestStartedAt: latest.startedAt,
            ...roundSummary(full, rf, latest, reportMd, ws.config),
            roundsCount: rf.rounds.length,
            recordsCount: rf.records.length,
            unregisteredCount: rf.unregistered.filter(u => !u.resolution).length,
            drivers: rf.rounds
              .map((r) => r.metrics?.browserDriver ?? r.browserDriver)
              .filter((d): d is NonNullable<typeof d> => Boolean(d)),
          });
        } catch {
          // skip malformed run dir
        }
      }

      items.sort((a, b) => b.latestStartedAt.localeCompare(a.latestStartedAt));
      sendJson(res, 200, { runs: items });
      return;
    }

    // 8. /api/runs/:runId/...
    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(\/.*)?$/);
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1]!);
      const subPath = runMatch[2] ?? "";
      const ws = resolveCurrentWorkspace(options);
      const runsDir = join(ws.workspaceRoot, "runs");
      const runDir = findRunDir(runsDir, runId);

      // GET /api/runs/:runId/file?path=...
      if (method === "GET" && subPath === "/file") {
        const relPath = url.searchParams.get("path") ?? "";
        if (!relPath || isAbsolute(relPath)) {
          sendJson(res, 400, { ok: false, error: "Relative path inside runDir is required" });
          return;
        }
        const candidate = resolve(runDir, relPath);
        if (!isInsideDir(runDir, candidate) || !existsSync(candidate)) {
          sendJson(res, 404, { ok: false, error: "File not found inside run directory" });
          return;
        }
        const realRoot = realpathSync(runDir);
        const realFile = realpathSync(candidate);
        if (!isInsideDir(realRoot, realFile) || !statSync(realFile).isFile()) {
          sendJson(res, 403, { ok: false, error: "Access outside run directory denied" });
          return;
        }

        const ext = extname(realFile).toLowerCase();
        const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
        // Historical reports may still link to a script generated before
        // circular dependencies blocked cleanup. Keep the original on disk.
        const cleanupRound = relative(realRoot, realFile).match(/^cleanup-(R[1-9]\d*)\.sql$/)?.[1];
        if (cleanupRound) {
          const run = loadRunFile(runDir);
          const round = run.rounds.find(r => r.round === cleanupRound);
          if (round) {
            const script = readCleanupScript(runDir, run, round, ws.config.database.cleanup_table_order);
            if (script.blocked) {
              res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
              res.end(`${script.sql ?? "-- BLOCKED\n"}-- Review the original file locally for audit only.\n`);
              return;
            }
          }
        }
        res.writeHead(200, {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(realFile));
        return;
      }

      const reviewMatch = subPath.match(/^\/rounds\/(R[1-9]\d*)\/review$/);
      if (method === "POST" && reviewMatch) {
        const body = await readJsonBody(req) as Record<string, string>;
        if (!["gate", "revision", "by", "note"].every(k => typeof body?.[k] === "string" && body[k]?.trim())) {
          sendJson(res, 400, { ok: false, error: "请指定审核对象、预览版本、审核人和审核说明" });
          return;
        }
        try {
          const delivery = reviewRoundCommand({
            cwd: options.cwd, configPath: options.configPath, workspaceRoot: options.workspaceRoot,
            runId, round: reviewMatch[1]!, gate: body.gate, revision: body.revision, by: body.by, note: body.note,
          });
          sendJson(res, 200, { ok: true, delivery });
        } catch (error) {
          sendJson(res, 409, { ok: false, error: (error as Error).message });
        }
        return;
      }

      // POST /api/runs/:runId/mark-cleaned
      if (method === "POST" && subPath === "/mark-cleaned") {
        const body = (await readJsonBody(req)) as { round?: string };
        if (!body.round) {
          sendJson(res, 400, { ok: false, error: "round is required" });
          return;
        }
        const marked = cleanupMarkCleanedCommand({
          cwd: options.cwd,
          configPath: options.configPath,
          workspaceRoot: options.workspaceRoot,
          runId,
          round: body.round,
        });
        sendJson(res, 200, { ok: true, ...marked });
        return;
      }

      // Export & Handoff routes: /api/runs/:runId/rounds/:round/...
      const roundExportMatch = subPath.match(
        /^\/rounds\/([^/]+)\/(export\/preview|export\/overview|export\/bugs|local-fix-prompt)$/,
      );
      if (roundExportMatch) {
        const roundName = decodeURIComponent(roundExportMatch[1]!);
        const action = roundExportMatch[2]!;
        let cfg: SelftestConfig;
        try {
          cfg = loadConfig(options.cwd, {
            configPath: options.configPath,
            workspaceRoot: options.workspaceRoot,
          }).config;
        } catch {
          cfg = ConfigSchema.parse({ project: { name: ws.config.project.name } });
        }

        const tryExport = <T>(build: () => T): T | undefined => {
          try {
            return build();
          } catch (err) {
            if (err instanceof ExportRevisionError) {
              sendJson(res, 409, { ok: false, error: err.message });
            } else if (err instanceof CliError) {
              // CLI diagnostics can identify a private source file or contain rejected text.
              sendJson(res, 422, { ok: false, error: "外发检查未通过，请核对选中的缺陷、证据与导出范围。" });
            } else {
              sendJson(res, 500, { ok: false, error: "导出失败，请检查本轮归档是否完整。" });
            }
          }
        };

        if (method === "GET" && action === "export/preview") {
          const params = { runDir, round: roundName, config: cfg, failOnSafetyError: false };
          const preview = tryExport(() => withExportDelivery(params, delivery => ({
            ovDefects: renderOverviewExport({ ...params, images: "defects" }, delivery),
            ovNone: renderOverviewExport({ ...params, images: "none" }, delivery),
            bugsRes: renderBugsExport({ ...params, allowEmpty: true }, delivery),
          })));
          if (!preview) return;
          const { ovDefects, ovNone, bugsRes } = preview;

          sendJson(res, 200, {
            delivery: exportVersion(ovDefects.delivery),
            overview: {
              fileName: ovDefects.fileName,
              title: ovDefects.title,
              recommendation: ovDefects.recommendation,
              verdictHeadline: ovDefects.verdictHeadline,
              verdictReason: ovDefects.verdictReason,
              defectCount: ovDefects.defectCount,
              coreRiskCount: ovDefects.pendingCount,
              pendingCount: ovDefects.pendingCount,
              verifiedScope: ovDefects.verifiedScope,
              imageCount: ovDefects.imageCount,
              estimatedHtmlBytesDefects: ovDefects.estimatedHtmlBytes,
              estimatedHtmlBytesNone: ovNone.estimatedHtmlBytes,
              textSummary: ovNone.safety.ok ? ovNone.textSummary : "",
              safety: exportSafety(ovDefects.safety),
              textSafety: exportSafety(ovNone.safety),
            },
            bugs: {
              fileName: bugsRes.fileName,
              defectSource: bugsRes.defectSource,
              allDefects: bugsRes.allDefects,
              includedIds: bugsRes.includedDefects.map((d) => d.id),
              evidenceCount: bugsRes.evidenceFiles.length,
              totalEvidenceInRound: bugsRes.totalEvidenceInRound,
              filteredOutCount: bugsRes.filteredOutCount,
              estimatedZipBytes: bugsRes.estimatedZipBytes,
              safety: exportSafety(bugsRes.safety),
            },
          });
          return;
        }

        if (method === "POST" && action === "export/overview") {
          const body = (await readJsonBody(req)) as {
            format?: "html" | "text";
            images?: "defects" | "none";
            revision?: string;
          };
          const result = tryExport(() => buildOverviewExport({
            runDir,
            round: roundName,
            config: cfg,
            expectedRevision: body.revision,
            images: body.format === "text" || body.images === "none" ? "none" : "defects",
            failOnSafetyError: true,
          }));
          if (!result) return;
          if (body.format === "text") {
            sendJson(res, 200, { ok: true, delivery: exportVersion(result.delivery), textSummary: result.textSummary });
            return;
          }
          const encodedName = encodeURIComponent(result.fileName);
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Disposition": `attachment; filename="overview.html"; filename*=UTF-8''${encodedName}`,
            "Cache-Control": "no-store",
          });
          res.end(result.html);
          return;
        }

        if (method === "POST" && action === "export/bugs") {
          const body = (await readJsonBody(req)) as {
            bugIds?: string[];
            layout?: "flat" | "split";
            dryRun?: boolean;
            revision?: string;
          };
          const dryRun = Boolean(body.dryRun);
          const result = tryExport(() => buildBugsExport({
            runDir,
            round: roundName,
            config: cfg,
            expectedRevision: body.revision,
            bugIds: Array.isArray(body.bugIds) ? body.bugIds : undefined,
            layout: body.layout === "split" ? "split" : "flat",
            allowEmpty: dryRun,
            failOnSafetyError: !dryRun,
          }));
          if (!result) return;
          if (dryRun) {
            sendJson(res, 200, {
              ok: true,
              delivery: exportVersion(result.delivery),
              fileName: result.fileName,
              includedCount: result.includedDefects.length,
              evidenceCount: result.evidenceFiles.length,
              totalEvidenceInRound: result.totalEvidenceInRound,
              filteredOutCount: result.filteredOutCount,
              estimatedZipBytes: result.estimatedZipBytes,
              safety: exportSafety(result.safety),
            });
            return;
          }
          const encodedName = encodeURIComponent(result.fileName);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="bugs.zip"; filename*=UTF-8''${encodedName}`,
            "Cache-Control": "no-store",
          });
          res.end(result.zipBuffer);
          return;
        }

        if (method === "POST" && action === "local-fix-prompt") {
          const body = (await readJsonBody(req)) as { bugId?: string };
          if (!body.bugId?.trim()) {
            sendJson(res, 400, { ok: false, error: "bugId is required" });
            return;
          }
          const resolved = resolveRoundDefects({ runDir, round: roundName });
          const defect = resolved.defects.find(
            (d) => d.id.toUpperCase() === body.bugId!.trim().toUpperCase(),
          );
          if (!defect) {
            sendJson(res, 404, { ok: false, error: `Defect ${body.bugId} not found` });
            return;
          }
          const prompt = buildLocalFixPrompt({
            reportPath: join(runDir, `report-${roundName}.md`),
            evidenceDir: join(runDir, "evidence", roundName),
            defect,
          });
          sendJson(res, 200, { ok: true, prompt });
          return;
        }
      }

      // GET /api/runs/:runId?round=R1
      if (method === "GET" && subPath === "") {
        const runFile = loadRunFile(runDir);
        const requestedRound = url.searchParams.get("round");
        const roundObj =
          (requestedRound
            ? runFile.rounds.find((r) => r.round === requestedRound)
            : runFile.rounds[runFile.rounds.length - 1]) ?? runFile.rounds[0]!;
        const roundName = roundObj.round;

        const charterPath = join(runDir, "charter.md");
        const charterMarkdown = existsSync(charterPath)
          ? readFileSync(charterPath, "utf8")
          : null;

        const reportFileName = `report-${roundName}.md`;
        const reportPath = join(runDir, reportFileName);
        const reportMarkdown = existsSync(reportPath)
          ? readFileSync(reportPath, "utf8")
          : null;

        const detailsFileName = `details-${roundName}.md`;
        const detailsPath = join(runDir, detailsFileName);
        const detailsMarkdown = existsSync(detailsPath)
          ? readFileSync(detailsPath, "utf8")
          : null;

        const addendums = readdirSync(runDir)
          .filter(
            (f) =>
              f.startsWith(`report-${roundName}-`) && f.endsWith(".md"),
          )
          .sort()
          .map((fileName) => ({
            fileName,
            content: readFileSync(join(runDir, fileName), "utf8"),
          }));

        const { fileName: cleanupFileName, sql: cleanupSql, warning: cleanupWarning } = readCleanupScript(
          runDir, runFile, roundObj, ws.config.database.cleanup_table_order,
        );

        const evidenceVerify = reportMarkdown
          ? verifyRunEvidence({ runDir, round: roundName })
          : null;

        const review = reviewCore(runDir, roundName, reportPath);
        const coverageResolved = review.matrix;

        const structuredReport = parseStructuredReport({
          reportMarkdown,
          detailsMarkdown,
          roundName,
        });
        const decision = decideRound({ round: roundObj, review });
        structuredReport.pendingTable = decision.coreRisks.length ? coreRiskTable(decision).table : null;
        structuredReport.pendingProseMarkdown = null;
        const byId = new Map(review.defects.map(d => [d.id, d]));
        const structuredDefects = decision.activeDefects.map(card => {
          const defect = byId.get(card.id)!;
          const note = blockedRetestNote(card);
          return note && !defect.acceptance.includes(note)
            ? { ...defect, acceptance: [...defect.acceptance, note] } : defect;
        });
        const detailsSections = parseDetailsSections(detailsMarkdown);
        const visualComparisons = parseVisualComparisons(
          detailsMarkdown,
          reportMarkdown,
        );
        const externalResources = loadExternalResources(runDir, roundName);
        const roundAttachments = scanRoundAttachments(runDir, roundName);

        // Collect all referenced evidence paths from evidenceVerify + coverageRows + defect cards + visualComparisons
        const referencedSet = new Set<string>();
        for (const v of evidenceVerify?.validLinks ?? []) {
          referencedSet.add(v.replace(/^\.\//, ""));
        }
        for (const r of coverageResolved.rows) {
          for (const l of r.evidenceLinks) {
            referencedSet.add(l.target.replace(/^\.\//, ""));
          }
        }
        for (const d of structuredReport.defects) {
          for (const l of d.evidenceLinks) {
            referencedSet.add(l.target.replace(/^\.\//, ""));
          }
        }
        for (const vc of visualComparisons) {
          if (vc.leftPath) referencedSet.add(vc.leftPath.replace(/^\.\//, ""));
          if (vc.rightPath) referencedSet.add(vc.rightPath.replace(/^\.\//, ""));
        }

        const evidenceFiles = scanRoundEvidenceFiles(
          runDir,
          roundName,
          referencedSet,
        );
        const summary = roundSummary(runDir, runFile, roundObj, reportMarkdown, ws.config, decision);
        const stepLog = summary.delivery.invalidLog ? [] : readStepLog(runDir, roundName);
        const compare =
          runFile.rounds.length >= 2 ? compareRounds(runFile) : null;

        const roundRecords = runFile.records.filter(
          (r) => r.round === roundName,
        );
        const roundUnregistered = runFile.unregistered.filter(
          (u) => u.round === roundName && !u.resolution,
        );

        sendJson(res, 200, {
          title: extractTitleFromCharter(runDir, runFile.slug ?? runFile.runId),
          runDir,
          runFile,
          activeRound: roundObj,
          ...summary,
          charterMarkdown,
          reportFileName,
          reportMarkdown,
          detailsFileName: detailsMarkdown ? detailsFileName : null,
          detailsMarkdown,
          detailsSections,
          structuredReport,
          structuredDefects,
          defectSource: review.defectSource,
          addendums,
          coverageSource: coverageResolved.source,
          reqCoverageText: coverageText(review.reqCoverage),
          coverageRows: coverageResolved.rows,
          coverageCounts: coverageResolved.counts,
          assertionCoverage: review.assertionCoverage,
          visualComparisons,
          externalResources,
          roundAttachments,
          evidenceVerify,
          evidenceFiles,
          cleanupFileName,
          cleanupSql,
          cleanupWarning,
          roundRecords,
          roundUnregistered,
          stepLog,
          compare,
        });
        return;
      }
    }

    // 9. GET /api/fs/browse?path=...
    if (method === "GET" && pathname === "/api/fs/browse") {
      const target = url.searchParams.get("path") ?? undefined;
      const ws = resolveCurrentWorkspace(options);
      sendJson(res, 200, browseLocalDirectory(target, ws.repoRoot));
      return;
    }

    // 10. GET /api/analyze (Live Git diff summary before launching test)
    if (method === "GET" && pathname === "/api/analyze") {
      try {
        const result = runDispatchAnalyze({
          cwd: options.cwd,
          configPath: options.configPath,
          workspaceRoot: options.workspaceRoot,
        });
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    // 11. GET /api/codex/status
    if (method === "GET" && pathname === "/api/codex/status") {
      sendJson(res, 200, detectCodexStatus(options.codexBin));
      return;
    }

    // 12. POST /api/codex/preview-prompt
    if (method === "POST" && pathname === "/api/codex/preview-prompt") {
      const body = (await readJsonBody(req)) as LaunchSessionRequest;
      let repoMode = body.repoMode;
      let runUnitTests = body.runUnitTests;
      try {
        const loaded = loadConfig(options.cwd, {
          configPath: options.configPath,
          workspaceRoot: options.workspaceRoot,
        });
        repoMode ??= resolveEffectiveRepoMode(loaded);
        runUnitTests ??= loaded.config.backend.run_unit_tests;
      } catch {
        // config may not exist yet
      }
      sendJson(res, 200, {
        prompt: buildSelftestLaunchPrompt({ ...body, repoMode, runUnitTests }),
      });
      return;
    }

    // 13. GET /api/codex/sessions
    if (method === "GET" && pathname === "/api/codex/sessions") {
      sendJson(res, 200, { sessions: codexManager.listSessions() });
      return;
    }

    // 14. POST /api/codex/sessions
    if (method === "POST" && pathname === "/api/codex/sessions") {
      const body = (await readJsonBody(req)) as LaunchSessionRequest;
      let detailedTiming = false;
      let repoMode = body.repoMode;
      let runUnitTests = body.runUnitTests;
      try {
        const loaded = loadConfig(options.cwd, {
          configPath: options.configPath,
          workspaceRoot: options.workspaceRoot,
        });
        detailedTiming = !!loaded.config.execution?.metrics?.detailed_timing;
        repoMode ??= resolveEffectiveRepoMode(loaded);
        runUnitTests ??= loaded.config.backend.run_unit_tests;
      } catch {
        // ignore if config missing
      }
      const session = await codexManager.startSession({
        title: body.title,
        mode: body.mode === "rerun" ? "rerun" : "new",
        rerunRunId: body.rerunRunId,
        reuseCharter: Boolean(body.reuseCharter),
        prdPaths: Array.isArray(body.prdPaths) ? body.prdPaths : [],
        prdNotes: typeof body.prdNotes === "string" ? body.prdNotes : "",
        capabilities:
          Array.isArray(body.capabilities) && body.capabilities.length > 0
            ? body.capabilities
            : ["api"],
        driverOverride: body.driverOverride || undefined,
        approvalMode:
          body.approvalMode === "on-request" ? "on-request" : "auto-safe",
        model: body.model || undefined,
        repoMode,
        runUnitTests,
        detailedTiming,
      });
      sendJson(res, 201, { ok: true, session });
      return;
    }

    // 15. /api/codex/sessions/:sessionId/...
    const sessMatch = pathname.match(/^\/api\/codex\/sessions\/([^/]+)(\/.*)?$/);
    if (sessMatch) {
      const sessionId = decodeURIComponent(sessMatch[1]!);
      const sub = sessMatch[2] ?? "";

      if (method === "GET" && sub === "") {
        const session = codexManager.getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: "Session not found" });
          return;
        }
        sendJson(res, 200, { session });
        return;
      }

      if (method === "GET" && sub === "/events") {
        const session = codexManager.getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { ok: false, error: "Session not found" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const sendEvent = (event: string, data: unknown) => {
          if (res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };

        // Immediately send current full snapshot
        sendEvent("session", session);

        const unsub = codexManager.subscribe(sessionId, (ev, data) => {
          sendEvent(ev, data);
        });
        const heartbeat = setInterval(() => {
          if (!res.writableEnded) res.write(": keepalive\n\n");
        }, 15000);

        req.on("close", () => {
          clearInterval(heartbeat);
          unsub();
        });
        return;
      }

      if (method === "POST" && sub === "/confirm-charter") {
        const body = (await readJsonBody(req)) as Record<string, string>;
        if (!body || !["runId", "round", "revision", "by", "note"].every(
          key => typeof body[key] === "string" && body[key].trim(),
        )) {
          sendJson(res, 400, { ok: false, error: "请提供任务、轮次、清单版本、审核人和确认理由" });
          return;
        }
        try {
          const session = await codexManager.sendMessage(sessionId, {
            runId: body.runId!, round: body.round!, revision: body.revision!,
            by: body.by!, note: body.note!,
          });
          sendJson(res, 200, { ok: true, session });
        } catch (err) {
          sendJson(res, 409, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (method === "POST" && sub === "/message") {
        const body = (await readJsonBody(req)) as { text?: string };
        if (typeof body?.text !== "string" || !body.text.trim()) {
          sendJson(res, 400, { ok: false, error: "text is required" });
          return;
        }
        const session = await codexManager.sendMessage(sessionId, body.text);
        sendJson(res, 200, { ok: true, session });
        return;
      }

      if (method === "POST" && sub === "/approve") {
        const body = (await readJsonBody(req)) as {
          rpcId?: string | number;
          decision?: "accept" | "acceptForSession" | "decline";
        };
        if (body.rpcId === undefined || !body.decision) {
          sendJson(res, 400, { ok: false, error: "rpcId and decision are required" });
          return;
        }
        const session = codexManager.respondApproval(
          sessionId,
          body.rpcId,
          body.decision,
        );
        sendJson(res, 200, { ok: true, session });
        return;
      }

      if (method === "POST" && sub === "/interrupt") {
        const session = await codexManager.interruptSession(sessionId);
        sendJson(res, 200, { ok: true, session });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
  };

  const handleStatic = (res: ServerResponse, pathname: string): void => {
    if (!existsSync(uiDistDir)) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(
        `UI assets not built at ${uiDistDir}. Run "npm run build" in selftest-kit.`,
      );
      return;
    }

    const cleanPath = pathname === "/" ? "/index.html" : pathname;
    const rel = cleanPath.replace(/^\/+/, "");
    let filePath = resolve(uiDistDir, rel);

    if (!isInsideDir(uiDistDir, filePath) || !existsSync(filePath) || statSync(filePath).isDirectory()) {
      filePath = join(uiDistDir, "index.html");
    }

    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=3600",
    });
    res.end(readFileSync(filePath));
  };

  const server = createServer(async (req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${host}`);

    try {
      if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
      } else {
        handleStatic(res, url.pathname);
      }
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : String(err);
        sendJson(res, 500, { ok: false, error: message });
      }
    }
  });

  return {
    server,
    start(port: number) {
      return new Promise((resolvePromise, reject) => {
        server.once("error", reject);
        // SECURITY: strictly bind to loopback 127.0.0.1 only
        server.listen(port, "127.0.0.1", () => {
          server.removeListener("error", reject);
          const addr = server.address();
          const actualPort =
            addr && typeof addr === "object" ? addr.port : port;
          resolvePromise({
            port: actualPort,
            url: `http://127.0.0.1:${actualPort}`,
          });
        });
      });
    },
    close() {
      codexManager.close();
      return new Promise((resolvePromise, reject) => {
        server.close((err) => (err ? reject(err) : resolvePromise()));
      });
    },
  };
}
