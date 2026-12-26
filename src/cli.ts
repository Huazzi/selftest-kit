import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { assetCommand } from "./commands/assets.js";
import { bootstrap } from "./commands/assets-bootstrap.js";
import { catalog, findAssets } from "./core/assets.js";
import { loadConfig } from "./core/config.js";
import { actSequence } from "./commands/act-seq.js";
import { apiRequestCommand, formatApiResult } from "./commands/api.js";
import { apiBatchCommand, formatBatchResult } from "./commands/api-batch.js";
import { charterLintCommand } from "./commands/charter.js";
import { reviewRoundCommand } from "./commands/review.js";
import { deliveryStamp } from "./core/export-delivery.js";
import { coverageText } from "./core/core-coverage.js";
import { describeEvidenceAction } from "./core/assertion-evidence.js";
import {
  cleanupGenCommand,
  cleanupMarkCleanedCommand,
} from "./commands/cleanup.js";
import { setEgoProfileCommand } from "./commands/config.js";
import { runDispatchAnalyze } from "./commands/dispatch.js";
import { runDoctor } from "./commands/doctor.js";
import {
  evidenceSanitizeCommand,
  evidenceVerifyCommand,
} from "./commands/evidence.js";
import {
  exportBugsCommand,
  exportOverviewCommand,
  runBugCommand,
  runVerdictCommand,
} from "./commands/export.js";
import { execReceipt, runExecCommand } from "./commands/exec.js";
import {
  expectCheckCommand,
  expectConfirmCommand,
  expectListCommand,
  expectProposeCommand,
  expectRetireCommand,
} from "./commands/expect.js";
import { installSkill, runInit } from "./commands/init.js";
import { renderCodexMcpConfig } from "./commands/mcp.js";
import { runPreflight } from "./commands/preflight.js";
import {
  recordAddBatchCommand,
  recordAddCommand,
  recordListCommand,
  recordCorrectCommand,
  recordUnregisteredCommand,
} from "./commands/record.js";
import {
  reportRenderCommand,
  runRecordCaseCommand,
} from "./commands/report.js";
import {
  runAmendCommand,
  runCompareCommand,
  runLogStepCommand,
  runMetricsCommand,
  runNextRoundCommand,
  runPaceCommand,
  runResumeCommand,
  runStartCommand,
  runStatusCommand,
} from "./commands/run.js";
import { runUiCommand } from "./commands/ui.js";
import { CliError, emitError, emitResult } from "./utils/output.js";

function csv(v?: string) {
  return v?.split(",").map(x => x.trim()).filter(Boolean);
}

function briefOptions(opts: { brief?: boolean; rows?: string; fields?: string; pick?: string; requestPick?: string }) {
  return { brief: opts.brief, rows: opts.rows, fields: csv(opts.fields), pick: csv(opts.pick), requestPick: csv(opts.requestPick) };
}

function stepOptions(opts: { worker?: string; group?: string; case?: string; category?: string }) {
  return { worker: opts.worker, group: opts.group, testCase: opts.case, category: opts.category };
}

interface GlobalOpts {
  json?: boolean;
  cwd?: string;
  config?: string;
  workspace?: string;
}

function getGlobalOpts(cmd: Command): {
  json: boolean;
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
} {
  const raw = cmd.optsWithGlobals() as GlobalOpts;
  return {
    json: Boolean(raw.json),
    cwd: raw.cwd ? resolve(raw.cwd) : process.cwd(),
    configPath: raw.config,
    workspaceRoot: raw.workspace,
  };
}

function parseIntOpt(value: string, name: string): number {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n) || n < 0) {
    throw new CliError(`Option ${name} must be a non-negative integer.`, 2);
  }
  return n;
}

function collectOption(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("selftest")
    .description(
      "Deterministic CLI for AI local self-testing (selftest-kit for Codex)",
    )
    .version("0.1.0")
    .option("--json", "Output machine-readable JSON")
    .option("--cwd <dir>", "Working directory of the target repository")
    .option("--config <path>", "Explicit path to selftest config.yaml")
    .option("--workspace <path>", "Explicit path to selftest workspace root");

  const assets = program.command("assets").description("Local project assets. Navigation only, never product expectations.");
  assets.command("bootstrap").option("--repo-scan").option("--from-runs").option("--dry-run")
    .action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(bootstrap(loadConfig(g.cwd,g),opts), r=>JSON.stringify(r,null,2),g.json);
    });
  assets.command("find").option("--api <path>").option("--route <path>").option("--role <role>").option("--text <keyword>")
    .action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(findAssets(loadConfig(g.cwd,g).workspaceRoot,opts), rows=>rows.map(a=>[a.id,a.kind,a.status,a.note,a.lastVerified].join(" ")).join("\n"),g.json);
    });
  for (const name of ["capture","review"]) {
    const action = assets.command(name).requiredOption("--run <id>").requiredOption("--round <round>")
      .requiredOption("--id <asset>").option("--evidence <path>", "File relative to evidence/<round>");
    if (name==="capture") action.requiredOption("--kind <kind>","fixture, flow, knowledge or probe")
      .option("--from-label <label>","Successful api batch --label").option("--file <path>")
      .option("--note <text>").option("--role <role>");
    else action.requiredOption("--outcome <outcome>","contract, product, or verified for knowledge/probe");
    action.action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(assetCommand(loadConfig(g.cwd,g),opts),r=>JSON.stringify(r),g.json);
    });
  }
  assets.command("index").action((_opts,cmd)=>{
    const g=getGlobalOpts(cmd);
    catalog(loadConfig(g.cwd,g).workspaceRoot);
    emitResult({ok:true},()=>"Updated assets/catalog.md",g.json);
  });

  // --- init ---
  program
    .command("init")
    .description("Initialize local selftest workspace (supports single-repo or split backend+frontend parent dir)")
    .option("--name <projectName>", "Project name for config.yaml")
    .option("--workspace-root <path>", "Workspace directory (default: ./selftest)")
    .option("--backend-repo <path>", "Optional backend git repo path (multi-repo mode)")
    .option("--frontend-repo <path>", "Optional frontend git repo path (multi-repo mode)")
    .option("--blackbox", "Pure black-box mode with no local code repository (repo_mode=none)")
    .option("--no-repo", "Alias for --blackbox (repo_mode=none)")
    .option(
      "--local-skill",
      "Install Codex skill into ./.agents/skills/selftest/ as well",
    )
    .option("--force", "Overwrite existing template files")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runInit({
        cwd: g.cwd,
        projectName: opts.name,
        workspaceRoot: opts.workspaceRoot ?? g.workspaceRoot,
        backendRepo: opts.backendRepo,
        frontendRepo: opts.frontendRepo,
        blackbox: Boolean(opts.blackbox || opts.repo === false),
        localSkill: Boolean(opts.localSkill),
        force: Boolean(opts.force),
      });
      emitResult(
        res,
        (r) =>
          [
            `Initialized selftest workspace at ${r.workspaceRoot}`,
            `Created: ${r.createdFiles.length} file(s); Skipped: ${r.skippedFiles.length} file(s)`,
            r.gitExclude.excludePath
              ? `.git/info/exclude: ${
                  r.gitExclude.updated
                    ? `added [${r.gitExclude.added.join(", ")}]`
                    : "already configured"
                }`
              : ".git/info/exclude: skipped (not a git repo)",
            r.skillInstalled
              ? `Codex skill installed (${r.skillInstalled.scope}): ${r.skillInstalled.destination}`
              : `Tip: run "selftest install-skill --global" to expose the skill to Codex in all repos.`,
            `Environment: node=${r.environmentCheck.nodeVersion}, agent-browser=${
              r.environmentCheck.hasAgentBrowser ? "found" : "missing"
            }, ego-browser=${
              r.environmentCheck.hasEgoBrowser ? "found" : "missing"
            }, npx=${r.environmentCheck.hasNpx ? "found" : "missing"}`,
          ].join("\n"),
        g.json,
      );
    });

  // --- install-skill ---
  program
    .command("install-skill")
    .description("Install selftest Codex skill globally (~/.agents/skills) or locally")
    .option("--global", "Install into ~/.agents/skills/selftest", true)
    .option("--local", "Install into ./.agents/skills/selftest")
    .option("--target <dir>", "Custom installation directory")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = installSkill({
        cwd: g.cwd,
        global: !opts.local,
        targetDir: opts.target,
      });
      emitResult(
        res,
        (r) => `Installed Codex skill (${r.scope}) to ${r.destination}`,
        g.json,
      );
    });

  // --- config ---
  const configCmd = program
    .command("config")
    .description("Safe helpers to update selftest/config.yaml while preserving comments");
  configCmd
    .command("set-ego-profile")
    .description("Set browser.ego.profile_id (or role ego_profile_id) in selftest/config.yaml")
    .requiredOption("--profile <profileId>", "Ego Lite profile ID to use")
    .option("--role <roleName>", "Optional role name under browser.roles")
    .option("--set-driver", "Also set browser.enabled=true and browser.driver=ego-browser")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = setEgoProfileCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        profileId: opts.profile,
        role: opts.role,
        setDriver: Boolean(opts.setDriver),
      });
      emitResult(
        res,
        (r) =>
          `Updated ${
            r.role
              ? `browser.roles.${r.role}.ego_profile_id`
              : "browser.ego.profile_id"
          } = "${r.profileId}" in ${r.configPath}${
            r.driverUpdated ? " (browser.driver set to ego-browser)" : ""
          }`,
        g.json,
      );
    });

  // --- mcp render ---
  const mcpCmd = program.command("mcp").description("Codex MCP configuration helpers");
  mcpCmd
    .command("render")
    .description("Render Codex .codex/config.toml MCP blocks (DBHub / Playwright)")
    .option("--db", "Include DBHub stdio readonly MCP server")
    .option("--playwright", "Include Playwright MCP server (defaults to --headless --isolated)")
    .option("--headless", "Force headless mode for Playwright MCP (no window popup)")
    .option("--headed", "Force headed mode for Playwright MCP (interactive debugging)")
    .option("--no-isolated", "Disable --isolated flag for Playwright MCP")
    .option("--browser <engine>", "Playwright browser engine (chromium | chrome | msedge | firefox | webkit)")
    .option("--viewport <WxH>", "Playwright viewport size (e.g. 1280x800)")
    .option("--storage-state <path>", "Playwright --storage-state JSON path (resolved to absolute path)")
    .option("--output-dir <path>", "Playwright --output-dir path (resolved to absolute path)")
    .option("--write <path>", "Append rendered blocks into target TOML file")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      if (opts.headless && opts.headed) {
        throw new CliError("Cannot pass both --headless and --headed.", 2);
      }
      const headlessOverride = opts.headed
        ? false
        : opts.headless
          ? true
          : undefined;
      const isolatedOverride = opts.isolated === false ? false : undefined;

      const res = renderCodexMcpConfig({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        includeDb: opts.db,
        includePlaywright: opts.playwright,
        headless: headlessOverride,
        isolated: isolatedOverride,
        browserEngine: opts.browser,
        viewportSize: opts.viewport,
        storageState: opts.storageState,
        outputDir: opts.outputDir,
        writeTarget: opts.write,
      });
      emitResult(
        res,
        (r) =>
          r.writtenTo
            ? `Appended MCP servers [${r.includedServers.join(", ")}] to ${r.writtenTo}\n\n${r.toml}`
            : r.toml,
        g.json,
      );
    });

  // --- preflight ---
  program
    .command("preflight")
    .description("Stage 0 capability preflight (only checks requested capabilities)")
    .option(
      "--capabilities <list>",
      "Comma-separated capabilities: api,db,ui",
      "api",
    )
    .option("--roles <list>", "Comma-separated browser role names to validate")
    .option("--run <runId>", "Exclude the current run when checking for shared resources")
    .option("--driver <driver>", "Override browser driver (agent-browser | playwright-mcp | ego-browser)")
    .option("--ego-profile <profileId>", "Override ego-browser profile ID for this check")
    .option("--allow-headed-mismatch", "Explicitly allow Playwright MCP headless/headed mismatch (only for approved CAPTCHA/debugging)")
    .option("--prd-url <url>", "Optional PRD URL(s) (e.g. Feishu/Lark doc link) to check access before Stage 1", collectOption, [])
    .option("--skip-http", "Skip live HTTP health check probe")
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const capabilities = String(opts.capabilities || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await runPreflight({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        capabilities,
        roles: csv(opts.roles),
        runId: opts.run,
        driverOverride: opts.driver,
        egoProfileOverride: opts.egoProfile,
        allowHeadedMismatch: Boolean(opts.allowHeadedMismatch),
        prdUrls: opts.prdUrl,
        skipHttp: Boolean(opts.skipHttp),
      });

      emitResult(
        res,
        (r) =>
          [
            `Preflight: ${r.ok ? "PASS" : "FAIL"} (capabilities: ${r.capabilities.join(", ")})`,
            ...r.checks.map(
              (c) =>
                `  [${!c.ok ? "FAIL" : c.warning ? "WARN" : "OK"}] ${c.name}: ${c.detail}`,
            ),
          ].join("\n"),
        g.json,
      );

      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  // --- dispatch analyze ---
  const dispatchCmd = program
    .command("dispatch")
    .description("Stage 1 diff analysis and conservative escalation helper");
  dispatchCmd
    .command("analyze")
    .description("Analyze git diff and recommend test dispatch & escalation")
    .option("--base <ref>", "Git base ref to diff against (default from config.yaml)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runDispatchAnalyze({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        baseRef: opts.base,
      });
      emitResult(
        res,
        (r) =>
          [
            `Branch: ${r.branch} (${r.commit}) vs ${r.baseRef}`,
            ...(r.repos.length > 1
              ? r.repos.map(
                  (repo) =>
                    `  - [${repo.role}] ${repo.path} (${repo.branch}@${repo.commit}, ${repo.changedCount} changed)`,
                )
              : []),
            `Change Type: ${r.analysis.changeType}`,
            `Conservative Escalation: ${r.analysis.conservativeEscalation ? "YES" : "NO"}`,
            ...(r.analysis.escalationMatchedFiles.length > 0
              ? [
                  `Escalation Matched Files: ${r.analysis.escalationMatchedFiles.join(", ")}`,
                ]
              : []),
            `Default Entry: ${r.analysis.defaultEntry}`,
            `Recommended Capabilities: api=${r.analysis.recommendedCapabilities.api}, db=${r.analysis.recommendedCapabilities.db}, ui=${r.analysis.recommendedCapabilities.ui}`,
            `Changed Files (${r.analysis.summary.totalFiles}): backend=${r.analysis.summary.backendFiles.length}, frontend=${r.analysis.summary.frontendFiles.length}, test=${r.analysis.summary.testFiles.length}, other=${r.analysis.summary.otherFiles.length}`,
          ].join("\n"),
        g.json,
      );
    });

  // --- run ---
  const runCmd = program
    .command("run")
    .description("Manage requirement run directories, rounds, metrics, and A/B comparisons");

  runCmd
    .command("start")
    .description("Create a new requirement run directory (<runId>-<slug>) with R1")
    .requiredOption("--slug <slug>", "Short English feature slug (e.g. order-submit)")
    .option("--title <title>", "Human-readable requirement title for charter.md")
    .option("--branch <branch>", "Override detected git branch")
    .option("--target-ref <ref>", "User-specified target branch/commit under test (kept separate from local workspace branch)")
    .option("--deployed-version <ver>", "Verified test-server deployed version/commit (or '未知')")
    .option("--driver <driver>", "Browser driver for R1 (agent-browser | playwright-mcp | ego-browser)")
    .option("--prd <path>", "Local PRD file/directory path(s) to fingerprint in run.json", collectOption, [])
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runStartCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        slug: opts.slug,
        title: opts.title,
        branch: opts.branch,
        targetRef: opts.targetRef,
        deployedVersion: opts.deployedVersion,
        driver: opts.driver,
        prdPaths: opts.prd,
      });
      emitResult(
        res,
        (r) =>
          `Started run ${r.runId}\nDirectory: ${r.runDir}\nCharter: ${r.runDir}/charter.md`,
        g.json,
      );
    });

  runCmd
    .command("next-round")
    .description("Open next round (R2, R3...) under an existing runId")
    .requiredOption("--run <runId>", "Existing runId")
    .option("--driver <driver>", "Browser driver for this round (useful for A/B bake-off)")
    .option("--target-ref <ref>", "User-specified target branch/commit under test")
    .option("--deployed-version <ver>", "Verified test-server deployed version/commit (or '未知')")
    .option("--prd <path>", "Local PRD file/directory path(s) to fingerprint for this round", collectOption, [])
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runNextRoundCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        targetRef: opts.targetRef,
        deployedVersion: opts.deployedVersion,
        driver: opts.driver,
        prdPaths: opts.prd,
      });
      emitResult(
        res,
        (r) => `Opened ${r.round} in ${r.runDir}`,
        g.json,
      );
    });

  runCmd
    .command("status")
    .description("Show run.json status summary for a runId")
    .requiredOption("--run <runId>", "Target runId")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runStatusCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
      });
      emitResult(
        res,
        (r) =>
          [
            `runId: ${r.runFile.runId} | branch: ${r.runFile.branch} | env: ${r.runFile.env}`,
            `Rounds: ${r.runFile.rounds
              .map((rd) => `${rd.round}(${rd.status}${rd.browserDriver ? `, ${rd.browserDriver}` : ""})`)
              .join(", ")}`,
            `Registered records: ${r.runFile.records.length} | Unregistered: ${r.runFile.unregistered.filter(u => !u.resolution).length}`,
          ].join("\n"),
        g.json,
      );
    });

  runCmd
    .command("review")
    .description("查看核证与审核版本，或记录用户对指定版本的明确确认")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round")
    .option("--gate <gate>", "charter 确认执行清单 | report 审阅报告")
    .option("--revision <revision>", "本次预览显示的完整清单或报告版本")
    .option("--by <name>", "实际审核人")
    .option("--note <text>", "用户确认的范围或审阅意见")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = reviewRoundCommand({
        cwd: g.cwd, configPath: g.configPath, workspaceRoot: g.workspaceRoot,
        runId: opts.run, round: opts.round, gate: opts.gate, revision: opts.revision,
        by: opts.by, note: opts.note,
      });
      const labels = { current: "已确认", stale: "需重新确认", unreviewed: "未确认" };
      emitResult(res, r => [
        `清单 ${labels[r.charter.status]}  ${r.charter.revision}`,
        ...(r.charter.changes.length ? ["变更项 " + r.charter.changes.join("、")] : []),
        `报告 ${r.label} · 人工审阅${labels[r.reportReview]}  ${r.revision}`,
        r.reason,
      ].join("\n"), g.json);
    });

  runCmd
    .command("pace")
    .description("Read execution budget and step-log timeline without updating the run")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round")
    .option("--target-min <n>", "Target minutes (5-120; defaults to start marker or 30)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const targetMin =
        opts.targetMin !== undefined
          ? parseIntOpt(opts.targetMin, "--target-min")
          : undefined;
      const res = runPaceCommand({ ...g, runId: opts.run, round: opts.round, targetMin });
      emitResult(
        res,
        (r) =>
          `${r.live ? "Live" : "Logged"}${r.segments.length > 1 ? ` [seg ${r.segmentIndex}/${r.segments.length}]` : ""}: ${r.elapsedSec.toFixed(1)}s / ${r.targetSec}s · wall ${r.rawElapsedSec.toFixed(1)}s · ${r.action}${
            r.externalWaitSec > 0 ? ` (excluded external wait: ${r.externalWaitSec.toFixed(1)}s)` : ""
          }${
            r.segments.length > 1 ? ` · total active: ${r.totalActiveSec.toFixed(1)}s (inter-segment wait: ${r.interSegmentWaitSec.toFixed(1)}s)` : ""
          } · unaccounted in log: ${r.timeline.unaccountedSec.toFixed(1)}s` +
          (r.dbRecovery ? `\n  [DB] ${r.dbRecovery.message}` : "") +
          (r.diagnostics.postVerifyWallSec !== undefined ? "\n  Verify to seal (wall only): " + r.diagnostics.postVerifyWallSec + "s" : "") +
          (r.reqCoverage ? `\n  ${coverageText(r.reqCoverage)}` : "") +
          (r.coreCoverage?.warning ? `\n  [WARN] ${r.coreCoverage.warning}` : ""),
        g.json,
      );
    });

  runCmd
    .command("resume")
    .description("Start a fresh timed follow-up segment on an existing round without contaminating pace with inter-turn idle wait")
    .option("--roles <list>", "Comma-separated configured role aliases for conflict checks")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--target-min <n>", "Target budget minutes for this follow-up segment (5-120, default: 30)", "30")
    .option("--note <text>", "Optional note describing follow-up scope")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runResumeCommand({
        ...g,
        roles: csv(opts.roles),
        runId: opts.run,
        round: opts.round,
        targetMin: parseIntOpt(opts.targetMin, "--target-min"),
        note: opts.note,
      });
      emitResult(
        res,
        (r) =>
          [
            `Resumed ${r.runId} ${r.round} (segment #${r.segmentIndex}, target ${r.targetMin}min${r.reopened ? ", reopened round" : ""})`,
            ...(r.warning ? ["  [WARN] " + r.warning] : []),
            `  Prior active: ${r.priorActiveMin}min | Inter-segment wait skipped: ${r.interSegmentWaitMin}min`,
            `  Reusable finished cases (${r.reusableCases.length}): ${r.reusableCases.map((c) => `${c.id}(${c.status})`).join(", ") || "none"}`,
            `  Remaining actionable cases (${r.remainingCases.length}):`,
            ...r.remainingCases.slice(0, 12).map(
              (c) =>
                `    - [${c.scope}/${c.group}] ${c.id} (${c.status})${
                  c.pendingAssertions && c.pendingAssertions.length > 0
                    ? ` [待补断言: ${c.pendingAssertions.join("、")}]`
                    : ""
                }${c.next ? ` -> ${c.next}` : ""}`,
            ),
            ...(r.remainingCases.length > 12 ? [`    ... (+${r.remainingCases.length - 12} more)`] : []),
            `  Deferred / pending cases (${r.deferredCases.length}): ${r.deferredCases.map((c) => c.id).join(", ") || "none"}`,
            `  Existing DB ledger: ${r.existingDbRecords.tables} table(s), ${r.existingDbRecords.totalRows} row(s)`,
            ...(r.reqCoverage ? [`  ${coverageText(r.reqCoverage)}`] : []),
          ].join("\n"),
        g.json,
      );
    });

  runCmd
    .command("metrics")
    .description("Record execution metrics for a round (supports --from-log auto aggregation)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--from-log", "Auto-aggregate duration, steps, failures, retries & phase breakdown from step-log-R<n>.jsonl")
    .option("--driver <driver>", "Browser driver used")
    .option("--duration-sec <n>", "Total execution duration in seconds")
    .option("--auth-failures <n>", "Count of login/session failures")
    .option("--steps-total <n>", "Total UI steps attempted")
    .option("--steps-failed <n>", "Failed UI steps count")
    .option("--steps-retries <n>", "Retried UI steps count")
    .option("--notes <text>", "Notes on stability or anomalies")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runMetricsCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        fromLog: Boolean(opts.fromLog),
        driver: opts.driver,
        durationSec:
          opts.durationSec !== undefined
            ? parseIntOpt(opts.durationSec, "--duration-sec")
            : undefined,
        authFailures:
          opts.authFailures !== undefined
            ? parseIntOpt(opts.authFailures, "--auth-failures")
            : undefined,
        uiStepsTotal:
          opts.stepsTotal !== undefined
            ? parseIntOpt(opts.stepsTotal, "--steps-total")
            : undefined,
        uiStepsFailed:
          opts.stepsFailed !== undefined
            ? parseIntOpt(opts.stepsFailed, "--steps-failed")
            : undefined,
        uiStepsRetries:
          opts.stepsRetries !== undefined
            ? parseIntOpt(opts.stepsRetries, "--steps-retries")
            : undefined,
        notes: opts.notes,
      });
      emitResult(
        res,
        (r) =>
          `Updated metrics for ${opts.run} ${r.round}${
            opts.fromLog
              ? ` (from step-log: total=${r.metrics.uiStepsTotal ?? 0}, failed=${
                  r.metrics.uiStepsFailed ?? 0
                }, retries=${r.metrics.uiStepsRetries ?? 0}, execDurationSec=${
                  r.metrics.durationSec ?? 0
                })`
              : ""
          }`,
        g.json,
      );
    });

  runCmd
    .command("log-step")
    .option("--case <id>", "Timing case ID")
    .option("--worker <id>", "Timing attribution only")
    .option("--group <id>", "Timing group")
    .option("--category <name>", "Timing category: plan|data|db|env|analysis|report")
    .description("Append a structured step entry to step-log-R<n>.jsonl (for MCP tools like playwright-mcp)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--phase <phase>", "Step phase: prep | exec | evidence | recover", "exec")
    .requiredOption("--action <summary>", "Short action summary")
    .option("--activity", "Non-UI interval: --action start|plan|data|env|db|db-down|db-probe|db-ready|fixture|recovery|external|analysis|report")
    .option("--event <event>", "Begin or end a measured activity (begin|end)")
    .option("--operation-id <id>", "Unique activity ID within this round")
    .option("--target-min <n>", "With --activity --action start: persist round target budget (5-120 min) for automatic pace hints")
    .option("--roles <list>", "With --activity --action start: configured role aliases for conflict checks")
    .option("--ok <bool>", "Whether the step succeeded (true|false; required for db-probe)")
    .option("--duration-ms <n>", "Duration in milliseconds", "0")
    .option("--driver <driver>", "Browser driver (agent-browser | playwright-mcp | ego-browser)")
    .option("--retry", "Mark step as a retry")
    .option("--note <text>", "Optional note")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      if ((opts.activity && opts.action === "db-probe" || opts.ok !== undefined) && !/^(true|false)$/i.test(opts.ok)) {
        throw new CliError("Expected --ok true|false", 2);
      }
      const okBool = String(opts.ok).toLowerCase() !== "false";
      const res = runLogStepCommand({
        ...stepOptions(opts), event: opts.event, operationId: opts.operationId,
        roles: csv(opts.roles),
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        phase: opts.phase,
        action: opts.action,
        activity: Boolean(opts.activity),
        targetMin:
          opts.targetMin !== undefined
            ? parseIntOpt(opts.targetMin, "--target-min")
            : undefined,
        ok: okBool,
        durationMs: parseIntOpt(opts.durationMs, "--duration-ms"),
        driver: opts.driver,
        retry: Boolean(opts.retry),
        note: opts.note,
      });
      emitResult(
        res,
        (r) =>
          `Logged [${r.entry.phase}] ${r.entry.ok ? "OK" : "FAIL"} (${r.entry.durationMs}ms) -> ${r.filePath}` +
          (r.warning ? "\n  [WARN] " + r.warning : "") +
          (r.overlap?.commands ? `\n  [WARN] Automatic steps overlap ${r.overlap.overlapMs}ms, exclusive activity ${r.overlap.exclusiveMs}ms` : "") +
          (r.dbRecovery ? `\n  [DB] ${r.dbRecovery.message}` : ""),
        g.json,
      );
    });

  runCmd
    .command("amend")
    .description("Record a same-round addendum/correction and auto-refresh report-R<n>.md top status block")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .requiredOption("--conclusion <text>", "Updated conclusion (e.g. 可提测 | 有风险提测 | 不建议提测)")
    .requiredOption("--note <text>", "Summary of the correction or re-verification")
    .option("--resolve <ids>", "Comma-separated resolved blocker/defect IDs (e.g. ENV-01)")
    .option("--remaining-risk <list>", "Comma-separated remaining risks")
    .option("--ref <file>", "Relative link to addendum document (e.g. report-R1-unit-addendum.md)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const splitCsv = (val?: string) =>
        val
          ? String(val)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const res = runAmendCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        conclusion: opts.conclusion,
        resolvedItems: splitCsv(opts.resolve),
        remainingRisks: splitCsv(opts.remainingRisk),
        note: opts.note,
        ref: opts.ref,
      });
      emitResult(
        res,
        (r) =>
          `Recorded ${r.amendment.id} (${r.amendment.conclusion}) for ${opts.run} ${opts.round}${
            r.reportUpdated
              ? `\nAuto-refreshed status block in ${r.reportPath}`
              : `\n(report file not created yet at ${r.reportPath})`
          }`,
        g.json,
      );
    });

  runCmd
    .command("bug")
    .description("Upsert or list structured defects in defects-R<n>.json (source of truth for reports and bug handoff exports)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--list", "List defects for this round")
    .option("--file <jsonPath>", "Load full defect object from a JSON file")
    .option("--id <bugId>", "Defect ID (e.g. BUG-01)")
    .option("--title <title>", "Short defect headline")
    .option("--severity <sev>", "P0 | P1 | P2 | P3 (or 阻断/高/中/低)")
    .option("--status <status>", "open | fixed | reopened | not_retested | wontfix")
    .option("--side <side>", "frontend | backend | fullstack | unknown")
    .option("--cases <list>", "Related scenario IDs (e.g. SC-06,SC-19)")
    .option("--reqs <list>", "Related REQ IDs (e.g. REQ-07,REQ-14)")
    .option("--dimensions <list>", "Dimensions (FUNC,RULE,ERR,VIEW,CONS)")
    .option("--impact <text>", "User/business impact summary")
    .option("--prd-ref <text>", "PRD / EXP reference (e.g. PRD §1.1.3)")
    .option("--prd-excerpt <text>", "Key PRD / EXP excerpt")
    .option("--preconditions <text>", "Preconditions before reproducing")
    .option("--roles <list>", "Desensitized role aliases involved")
    .option("--route <path>", "Frontend route (repeatable)", collectOption, [])
    .option("--api <methodAndPath>", "Key API endpoint (repeatable)", collectOption, [])
    .option("--step <text>", "Minimal repro step (repeatable)", collectOption, [])
    .option("--data-note <text>", "Data setup note for retesting")
    .option("--expected <text>", "Expected behavior per PRD/EXP")
    .option("--actual <text>", "Observed actual behavior")
    .option("--acceptance <text>", "Fix acceptance check (repeatable)", collectOption, [])
    .option("--evidence <label=path>", "Evidence link (repeatable)", collectOption, [])
    .option("--code-hint <text>", "Optional read-only source inspection hint (reference only)")
    .option("--code-file <ref>", "Optional source file reference (repeatable)", collectOption, [])
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runBugCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        list: Boolean(opts.list),
        file: opts.file,
        id: opts.id,
        title: opts.title,
        severity: opts.severity,
        status: opts.status,
        side: opts.side,
        cases: opts.cases,
        reqs: opts.reqs,
        dimensions: opts.dimensions,
        impact: opts.impact,
        prdRef: opts.prdRef,
        prdExcerpt: opts.prdExcerpt,
        preconditions: opts.preconditions,
        roles: opts.roles,
        routes: opts.route,
        apis: opts.api,
        steps: opts.step,
        dataNote: opts.dataNote,
        expected: opts.expected,
        actual: opts.actual,
        acceptance: opts.acceptance,
        evidence: opts.evidence,
        codeHint: opts.codeHint,
        codeFiles: opts.codeFile,
      });
      emitResult(
        res,
        (r) =>
          r.mode === "list"
            ? r.count === 0
              ? `No defects recorded for ${r.runId} ${r.round}.`
              : [
                  `Defects for ${r.runId} ${r.round} (${r.count}, source=${r.source}):`,
                  ...r.defects.map(
                    (d) => `  [${d.severity}] ${d.id} (${d.status}/${d.side}) ${d.title}`,
                  ),
                ].join("\n")
            : `${r.created ? "Added" : "Updated"} ${r.defect.id} (${r.defect.severity}) in ${r.filePath} (total: ${r.totalDefects})`,
        g.json,
      );
    });

  runCmd
    .command("verdict")
    .description("Record structured round release verdict (separated from internal tool notes)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .requiredOption("--recommendation <rec>", "pass | conditional | block")
    .requiredOption("--headline <text>", "Concise product release conclusion")
    .option("--reason <text>", "Supporting reason (repeatable)", collectOption, [])
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runVerdictCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        recommendation: opts.recommendation,
        headline: opts.headline,
        reasons: opts.reason,
      });
      emitResult(
        res,
        (r) => `Saved verdict (${r.verdict.recommendation}) for ${r.runId} ${r.round}: ${r.verdict.headline}`,
        g.json,
      );
    });

  runCmd
    .command("case")
    .description("Incrementally upsert a scenario result or assertion checklist into case-results-R<n>.json and auto-derive status/REQ coverage")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .requiredOption("--id <caseId>", "Scenario / case ID (e.g. SC-01)")
    .option("--status <status>", "Canonical 6-state status (optional when --plan or --check is provided; auto-derived from assertions)")
    .option("--title <title>", "Optional short scenario title")
    .option("--layer <layer>", "Optional layer (ui | api | db | other)")
    .option("--dimensions <list>", "Optional comma-separated product dimensions (FUNC,RULE,ERR,VIEW,CONS)")
    .option("--source <source>", "Independent expectation source (e.g. PRD §2.1 | EXP-xxx | 待确认)")
    .option("--plan <assertions>", "Semicolon-separated assertion checklist to initialize/append as pending (e.g. '来源范围;去重;再次发布')")
    .option("--check <expr>", "Update/add an assertion result ('断言=pass|fail|pending|blocked' or 'pass:断言'; repeatable)", collectOption, [])
    .option("--for-check <@id>", "Target one existing assertion (e.g. @A02). With --check use only one matching result", collectOption, [])
    .option("--blocked-by <id>", "Link a blocked --for-check target to an active defect in this round instead of --reason and --next", collectOption, [])
    .option("--require-evidence <selector=list>", "Set all rules for one assertion, e.g. '@A01=array:data.list,role:student,page:after@student'. Rules: http, json:path, array:path, page[:label[@role]], db:label. Response constraints: role:name, path:/tasks/42, request:id, action:id. Omit to keep existing rules", collectOption, [])
    .option("--rename-check <@id=text>", "Reword an assertion without changing its ID, requirements or bindings")
    .option("--bind <text=REQs>", "Bind exact assertions (repeatable). Preview with --dry-run, save, then run --check separately", collectOption, [])
    .option("--dry-run", "Preview case changes without saving. Aggregate coverage remains current.")
    .option("--rebind <text>", "Replace one existing assertion’s REQs using --req (use - to clear)")
    .option("--binding-reason <reason>", "Required for REQ corrections or replacing/removing evidence rules after any pass/fail, including the implicit file rule. Submit these corrections separately. Reordering and adding to explicit rules are exempt")
    .option("--req <list>", "REQ ID(s) bound to the assertions declared/updated by --plan or --check (e.g. REQ-28,REQ-29)")
    .option("--verified-reqs <list>", "Comma/ideographic-comma separated fully evidenced passed REQ IDs")
    .option("--passed-reqs <list>", "Alias of --verified-reqs (fully evidenced passed REQ IDs)")
    .option("--failed-reqs <list>", "Comma/ideographic-comma separated fully evidenced failed REQ IDs")
    .option("--partial-reqs <list>", "Comma/ideographic-comma separated partially evidenced REQ IDs")
    .option("--summary <text>", "Verified assertions and remaining gaps summary")
    .option("--evidence <label=path>", "Semantic evidence link (repeatable; e.g. '上传截图=evidence/R1/SC-01.png')", collectOption, [])
    .option("--reason <text>", "Follow-up gap reason. Supply --reason and --next together")
    .option("--owner <text>", "Optional follow-up owner")
    .option("--next <text>", "Follow-up next action. Requires --reason")
    .option("--done <text>", "Optional follow-up acceptance criteria")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      if (opts.forCheck.length > 1 || opts.blockedBy.length > 1) {
        throw new CliError("Use --for-check and --blocked-by at most once each.", 2);
      }
      const res = runRecordCaseCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        id: opts.id,
        title: opts.title,
        layer: opts.layer,
        dimensions: opts.dimensions,
        status: opts.status,
        source: opts.source,
        plan: opts.plan,
        checks: opts.check,
        forCheck: opts.forCheck[0],
        blockedBy: opts.blockedBy[0],
        requirements: opts.requireEvidence,
        renameCheck: opts.renameCheck,
        reqs: opts.req,
        bindings: opts.bind, dryRun: opts.dryRun,
        rebind: opts.rebind,
        bindingReason: opts.bindingReason,
        verifiedReqs: opts.verifiedReqs,
        passedReqs: opts.passedReqs,
        failedReqs: opts.failedReqs,
        partialReqs: opts.partialReqs,
        summary: opts.summary,
        evidence: opts.evidence,
        reason: opts.reason,
        owner: opts.owner,
        next: opts.next,
        done: opts.done,
      });
      emitResult(
        res,
        (r) =>
          [
            `${r.dryRun ? "Preview (not saved)" : r.replaced ? "Updated" : "Recorded"} ${r.item.id} (${r.item.status}) -> ${r.filePath} (${r.totalRecordedCases} case(s) total)`,
            ...(r.effectiveStatus && r.effectiveStatus !== r.item.status ? ["  核查后场景结果 " + r.effectiveStatus] : []),
            ...(r.assertionCoverage?.supplements.filter(a => a.caseId === r.item.id && (a.recordedStatus === "pass" || a.recordedStatus === "fail")).map(a => "  [证据缺失] " + describeEvidenceAction(a)) ?? []),
            ...(r.assertionCoverage?.reviews.filter(a => a.caseId === r.item.id && (a.recordedStatus === "pass" || a.recordedStatus === "fail")).map(a => "  [证据不符] " + describeEvidenceAction(a)) ?? []),
            ...r.changes.map(c=>"  "+(c.id ? "@"+c.id+" " : "")+c.text+": "+c.before.join(",")+" -> "+c.after.join(",")+" ("+c.to+")"+
              (c.requirementCorrection
                ? " [" + c.requirementCorrection.before.join(", ") + " → " + c.requirementCorrection.after.join(", ") + "] " + c.requirementCorrection.reason
                : c.requirements ? " ["+c.requirements.join(", ")+"]" : "") +
              (c.blockedBy ? " 受阻于 " + c.blockedBy : c.followUp ? " " + c.followUp.reason + " → " + c.followUp.next : "")),
            ...(r.rederivedReqs.length ? ["  Recalculated: " + r.rederivedReqs.join(", ")] : []),
            ...(r.assertionCoverage
              ? [
                  `  Assertions: ${r.assertionCoverage.completed}/${r.assertionCoverage.total} (${r.assertionCoverage.percent}%) — pass ${r.assertionCoverage.passed} / fail ${r.assertionCoverage.failed} / blocked ${r.assertionCoverage.blocked} / pending ${r.assertionCoverage.pending}`,
                ]
              : []),
            ...(r.coreCoverage
              ? [
                  `  Core closure: ${r.coreCoverage.passed} pass / ${r.coreCoverage.failed} fail / ${r.coreCoverage.partial} partial / ${r.coreCoverage.unfinished.length} unfinished${
                    r.coreCoverage.unfinished.length > 0
                      ? ` (remaining: ${r.coreCoverage.unfinished.join(", ")})`
                      : ""
                  }`,
                ]
              : []),
            ...(r.reqCoverage ? [`  ${coverageText(r.reqCoverage)}`] : []),
            ...(r.reqCoverage?.warnings ?? []).map(w => "  [WARN] " + w),
          ].join("\n"),
        g.json,
      );
    });

  // --- report ---
  const reportCmd = program
    .command("report")
    .description("Deterministically render report-R<n>.md and details-R<n>.md data sections from structured run artifacts");

  reportCmd
    .command("render")
    .description("Render deterministic coverage matrix, REQ stats, grouped pending actions, DB ledger, and timing sections")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--write", "Write generated report-R<n>.md and details-R<n>.md (skips existing files unless --force)")
    .option("--timing-only", "Refresh only the generated timing block, preserving manual edits")
    .option("--force", "Overwrite existing report/details files when used with --write")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = reportRenderCommand({
        timingOnly: Boolean(opts.timingOnly),
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        write: Boolean(opts.write),
        force: Boolean(opts.force),
      });
      emitResult(
        res,
        (r) =>
          [
            `Report Render (${r.runId} ${r.round}): ${r.stats.totalCases} cases | DB ${r.stats.dbTables} tables / ${r.stats.dbRows} rows (unregistered: ${r.stats.unregisteredRows})`,
            ...(r.stats.reqCoverageText ? [`  ${r.stats.reqCoverageText}`] : []),
            ...(r.written.length > 0 ? [`  Written: ${r.written.join(", ")}`] : []),
            ...(r.skipped.length > 0
              ? [`  Skipped existing (use --force to overwrite): ${r.skipped.join(", ")}`]
              : []),
            ...(r.written.length === 0 && r.skipped.length === 0
              ? ["", "--- report ---", r.reportMarkdown]
              : []),
          ].join("\n"),
        g.json,
      );
    });

  // --- exec ---
  program
    .command("exec")
    .option("--save-network", "Archive matched --wait-api JSON before navigation (act, wait-ready, act-seq)")
    .option("--asset <id>", "Run a project flow with act-seq")
    .option("--file <file>", "act-seq JSON array. click/fill/select require one visible CSS match. Use standalone act for @ref.")
    .option("--params <name=value>", "act-seq parameter (repeatable)", collectOption, [])
    .option("--screenshot-dir <name>", "New act-seq evidence folder name")
    .option("--request-pick <keys>", "JSON request body fields to show with --brief")
    .option("--brief", "Save redacted network evidence or errors/console counts and return a summary")
    .option("--label <label>", "Browser evidence name")
    .option("--rows <path>", "Network response array")
    .option("--fields <keys>", "Row fields, comma separated")
    .option("--pick <keys>", "Network response properties")
    .option("--max-items <n>", "Rows or requests to return")
    .option("--write-table <table>", "Track a role act write before dispatch; requires --case and --wait-api")
    .option("--case <id>", "Timing case ID")
    .option("--worker <id>", "Timing attribution only")
    .option("--group <id>", "Timing group")
    .option("--category <name>", "Timing category: plan|data|db|env|analysis|report")
    .description("Run a CLI command (e.g. agent-browser) transparently while auto-logging step metrics")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--phase <phase>", "Step phase: prep | exec | evidence | recover", "exec")
    .option("--driver <driver>", "Browser driver (agent-browser | playwright-mcp | ego-browser)")
    .option("--retry", "Mark this command as a retry")
    .option("--role <role>", "Bind agent-browser to the round's role session and state. Supports verify <text>, wait-ready, batch, and discover")
    .option("--note <text>", "Optional note for step-log")
    .argument("<cmd...>", "Command and arguments to execute (place after --)")
    .action(async (cmdArgs: string[], opts, cmd) => {
      const g = getGlobalOpts(cmd);
      if (cmdArgs[0] === "act-seq") {
        if (cmdArgs.length !== 1 || (!opts.file && !opts.asset) || !opts.role || opts.writeTable || opts.brief) {
          throw new CliError("exec act-seq requires --role and --file or --asset; declare writes in the file.", 2);
        }
        const result = await actSequence({ ...g, ...stepOptions(opts), runId: opts.run, round: opts.round,
          role: opts.role, saveNetwork: opts.saveNetwork, file: opts.file, asset: opts.asset, params: opts.params, screenshotDir: opts.screenshotDir });
        emitResult(result, v => JSON.stringify(v), g.json);
        if (!result.ok) process.exitCode = 1;
        return;
      }
      if (opts.asset) throw new CliError("--asset requires act-seq",2);
      const res = await runExecCommand({
        ...stepOptions(opts), json: g.json,
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        phase: opts.phase,
        driver: opts.driver,
        retry: Boolean(opts.retry),
        note: opts.note,
        ...briefOptions(opts), label: opts.label,
        maxItems: opts.maxItems === undefined ? undefined : parseIntOpt(opts.maxItems, "--max-items"),
        commandArgs: cmdArgs,
        saveNetwork: opts.saveNetwork, writeTable: opts.writeTable,
        role: opts.role,
      });
      const receipt = execReceipt(res, g.json, opts.role);
      if (receipt.stdout) process.stdout.write(receipt.stdout);
      if (receipt.stderr) process.stderr.write(receipt.stderr);
      if (res.exitCode !== 0) {
        process.exitCode = res.exitCode;
      }
    });

  runCmd
    .command("compare")
    .description("Compare rounds (e.g. Week 1 agent-browser vs playwright-mcp vs ego-browser bake-off)")
    .requiredOption("--run <runId>", "Target runId")
    .option("--rounds <list>", "Comma-separated rounds (default: all rounds)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const rounds = opts.rounds
        ? String(opts.rounds)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = runCompareCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        rounds,
      });
      emitResult(res, (r) => r.markdown, g.json);
    });

  // --- record ---
  const recordCmd = program
    .command("record")
    .description("Atomically register write-operation record IDs in run.json");

  recordCmd
    .command("add")
    .description("Register an actual created record ID (including child/cascade records)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .requiredOption("--table <table>", "Database table name")
    .option("--resolve-entry <number>", "Register a tracked write in the same case. For an existing ID updated across cases, review record correct --resolve-entry --reason")
    .requiredOption("--record-id <id>", "Actual primary key value")
    .requiredOption("--case <caseId>", "Test case ID (e.g. TC-01)")
    .requiredOption("--created-by <source>", "Origin (e.g. api:POST /orders or cascade)")
    .option("--parent <table:id>", "Parent record pointer (e.g. orders:10086)")
    .option("--marker <text>", "Marker note (e.g. 'name contains runId')")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = recordAddCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        table: opts.table,
        recordId: opts.recordId,
        resolveEntry: opts.resolveEntry === undefined ? undefined : Number(opts.resolveEntry),
        testCase: opts.case,
        createdBy: opts.createdBy,
        parent: opts.parent,
        marker: opts.marker,
      });
      emitResult(
        res,
        (r) =>
          `Registered ${r.record.table}:${r.record.id} (${r.record.round}, total in round: ${r.totalRoundRecords})`,
        g.json,
      );
    });

  recordCmd
    .command("add-batch")
    .description("Atomically register multiple created record IDs in one write (via --table/--ids shortcut or --file/--stdin JSON)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--file <jsonPath>", "JSON file containing an array of records or { records: [...] }")
    .option("--stdin", "Read batch JSON from stdin")
    .option("--table <table>", "Table name (required for --ids shortcut, or default for JSON items)")
    .option("--ids <csv>", "Comma-separated record IDs for single-table shortcut registration")
    .option("--case <caseId>", "Test case ID (required for --ids shortcut, or default for JSON items)")
    .option("--created-by <source>", "Origin (required for --ids shortcut, or default for JSON items)")
    .option("--parent <table:id>", "Optional default parent pointer")
    .option("--marker <text>", "Optional default marker note")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const ids = opts.ids
        ? String(opts.ids)
            .split(/[,\s]+/)
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const rawJson = opts.stdin ? readFileSync(0, "utf8") : undefined;
      const res = recordAddBatchCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        filePath: opts.file,
        rawJson,
        table: opts.table,
        ids,
        testCase: opts.case,
        createdBy: opts.createdBy,
        parent: opts.parent,
        marker: opts.marker,
      });
      const tableSummary = Object.entries(res.byTable)
        .map(([t, n]) => `${t}:${n}`)
        .join(", ");
      emitResult(
        res,
        (r) =>
          `Batch registered ${r.added} record(s) (skipped ${r.skippedDuplicates} duplicate(s), round total: ${r.totalRoundRecords})${
            tableSummary ? ` [${tableSummary}]` : ""
          }`,
        g.json,
      );
    });

  recordCmd
    .command("correct")
    .description("Audit a ledger correction or resolve one manually reviewed exception")
    .requiredOption("--run <runId>")
    .requiredOption("--round <round>")
    .requiredOption("--table <table>")
    .requiredOption("--reason <reason>", "Review outcome and supporting evidence")
    .option("--record-id <id>", "Current registered primary key")
    .option("--exclude", "Remove wrong or consumed row from cleanup scope")
    .option("--new-id <id>", "Correct primary key")
    .option("--new-case <case>", "Correct case attribution")
    .option("--resolve-entry <number>", "Reviewed exception number in record list --round (1-based)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const result = recordCorrectCommand({ ...g, ...opts, runId: opts.run });
      emitResult(result, () => "Ledger updated. Regenerate cleanup SQL before manual review.", g.json);
    });

  recordCmd
    .command("unregistered")
    .description("Record a write operation whose ID could not be retrieved")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round")
    .requiredOption("--table <table>", "Database table name")
    .requiredOption("--case <caseId>", "Test case ID")
    .requiredOption("--created-by <source>", "Origin API or action")
    .requiredOption("--reason <reason>", "Why the ID could not be retrieved")
    .option("--hint <hint>", "Optional lookup hint (business key / runId marker)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = recordUnregisteredCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        table: opts.table,
        testCase: opts.case,
        createdBy: opts.createdBy,
        reason: opts.reason,
        hint: opts.hint,
      });
      emitResult(
        res,
        (r) =>
          `Logged unregistered write for ${r.entry.table} (total unregistered: ${r.totalUnregistered})`,
        g.json,
      );
    });

  recordCmd
    .command("list")
    .description("List registered and unregistered write records")
    .requiredOption("--run <runId>", "Target runId")
    .option("--round <round>", "Filter by round")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = recordListCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
      });
      emitResult(
        res,
        (r) =>
          [
            `runId=${r.runId} round=${r.round}: ${r.records.length} registered, ${r.unregistered.filter(u => !u.resolution).length} unresolved`,
            ...r.records.map(
              (rec) =>
                `  [${rec.round}] ${rec.table}:${rec.id} (${rec.case}, ${rec.createdBy}${
                  rec.parent ? `, parent=${rec.parent}` : ""
                })`,
            ),
          ].join("\n"),
        g.json,
      );
    });

  // --- charter ---
  const charterCmd = program
    .command("charter")
    .description("Validate PRD-driven charter.md traceability and expectation sources");

  charterCmd
    .command("lint")
    .description("Mechanically lint charter.md before Human Gate 1 (checks REQ coverage, forbids empty/source-code expectations)")
    .requiredOption("--run <runId>", "Target runId")
    .option("--target-min <n>", "Target budget minutes (5-120) for core-scope budget check")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = charterLintCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        targetMin:
          opts.targetMin !== undefined
            ? parseIntOpt(opts.targetMin, "--target-min")
            : undefined,
      });
      emitResult(
        res,
        (r) =>
          [
            `Charter Lint: ${r.ok ? "PASS" : "FAIL"} (${r.charterPath})`,
            ...(r.reqCoverage ? [coverageText(r.reqCoverage)] : []),
            `  PRD Requirements: ${r.coveredReqs.length}/${r.totalReqs} mapped${
              r.uncoveredReqs.length > 0
                ? ` (uncovered: ${r.uncoveredReqs.join(", ")})`
                : ""
            }`,
            `  Cases: ${r.totalCases} | Pending Confirm (待确认): ${r.pendingConfirmCases.length}`,
            ...(r.plan
              ? [
                  `  Core (target ${r.plan.targetMin}m, exec window ${r.plan.execWindowMin}m${
                    r.plan.estimatedCoreMin !== undefined
                      ? `, declared core sum ${r.plan.estimatedCoreMin}m`
                      : ""
                  }): ${r.plan.coreGroups.length} groups, ${r.plan.coreCasesCount} cases, ${r.plan.coreReqs.length}/${r.totalReqs} REQs in core budget`,
                  ...r.plan.groupEstimates.map(e => "    " + e.group + " " + e.minutes + "m (" + e.source + " L" + e.line + ")"),
                  `  Outside Core (${r.plan.outsideCoreReqs.length} REQs): conditional-only=${r.plan.conditionalOnlyReqs.length} (${r.plan.conditionalCasesCount} cases, requires remaining budget/resume), deferred/pending=${r.plan.deferredOnlyReqs.length} (${r.plan.deferredCasesCount + r.plan.pendingCasesCount} cases)`,
                ]
              : []),
            `  Dimensions: FUNC=${r.dimensionCounts.FUNC}, RULE=${r.dimensionCounts.RULE}, ERR=${r.dimensionCounts.ERR}, VIEW=${r.dimensionCounts.VIEW}, CONS=${r.dimensionCounts.CONS}`,
            ...r.errors.map((e) => `  [ERROR:${e.code}] ${e.message}`),
            ...r.warnings.map((w) => `  [WARN:${w.code}] ${w.message}`),
          ].join("\n"),
        g.json,
      );
      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  // --- expect ---
  const expectCmd = program
    .command("expect")
    .description("Manage local confirmed expectations library (expectations/*.yaml)");

  expectCmd
    .command("check")
    .description("Check confirmed expectations against git diff, requirement version, and PRD fingerprints")
    .option("--base <ref>", "Git base ref (default from config.yaml)")
    .option("--req-version <ver>", "Current requirement version to compare against")
    .option("--prd <path>", "Local PRD file/directory path(s) to check fingerprint invalidation", collectOption, [])
    .option("--dry-run", "Do not persist needs_review transitions")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = expectCheckCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        baseRef: opts.base,
        requirementVersion: opts.reqVersion,
        prdPaths: opts.prd,
        dryRun: Boolean(opts.dryRun),
      });
      emitResult(
        res,
        (r) =>
          [
            `Expectations scanned: ${r.total}`,
            `  Reusable confirmed: ${r.reusableConfirmed.length}`,
            `  Newly invalidated (-> needs_review): ${r.newlyInvalidated.length}`,
            ...r.newlyInvalidated.map(
              (i) => `    - ${i.id} (${i.title}): ${i.reasons.join("; ")}`,
            ),
            `  Already needs_review: ${r.alreadyNeedsReview.length}`,
            `  Pending proposed: ${r.proposedPending.length}`,
          ].join("\n"),
        g.json,
      );
    });

  expectCmd
    .command("propose")
    .description("Add Agent-proposed expectations (forcibly saved as status=proposed)")
    .requiredOption("--feature <feature>", "Feature file name (writes expectations/<feature>.yaml)")
    .requiredOption("--file <yamlPath>", "YAML file containing proposed expectation(s)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = expectProposeCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        feature: opts.feature,
        filePath: opts.file,
      });
      emitResult(
        res,
        (r) =>
          `Saved proposed expectations to ${r.filePath} (added: ${r.addedIds.length}, updated: ${r.updatedIds.length})`,
        g.json,
      );
    });

  expectCmd
    .command("confirm")
    .description("[HUMAN ONLY] Confirm a proposed or needs_review expectation")
    .requiredOption("--id <expId>", "Expectation ID (e.g. EXP-order-submit-001)")
    .requiredOption("--by <reviewer>", "Human reviewer name")
    .option("--source <source>", "Requirement or confirmation source")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = expectConfirmCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        id: opts.id,
        confirmedBy: opts.by,
        source: opts.source,
      });
      emitResult(
        res,
        (r) =>
          `Confirmed ${r.item.id} by ${r.item.confirmed_by} on ${r.item.confirmed_at} (${r.filePath})`,
        g.json,
      );
    });

  expectCmd
    .command("retire")
    .description("[HUMAN ONLY] Retire an obsolete expectation")
    .requiredOption("--id <expId>", "Expectation ID")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = expectRetireCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        id: opts.id,
      });
      emitResult(
        res,
        (r) => `Retired ${r.item.id} (${r.filePath})`,
        g.json,
      );
    });

  expectCmd
    .command("list")
    .description("List expectations in local library")
    .option("--status <status>", "Filter by status (proposed|confirmed|needs_review|retired)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = expectListCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        status: opts.status,
      });
      emitResult(
        res,
        (rows) =>
          rows.length === 0
            ? "No expectations found."
            : rows
                .map(
                  (r) =>
                    `[${r.status}] ${r.id} (${r.feature}) - ${r.title} [layers: ${r.layers.join(",")}]`,
                )
                .join("\n"),
        g.json,
      );
    });

  // --- cleanup ---
  const cleanupCmd = program
    .command("cleanup")
    .description("Generate child-first WHERE id IN cleanup SQL and track cleanup status");

  cleanupCmd
    .command("gen")
    .description("Generate cleanup-R<n>.sql strictly from registered IDs for a round")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = cleanupGenCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
      });
      emitResult(
        res,
        (r) =>
          [
            `Generated ${r.sqlFilePath} (${r.plan.totalRows} total registered row(s))`,
            ...r.plan.groups.map((grp) => `  - ${grp.table}: ${grp.ids.length} row(s)`),
            ...(r.plan.unregistered.length > 0
              ? [
                  `WARNING: ${r.plan.unregistered.length} unregistered write(s) need manual verification!`,
                ]
              : []),
            r.plan.blocked ? r.plan.warnings[0] : "Review row counts carefully before executing manually against the test DB.",
          ].join("\n"),
        g.json,
      );
    });

  cleanupCmd
    .command("mark-cleaned")
    .description("Mark a round as cleaned in run.json after manual SQL execution")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = cleanupMarkCleanedCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
      });
      emitResult(
        res,
        (r) => `Marked ${r.runId} ${r.round} as cleaned at ${r.executedAt}`,
        g.json,
      );
    });

  // --- api ---
  const apiCmd = program
    .command("api")
    .description("Direct HTTP API probe (no browser required; in-memory auth, assertions, lean evidence, auto-record)");

  apiCmd
    .command("batch")
    .option("--case <id>", "Timing case ID")
    .option("--worker <id>", "Timing attribution only")
    .option("--group <id>", "Timing group")
    .option("--category <name>", "Timing category: plan|data|db|env|analysis|report")
    .description("Create fixtures sequentially with assertions and immediate registration. Stop on the first failure")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Open round")
    .option("--role <role>", "Default configured role, overridable per step")
    .option("--resume", "Skip completed writes after checking journal and ledger")
    .option("--params <name=value>", "Template parameter (repeatable)", collectOption, [])
    .option("--asset <id>", "Project fixture instead of --file. Omit --label")
    .option("--map-role <from=to>", "Explicit fixture role override, repeatable. Keep distinct roles separate", collectOption, [])
    .option("--dry-run", "Validate batch and preview effective roles, writes and readiness checks without dispatch")
    .option("--label <label>", "Prepare batch for assets capture")
    .option("--file <file>", "JSON array of creation or GET steps")
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const result = await apiBatchCommand({ ...g, ...stepOptions(opts), runId: opts.run, round: opts.round, role: opts.role, dryRun: opts.dryRun, mapRole: opts.mapRole, file: opts.file, asset: opts.asset, label: opts.label, resume: opts.resume, params: opts.params });
      emitResult(result, formatBatchResult, g.json);
      if (!result.ok) process.exitCode = 1;
    });

  apiCmd
    .command("request")
    .option("--worker <id>", "Timing attribution only")
    .option("--group <id>", "Timing group")
    .option("--category <name>", "Timing category: plan|data|db|env|analysis|report")
    .description("Send a direct HTTP API request with in-memory role auth, dual-layer assertions, lean redacted evidence, and optional auto-record")
    .requiredOption("--path <pathOrUrl>", "Relative API path (joined to env.api_base_url) or full URL")
    .option("--method <method>", "HTTP method (GET|POST|PUT|DELETE|PATCH)", "GET")
    .option("--query <query>", "Query string (e.g. page=1&size=10)")
    .option("--role <role>", "Role name to load auth state from selftest/auth/<role>.json (omit for anonymous)")
    .option("--bearer-env <envVar>", "Read Bearer token from the named environment variable")
    .option("--header <k:v>", "Additional HTTP header (repeatable)", collectOption, [])
    .option("--body <text>", "Inline JSON or text request body (supports {{var:name}})")
    .option("--body-file <file>", "Read request body from file (supports {{var:name}})")
    .option("--form", "Send body as application/x-www-form-urlencoded")
    .option("--timeout-ms <n>", "Request timeout in milliseconds", "15000")
    .option("--expect-http <code>", "Assert exact HTTP status code")
    .option("--expect-json <expr>", "Assert JSON path (path=val | != | ~ | #exists | #absent | #empty | #len>=N; repeatable)", collectOption, [])
    .option("--expect-denied", "Apply project backend.api_denied_assertions template (default: success=false + data#empty)")
    .option("--no-default-assertions", "Skip backend.api_success_assertions from config.yaml for this request")
    .option("--run <runId>", "Target runId (enables evidence saving, step-log, --capture, and --record-table)")
    .option("--round <round>", "Target round (e.g. R1)")
    .option("--phase <phase>", "Step-log phase: prep | exec | evidence | recover", "exec")
    .option("--case <caseId>", "Test case ID (e.g. API-01)")
    .option("--label <label>", "Evidence filename stem (writes evidence/<round>/<label>.json)")
    .option("--save <path>", "Explicit evidence JSON output path")
    .option("--record-table <table>", "Auto-register created record ID into run.json table")
    .option("--record-id-path <jsonPath>", "JSON dot-path to created PK (e.g. data.nodeId)")
    .option("--record-parent <table:id>", "Parent record pointer (supports {{var:name}})")
    .option("--record-marker <text>", "Marker note for registered record")
    .option("--capture <var=jsonPath>", "Capture JSON path into private round variable store (repeatable)", collectOption, [])
    .option("--request-pick <keys>", "JSON request body fields to show with --brief")
    .option("--brief", "Save complete redacted JSON and return a projection")
    .option("--rows <path>", "Response array to project")
    .option("--fields <keys>", "Row fields, comma separated")
    .option("--pick <paths>", "Comma-separated JSON paths to keep in lean evidence on success")
    .option("--filter-run-id", "Filter object arrays in evidence body to entries matching runId")
    .option("--filter-text <text>", "Filter object arrays in evidence body to entries matching text")
    .option("--where <expr>", "Filter the --pick array by field=value or field~text (repeatable, AND). Assertions still check the original response", collectOption, [])
    .option("--max-items <n>", "Max array items kept in lean evidence body on success", "20")
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd);

      const res = await apiRequestCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        phase: opts.phase,
        ...stepOptions(opts), json: g.json,
        label: opts.label,
        role: opts.role,
        bearerEnv: opts.bearerEnv,
        method: opts.method,
        pathOrUrl: opts.path,
        query: opts.query,
        headers: opts.header,
        body: opts.body,
        bodyFile: opts.bodyFile,
        form: Boolean(opts.form),
        timeoutMs: parseIntOpt(opts.timeoutMs, "--timeout-ms"),
        expectHttp:
          opts.expectHttp !== undefined
            ? parseIntOpt(opts.expectHttp, "--expect-http")
            : undefined,
        expectJson: opts.expectJson,
        expectDenied: Boolean(opts.expectDenied),
        noDefaultAssertions: opts.defaultAssertions === false,
        recordTable: opts.recordTable,
        recordIdPath: opts.recordIdPath,
        recordParent: opts.recordParent,
        recordMarker: opts.recordMarker,
        capture: opts.capture,
        ...briefOptions(opts),
        filterRunId: Boolean(opts.filterRunId),
        filterText: opts.filterText,
        where: opts.where,
        maxItems: parseIntOpt(opts.maxItems, "--max-items"),
        savePath: opts.save,
      });

      emitResult(res, formatApiResult, g.json);

      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  // --- export ---
  const exportCmd = program
    .command("export")
    .description("Export shareable single-file HTML overview or minimal Dev-Agent bug handoff .zip");

  exportCmd
    .command("overview")
    .description("Export standalone offline HTML testing overview or concise IM text summary")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--format <fmt>", "html | text", "html")
    .option("--images <mode>", "defects | none", "defects")
    .option("--revision <revision>", "仅导出预览时的完整报告版本")
    .option("--out <path>", "Output file path (defaults to <runDir>/exports/<name>.html)")
    .option("--dry-run", "Preview export stats and safety check without writing disk files")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const fmt = opts.format === "text" ? "text" : "html";
      const images = opts.images === "none" ? "none" : "defects";
      const res = exportOverviewCommand({
        expectedRevision: opts.revision,
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        format: fmt,
        images,
        out: opts.out,
        dryRun: Boolean(opts.dryRun),
      });
      emitResult(
        res,
        (r) =>
          r.format === "text"
            ? r.textSummary
            : [
                `${r.dryRun ? "[dry-run] " : ""}Exported overview HTML: ${r.outPath}`,
                deliveryStamp(r.delivery),
                `  Defects: ${r.defectCount} | Pending (collapsed): ${r.pendingCount} | Embedded images: ${r.imageCount} | Size: ${(r.estimatedBytes / 1024).toFixed(1)} KB`,
                ...(r.imageCount > 0
                  ? [`  Reminder: includes ${r.imageCount} screenshot(s); visually verify no sensitive info before sharing.`]
                  : []),
              ].join("\n"),
        g.json,
      );
    });

  exportCmd
    .command("bugs")
    .description("Export minimal Dev-Agent bug handoff .zip (bugs.md + pruned evidence/)")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--bugs <ids>", "Comma-separated bug IDs to include (default: all active defects)")
    .option("--layout <mode>", "flat | split (default: flat -> bugs.md + evidence/)", "flat")
    .option("--revision <revision>", "仅导出预览时的完整报告版本")
    .option("--out <path>", "Output .zip file path")
    .option("--dry-run", "Preview pruned evidence closure and safety check without writing .zip")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const layout = opts.layout === "split" ? "split" : "flat";
      const res = exportBugsCommand({
        expectedRevision: opts.revision,
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        bugs: opts.bugs,
        layout,
        out: opts.out,
        dryRun: Boolean(opts.dryRun),
      });
      emitResult(
        res,
        (r) =>
          [
            `${r.dryRun ? "[dry-run] " : ""}Exported bug handoff zip: ${r.outPath}`,
            deliveryStamp(r.delivery),
            `  Defects (${r.includedBugs.length}, source=${r.defectSource}): ${r.includedBugs.map((b) => `${b.id}[${b.severity}]`).join(", ")}`,
            `  Pruned evidence: ${r.evidenceFiles.length} file(s) included (${r.filteredOutCount} unrelated filtered out) | Size: ${(r.zipBytes / 1024).toFixed(1)} KB`,
            ...(r.safety.imageFiles.length > 0
              ? [`  Reminder: includes ${r.safety.imageFiles.length} image(s) (${r.safety.imageFiles.join(", ")}); visually verify before sharing.`]
              : []),
          ].join("\n"),
        g.json,
      );
    });

  // --- ui ---
  program
    .command("ui")
    .description("Launch local companion Web UI on 127.0.0.1 (Reports & Evidence + Config & Diagnostics)")
    .option("--port <n>", "Local port to listen on", "4318")
    .option("--no-open", "Do not automatically open the browser")
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd);
      await runUiCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        port: parseIntOpt(opts.port, "--port"),
        openBrowser: opts.open !== false,
      });
    });

  // --- doctor ---
  program
    .command("doctor")
    .description("Check local selftest-kit toolchain readiness (no project config.yaml required)")
    .action((_opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runDoctor();
      emitResult(
        res,
        (r) =>
          [
            `selftest-kit doctor (v${r.packageVersion}): ${r.ok ? "PASS" : "FAIL"}`,
            ...r.checks.map(
              (c) =>
                `  [${!c.ok ? "FAIL" : c.warning ? "WARN" : "OK"}] ${c.name}: ${c.detail}`,
            ),
          ].join("\n"),
        g.json,
      );
      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  // --- evidence ---
  const evidenceCmd = program
    .command("evidence")
    .description("Evidence hygiene, link verification, and secret redaction checks");

  evidenceCmd
    .command("sanitize")
    .description("Scan reports/evidence for leaked credentials, tokens, or DSN passwords")
    .requiredOption("--path <fileOrDir>", "File or directory to scan")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = evidenceSanitizeCommand({
        cwd: g.cwd,
        targetPath: opts.path,
      });
      emitResult(
        res,
        (r) =>
          r.clean
            ? `Sanitize scan (text only) PASS: ${r.scannedFiles} text file(s) scanned, 0 secret leaks detected${
                r.skippedBinaryFiles > 0
                  ? ` (${r.skippedBinaryFiles} binary/image file(s) not scanned — review screenshots manually)`
                  : ""
              }.`
            : [
                `Sanitize scan (text only) FAIL: ${r.findings.length} potential secret leak(s) in ${r.scannedFiles} text file(s)${
                  r.skippedBinaryFiles > 0
                    ? ` (${r.skippedBinaryFiles} binary/image file(s) not scanned)`
                    : ""
                }:`,
                ...r.findings.map(
                  (f) => `  - ${f.file}:${f.line} [${f.rule}] ${f.snippet}`,
                ),
              ].join("\n"),
        g.json,
      );
      if (!res.clean) {
        process.exitCode = 1;
      }
    });

  evidenceCmd
    .command("verify")
    .description("Recursively verify all local evidence links in report-R<n>.md and referenced detail .md files exist, are non-empty, stay inside runDir, and pass sanitize scan")
    .requiredOption("--run <runId>", "Target runId")
    .requiredOption("--round <round>", "Target round (e.g. R1)")
    .option("--report <file>", "Optional report filename inside runDir (default: report-<round>.md)")
    .option("--require-actions", "Check release advice, coverage matrix and actionable follow-ups for every unfinished case")
    .option("--group-actions", "Preview a compact follow-up table without modifying the report")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = evidenceVerifyCommand({
        cwd: g.cwd,
        configPath: g.configPath,
        workspaceRoot: g.workspaceRoot,
        runId: opts.run,
        round: opts.round,
        reportFile: opts.report,
        requireActions: Boolean(opts.requireActions),
        groupActions: Boolean(opts.groupActions),
      });
      emitResult(
        res,
        (r) =>
          [
            `Evidence verify: ${r.ok ? "PASS" : "FAIL"} (${r.reportPath})`,
            `  交付状态：${r.delivery.label}（${r.delivery.reason}） · 报告版本 ${r.delivery.revision}`,
            ...(r.decision ? [`  提测建议：${r.decision.headline}（${r.decision.reason}）`] : []),
            `  Gates: files=${r.gates.files.ok ? "PASS" : "FAIL"} | report=${r.gates.report.ok ? "PASS" : "FAIL"} | assertions=${r.gates.assertions.ok ? "PASS" : "FAIL"} | sanitize=${r.gates.sanitize.ok ? "PASS" : "FAIL"} | coverage=core ${r.gates.coverage.coreClosed}/${r.gates.coverage.coreTotal}`,
            ...(r.reqCoverage ? [`  ${coverageText(r.reqCoverage)}`] : []),
            ...(r.assertionCoverage
              ? [
                  `  Assertions: ${r.assertionCoverage.completed}/${r.assertionCoverage.total} (${r.assertionCoverage.percent}%) — pass ${r.assertionCoverage.passed} / fail ${r.assertionCoverage.failed} / blocked ${r.assertionCoverage.blocked} / pending ${r.assertionCoverage.pending}`,
                ]
              : []),
            ...(r.coreCoverage ? [`  Core cases: ${r.coreCoverage.total} total, ${r.coreCoverage.passed} passed, ${r.coreCoverage.failed} failed, ${r.coreCoverage.unfinished.length} unfinished`] : []),
            `  Markdown files checked: ${r.checkedMarkdownFiles.length} (${r.checkedMarkdownFiles.join(", ")})`,
            `  Local links checked: ${r.totalLocalLinks} (unique valid: ${r.validLinks.length}, missing: ${r.missingLinks.length}, empty: ${r.emptyFiles.length}, escaped: ${r.escapedPaths.length})`,
            ...r.missingLinks.map(
              (m) => `  [MISSING] ${m.sourceFile}:L${m.line} ${m.target}: ${m.reason}`,
            ),
            ...r.emptyFiles.map(
              (e) => `  [EMPTY] ${e.sourceFile}:L${e.line} ${e.target}: ${e.reason}`,
            ),
            ...r.escapedPaths.map(
              (p) => `  [ESCAPED] ${p.sourceFile}:L${p.line} ${p.target}: ${p.reason}`,
            ),
            ...r.placeholders.map(
              (p) => `  [PLACEHOLDER] ${p.sourceFile}:L${p.line} ${p.snippet}`,
            ),
            `  Sanitize (text only): ${r.sanitize.clean ? "PASS" : `FAIL (${r.sanitize.findings.length} finding(s))`} (${r.sanitize.scannedFiles} text file(s) scanned${
              r.sanitize.skippedBinaryFiles > 0
                ? `; ${r.sanitize.skippedBinaryFiles} binary/image file(s) not scanned`
                : ""
            })`,
            ...r.warnings.map((w) => `  [WARN] ${w}`),
            ...(r.groupedActions ? [r.groupedActions.markdownTable] : []),
          ].join("\n"),
        g.json,
      );
      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  return program;
}

async function main(): Promise<void> {
  const program = buildProgram();
  try {
    await program.parseAsync(process.argv);
  } catch (err) {
    const jsonMode = process.argv.includes("--json");
    process.exitCode = emitError(err, jsonMode);
  }
}

void main();
