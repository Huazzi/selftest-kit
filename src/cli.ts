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
import { roundHeadline, type RoundDecision } from "./core/round-decision.js";
import { coverageText } from "./core/core-coverage.js";
import { describeEvidenceAction } from "./core/assertion-evidence.js";
import {
  cleanupGenCommand,
  cleanupMarkCleanedCommand,
} from "./commands/cleanup.js";
import { setEgoProfileCommand } from "./commands/config.js";
import { runDispatchAnalyze } from "./commands/dispatch.js";
import { formatDoctor, runDoctor } from "./commands/doctor.js";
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
  formatRoundWork,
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

function decisionLines(decision?: RoundDecision, warning?: string) {
  return [
    ...(decision ? [roundHeadline(decision)] : []),
    ...(warning ? ["  清理提示　" + warning] : []),
    ...(decision?.activeDefects.map(d => "  " + [d.severity, d.id, d.title].join(" · ")) ?? []),
    ...(decision?.blockedRisks.length ? ["  核心验证受阻 " + decision.blockedRisks.length + " 项，详见主报告"] : []),
  ];
}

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
  const titles: Record<string, string> = {
    "Usage:": "用法",
    "Arguments:": "参数",
    "Options:": "选项",
    "Global Options:": "全局选项",
    "Commands:": "子命令",
  };

  program
    .name("selftest")
    .description("供 Codex 使用的本地自测工具包")
    .configureHelp({
      styleTitle: title => titles[title] ?? title,
      styleOptionDescription: text => text.replace(/ \(default: (.+)\)$/, " （默认值为$1）"),
      // 汉字和全角标点在终端中占两列。
      displayWidth: text => text.replace(/[\p{Script=Han}、。‘’“”【】《》\uFF01-\uFF60]/gu, "  ").length,
    })
    .helpOption("-h, --help", "显示帮助信息")
    .helpCommand("help [command]", "查看指定命令的帮助")
    .version("0.1.0", "-V, --version", "输出版本号")
    .option("--json", "输出便于程序读取的 JSON")
    .option("--cwd <dir>", "指定目标仓库的工作目录")
    .option("--config <path>", "指定自测配置文件 config.yaml 的路径")
    .option("--workspace <path>", "指定自测工作区根目录");

  const assets = program.command("assets").description("管理本地项目资产，仅供定位，不作为验收依据");
  assets.command("bootstrap")
    .description("从本地配置、仓库或历史记录中整理候选资产")
    .option("--repo-scan", "扫描项目仓库，提取页面和接口等线索")
    .option("--from-runs", "从历史自测任务中提取候选资产")
    .option("--dry-run", "仅预览整理结果，不写入文件")
    .action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(bootstrap(loadConfig(g.cwd,g),opts), r=>JSON.stringify(r,null,2),g.json);
    });
  assets.command("find")
    .description("按接口、页面、角色或关键词查找资产")
    .option("--api <path>", "接口路径")
    .option("--route <path>", "页面路由")
    .option("--role <role>", "角色别名")
    .option("--text <keyword>", "搜索关键词")
    .action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(findAssets(loadConfig(g.cwd,g).workspaceRoot,opts), rows=>rows.map(a=>[a.id,a.kind,a.status,a.note,a.lastVerified].join(" ")).join("\n"),g.json);
    });
  for (const name of ["capture","review"]) {
    const action = assets.command(name)
      .description(name === "capture" ? "从本轮记录提取候选资产" : "依据本轮证据复核已有资产")
      .requiredOption("--run <id>", "自测任务 ID")
      .requiredOption("--round <round>", "目标轮次，例如 R1")
      .requiredOption("--id <asset>", "资产编号")
      .option("--evidence <path>", "证据文件路径，相对于 evidence/<round>");
    if (name==="capture") action.requiredOption("--kind <kind>","资产类型，可选 fixture、flow、knowledge 或 probe")
      .option("--from-label <label>", "已成功执行的 api batch 所用的 --label")
      .option("--file <path>", "流程、查询或知识条目的来源文件")
      .option("--note <text>", "脱敏后的资产说明")
      .option("--role <role>", "资产关联的角色别名");
    else action.requiredOption("--outcome <outcome>","复核结果，可选 contract、product 或 verified（fixture 需通过回放验证）");
    action.action((opts,cmd)=>{
      const g=getGlobalOpts(cmd);
      emitResult(assetCommand(loadConfig(g.cwd,g),opts),r=>JSON.stringify(r),g.json);
    });
  }
  assets.command("index").description("更新资产索引 assets/catalog.md").action((_opts,cmd)=>{
    const g=getGlobalOpts(cmd);
    catalog(loadConfig(g.cwd,g).workspaceRoot);
    emitResult({ok:true},()=>"Updated assets/catalog.md",g.json);
  });

  // --- init ---
  program
    .command("init")
    .description("初始化自测工作区，支持单仓库、前后端分仓和纯黑盒模式")
    .option("--name <projectName>", "写入 config.yaml 的项目名称")
    .option("--workspace-root <path>", "工作区目录，默认为 ./selftest")
    .option("--backend-repo <path>", "多仓库模式下的后端 Git 仓库路径")
    .option("--frontend-repo <path>", "多仓库模式下的前端 Git 仓库路径")
    .option("--blackbox", "启用纯黑盒模式，无需本地代码仓库（repo_mode=none）")
    .option("--no-repo", "等同于 --blackbox（repo_mode=none）")
    .option(
      "--local-skill",
      "同时将 Codex Skill 安装到 ./.agents/skills/selftest/",
    )
    .option("--force", "覆盖已有的模板文件")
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
    .description("将自测 Skill 安装到全局或当前项目")
    .option("--global", "安装到 ~/.agents/skills/selftest", true)
    .option("--local", "安装到 ./.agents/skills/selftest")
    .option("--target <dir>", "自定义安装目录")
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
    .description("更新 selftest/config.yaml 并保留注释");
  configCmd
    .command("set-ego-profile")
    .description("设置 browser.ego.profile_id 或指定角色的 ego_profile_id")
    .requiredOption("--profile <profileId>", "要使用的 Ego Lite 配置 ID")
    .option("--role <roleName>", "指定 browser.roles 中的角色名")
    .option("--set-driver", "同时设置 browser.enabled=true 和 browser.driver=ego-browser")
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
  const mcpCmd = program.command("mcp").description("生成 Codex 的 MCP 配置");
  mcpCmd
    .command("render")
    .description("生成 .codex/config.toml 中的 DBHub 或 Playwright 配置段")
    .option("--db", "包含通过标准输入输出通信的只读 DBHub 服务")
    .option("--playwright", "包含 Playwright MCP 服务，默认启用 --headless --isolated")
    .option("--headless", "强制 Playwright MCP 在无界面模式下运行")
    .option("--headed", "显示 Playwright MCP 浏览器窗口，便于交互调试")
    .option("--no-isolated", "禁用 Playwright MCP 的 --isolated 选项")
    .option("--browser <engine>", "浏览器引擎，可选 chromium、chrome、msedge、firefox 或 webkit")
    .option("--viewport <WxH>", "浏览器视口大小，例如 1280x800")
    .option("--storage-state <path>", "Playwright --storage-state 的 JSON 文件路径，自动转为绝对路径")
    .option("--output-dir <path>", "Playwright --output-dir 的目录路径，自动转为绝对路径")
    .option("--write <path>", "将生成的配置段追加到指定 TOML 文件")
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
    .description("执行阶段 0 预检，只检查指定能力")
    .option(
      "--capabilities <list>",
      "要检查的能力，可选 api、db、ui，多项用逗号分隔",
      "api",
    )
    .option("--roles <list>", "要验证的浏览器角色名，多个用逗号分隔")
    .option("--run <runId>", "检查资源冲突时排除当前自测任务")
    .option("--driver <driver>", "指定浏览器驱动，可选 agent-browser、playwright-mcp 或 ego-browser")
    .option("--ego-profile <profileId>", "仅为本次预检指定 ego-browser 配置 ID")
    .option("--allow-headed-mismatch", "允许 Playwright MCP 窗口模式与配置不符，仅限已获准的验证码处理或调试")
    .option("--prd-url <url>", "在阶段 1 前检查 PRD 链接是否可访问，可重复指定", collectOption, [])
    .option("--skip-http", "跳过在线 HTTP 健康检查")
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
    .description("根据阶段 1 的代码差异建议测试范围");
  dispatchCmd
    .command("analyze")
    .description("分析 Git 差异，建议测试分工及是否扩大范围")
    .option("--base <ref>", "用于比较的 Git 基准，默认读取 config.yaml")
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
    .description("管理自测任务、轮次、执行指标和对比结果");

  runCmd
    .command("start")
    .description("创建自测任务目录 <runId>-<slug> 并开启首轮 R1")
    .requiredOption("--slug <slug>", "功能的英文短标识，例如 order-submit")
    .option("--title <title>", "写入 charter.md 的需求标题")
    .option("--branch <branch>", "覆盖自动检测到的 Git 分支")
    .option("--target-ref <ref>", "指定待测分支或提交，单独记录，不改变本地工作分支")
    .option("--deployed-version <ver>", "已核实的测试服部署版本或提交，无法确认时填“未知”")
    .option("--driver <driver>", "首轮浏览器驱动，可选 agent-browser、playwright-mcp 或 ego-browser")
    .option("--prd <path>", "本地 PRD 文件或目录，指纹写入 run.json，可重复指定", collectOption, [])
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
    .description("为已有任务开启下一轮自测（R2、R3 等）")
    .requiredOption("--run <runId>", "已有自测任务的 ID")
    .option("--driver <driver>", "本轮浏览器驱动，可用于跨轮对比")
    .option("--target-ref <ref>", "指定待测分支或提交")
    .option("--deployed-version <ver>", "已核实的测试服部署版本或提交，无法确认时填“未知”")
    .option("--prd <path>", "本轮要计算指纹的本地 PRD 文件或目录，可重复指定", collectOption, [])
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
    .description("查看指定任务在 run.json 中的状态摘要")
    .requiredOption("--run <runId>", "自测任务 ID")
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
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次")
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
    .description("只读查看执行预算、核心验证优先级和随缺陷复测的分支")
    .option("--all", "另列可选探索、暂缓项、已有结果、REQ 统计和证据诊断（--json 始终保留明细）")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次")
    .option("--target-min <n>", "目标时长（5–120 分钟），默认沿用开始时的设置，未设置时为 30 分钟")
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
          formatRoundWork(r, opts.all) + "\n" +
          `${r.live ? "Live" : "Logged"}${r.segments.length > 1 ? ` [seg ${r.segmentIndex}/${r.segments.length}]` : ""}: ${r.elapsedSec.toFixed(1)}s / ${r.targetSec}s · wall ${r.rawElapsedSec.toFixed(1)}s · ${r.action}${
            r.externalWaitSec > 0 ? ` (excluded external wait: ${r.externalWaitSec.toFixed(1)}s)` : ""
          }${
            r.segments.length > 1 ? ` · total active: ${r.totalActiveSec.toFixed(1)}s (inter-segment wait: ${r.interSegmentWaitSec.toFixed(1)}s)` : ""
          } · unaccounted in log: ${r.timeline.unaccountedSec.toFixed(1)}s` +
          (r.dbRecovery ? `\n  [DB] ${r.dbRecovery.message}` : "") +
          (r.diagnostics.postVerifyWallSec !== undefined ? "\n  Verify to seal (wall only): " + r.diagnostics.postVerifyWallSec + "s" : ""),
        g.json,
      );
    });

  runCmd
    .command("resume")
    .description("分段计时，默认续测核心缺口和指定复测项，不计段间等待")
    .option("--all", "另列可选探索、暂缓项、已有结果、REQ 统计和证据诊断（--json 始终保留明细）")
    .option("--roles <list>", "用于检查冲突的角色别名，多个用逗号分隔")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--target-min <n>", "本段续测预算（5–120 分钟）", "30")
    .option("--note <text>", "补充说明本段续测范围")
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
            ...(r.dbRecovery ? ["  [DB] " + r.dbRecovery.message] : []),
            formatRoundWork(r, opts.all),
            `  Prior active: ${r.priorActiveMin}min | Inter-segment wait skipped: ${r.interSegmentWaitMin}min`,
            `  Existing DB ledger: ${r.existingDbRecords.tables} table(s), ${r.existingDbRecords.totalRows} row(s)`,
          ].join("\n"),
        g.json,
      );
    });

  runCmd
    .command("metrics")
    .description("记录本轮执行指标，可用 --from-log 自动汇总")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--from-log", "从 step-log-R<n>.jsonl 汇总耗时、步骤、失败、重试和各阶段用时")
    .option("--driver <driver>", "实际使用的浏览器驱动")
    .option("--duration-sec <n>", "执行总时长（秒）")
    .option("--auth-failures <n>", "登录或会话失败次数")
    .option("--steps-total <n>", "尝试执行的 UI 步骤总数")
    .option("--steps-failed <n>", "失败的 UI 步骤数")
    .option("--steps-retries <n>", "重试的 UI 步骤数")
    .option("--notes <text>", "稳定性或异常情况说明")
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
    .option("--case <id>", "用于计时的用例 ID")
    .option("--worker <id>", "执行者 ID，仅用于统计耗时")
    .option("--group <id>", "计时分组")
    .option("--category <name>", "计时类别，可选 plan、data、db、env、analysis 或 report")
    .description("向 step-log-R<n>.jsonl 追加步骤，适用于 playwright-mcp 等工具")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--phase <phase>", "步骤阶段，可选 prep、exec、evidence 或 recover", "exec")
    .requiredOption("--action <summary>", "简要描述本次操作")
    .option("--activity", "记录非 UI 活动，--action 可选 start | plan | data | env | db | db-down | db-probe | db-ready | fixture | recovery | external | analysis | report")
    .option("--event <event>", "标记计时活动开始（begin）或结束（end）")
    .option("--operation-id <id>", "本轮内唯一的活动 ID")
    .option("--target-min <n>", "配合 --activity --action start 保存本轮预算（5–120 分钟），用于进度提醒")
    .option("--roles <list>", "配合 --activity --action start 指定要检查冲突的角色别名")
    .option("--ok <bool>", "步骤是否成功（true 或 false），db-probe 必填")
    .option("--duration-ms <n>", "耗时（毫秒）", "0")
    .option("--driver <driver>", "浏览器驱动，可选 agent-browser、playwright-mcp 或 ego-browser")
    .option("--retry", "将此步骤标记为重试")
    .option("--note <text>", "备注")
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
    .description("登记同轮补充说明或更正，更新报告顶部的状态提示")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .requiredOption("--conclusion <text>", "Updated conclusion (e.g. 建议提测 | 有条件提测 | 不建议提测)")
    .requiredOption("--note <text>", "更正或复核结果摘要")
    .option("--resolve <ids>", "已解决的阻塞项或缺陷 ID，例如 ENV-01，多个用逗号分隔")
    .option("--remaining-risk <list>", "剩余风险，多项用逗号分隔")
    .option("--ref <file>", "补充文档的相对路径，例如 report-R1-unit-addendum.md")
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
    .description("登记、更新或列出本轮缺陷，报告和缺陷包共用 defects-R<n>.json")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--list", "列出本轮缺陷")
    .option("--file <jsonPath>", "从 JSON 文件读取完整缺陷信息")
    .option("--id <bugId>", "缺陷编号，例如 BUG-01")
    .option("--title <title>", "缺陷短标题")
    .option("--severity <sev>", "严重程度，可选 P0、P1、P2、P3 或阻断、高、中、低")
    .option("--status <status>", "缺陷状态，可选 open、fixed、reopened、not_retested 或 wontfix")
    .option("--side <side>", "归属端，可选 frontend、backend、fullstack 或 unknown")
    .option("--cases <list>", "关联的场景编号，例如 SC-06,SC-19")
    .option("--reqs <list>", "关联的需求点编号，例如 REQ-07,REQ-14")
    .option("--dimensions <list>", "测试维度（FUNC,RULE,ERR,VIEW,CONS）")
    .option("--impact <text>", "对用户或业务的影响")
    .option("--impact-kind <kind>", "影响类别，用于缺陷卡排序，可选 outcome、interaction、presentation 或 advice")
    .option("--prd-ref <text>", "需求或预期出处，例如 PRD §1.1.3 或 EXP 编号")
    .option("--prd-excerpt <text>", "PRD 或已确认预期的关键原文")
    .option("--preconditions <text>", "复现前提")
    .option("--roles <list>", "涉及的角色别名，需脱敏")
    .option("--route <path>", "前端路由，可重复指定", collectOption, [])
    .option("--api <methodAndPath>", "关键接口，可重复指定", collectOption, [])
    .option("--step <text>", "最小复现步骤，按顺序重复指定", collectOption, [])
    .option("--data-note <text>", "复测所需的数据准备说明")
    .option("--expected <text>", "依据 PRD 或已确认预期应出现的行为")
    .option("--actual <text>", "实际观察到的行为")
    .option("--acceptance <text>", "修复验收点，可重复指定", collectOption, [])
    .option("--evidence <label=path>", "证据链接，可重复指定", collectOption, [])
    .option("--code-hint <text>", "只读查阅源码得到的排查线索，仅供参考")
    .option("--code-file <ref>", "相关源码文件，可重复指定", collectOption, [])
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
        impactKind: opts.impactKind,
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
    .description("记录本轮提测建议，单独保留内部备注")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .requiredOption("--recommendation <rec>", "提测建议，可选 pass（建议）、conditional（有条件）或 block（不建议）")
    .requiredOption("--headline <text>", "面向研发的简短提测结论")
    .option("--reason <text>", "判定依据，可重复指定", collectOption, [])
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
    .description("更新场景结果或断言清单，自动计算状态与需求覆盖情况")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .requiredOption("--id <caseId>", "场景或用例编号，例如 SC-01")
    .option("--status <status>", "场景状态（六态），使用 --plan 或 --check 时可省略，由断言推导")
    .option("--title <title>", "场景短标题")
    .option("--layer <layer>", "验证层级，可选 ui、api、db 或 other")
    .option("--dimensions <list>", "测试维度，用逗号分隔 FUNC,RULE,ERR,VIEW,CONS")
    .option("--source <source>", "独立预期来源，例如 PRD §2.1、EXP-xxx 或待确认")
    .option("--plan <assertions>", "声明待验证断言，例如 '来源范围;去重;再次发布'，可重复指定", collectOption, [])
    .option("--check <expr>", "记录 '@A01=pass|fail|pending|blocked' 或 'pass:断言'，可重复指定。省略 --req 时保留原绑定", collectOption, [])
    .option("--for-check <@id>", "指定已有断言，例如 @A02。与 --check 同用时只能提交该断言的一条结果", collectOption, [])
    .option("--blocked-by <id>", "将 --for-check 指定的受阻断言关联到本轮活动缺陷。\n排除体验建议，不与 --reason 或 --next 同用", collectOption, [])
    .option("--require-evidence <selector=list>", "设置断言的全部证据规则，省略则保留。\n例如 '@A01=array:data.list,role:student'。\n可选 http | json:path | array:path | page[:label[@role]] | db:label。\n可用 role:name、path:/tasks/42、request:id 或 action:id 限定响应", collectOption, [])
    .option("--rename-check <@id=text>", "改写断言文字，保留编号、证据要求和需求绑定")
    .option("--bind <selector=REQs>", "逐条绑定，每个目标只写一次，例如 --bind '日期=REQ-19' --bind '打卡=REQ-28'。更正时用 --bind '@A01=REQ-19' --binding-reason <reason>。先用 --dry-run 预览，保存后另用 --check 记录结果", collectOption, [])
    .option("--dry-run", "预览用例变更，不保存")
    .option("--rebind <selector>", "用 --req 和 --binding-reason 更正一条已有断言的需求绑定，--req - 表示清空")
    .option("--binding-reason <reason>", "更正需求绑定时必填。断言曾通过或失败后，\n替换或删除证据规则（含隐式规则）也必填。\n两类更正分开提交。\n仅调整顺序或追加显式规则时可省略")
    .option("--req <list>", "绑定断言和需求点，支持一对多或多对一。\n多对多时使用 --bind", collectOption, [])
    .option("--verified-reqs <list>", "已验证通过的需求点编号，用逗号或顿号分隔")
    .option("--passed-reqs <list>", "等同于 --verified-reqs，填写通过的需求点编号")
    .option("--failed-reqs <list>", "已证实失败的需求点编号，用逗号或顿号分隔")
    .option("--partial-reqs <list>", "部分验证的需求点编号，用逗号或顿号分隔")
    .option("--summary <text>", "已验证的内容和剩余缺口")
    .option("--evidence <label=path>", "带标签的证据链接，可重复指定，例如 '上传截图=evidence/R1/SC-01.png'", collectOption, [])
    .option("--reason <text>", "未完成验证的原因，需与 --next 一起填写")
    .option("--owner <text>", "跟进人")
    .option("--next <text>", "下一步行动，需与 --reason 一起填写")
    .option("--done <text>", "完成跟进的验收条件")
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
        plan: opts.plan.join(";"),
        checks: opts.check,
        forCheck: opts.forCheck[0],
        blockedBy: opts.blockedBy[0],
        requirements: opts.requireEvidence,
        renameCheck: opts.renameCheck,
        reqs: opts.req.length ? opts.req.join(",") : undefined,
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
            ...(r.reqCoverage?.issues ?? []).map(w => "  [WARN] " + w),
            ...(r.reqCoverage?.warnings ?? []).map(w => "  [覆盖复核] " + w),
          ].join("\n"),
        g.json,
      );
    });

  // --- report ---
  const reportCmd = program
    .command("report")
    .description("根据自测记录生成主报告和执行明细");

  reportCmd
    .command("render")
    .description("生成提测建议、缺陷和核心风险，覆盖情况及账本写入执行明细")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--write", "写入 report-R<n>.md 和 details-R<n>.md，默认跳过已有文件，覆盖需加 --force")
    .option("--timing-only", "仅刷新自动生成的计时区块，保留手写内容")
    .option("--force", "配合 --write 覆盖两份文件，仅保留成对 selftest:narrative 标记内的手写说明")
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
            ...(r.written.length || r.skipped.length ? decisionLines(r.decision, r.cleanupWarning) : []),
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
    .option("--save-network", "在页面跳转前归档 --wait-api 匹配的 JSON，适用于 act、wait-ready 和 act-seq")
    .option("--asset <id>", "通过 act-seq 执行项目中已有的流程")
    .option("--file <file>", "act-seq 的 JSON 步骤数组。click、fill、select 须各匹配一个可见的 CSS 元素。使用 @ref 时请单独运行 act")
    .option("--params <name=value>", "act-seq 的参数，可重复指定", collectOption, [])
    .option("--screenshot-dir <name>", "为 act-seq 新建的证据目录名")
    .option("--request-pick <keys>", "使用 --brief 时展示的 JSON 请求体字段")
    .option("--brief", "保存脱敏网络证据或统计错误和控制台消息，返回摘要")
    .option("--label <label>", "浏览器证据名称")
    .option("--rows <path>", "网络响应中的数组路径")
    .option("--fields <keys>", "每行保留的字段，多个用逗号分隔")
    .option("--pick <keys>", "要提取的网络响应字段")
    .option("--max-items <n>", "最多返回的行数或请求数")
    .option("--write-table <table>", "发送角色的 act 写请求前登记目标表，必须同时指定 --case 和 --wait-api")
    .option("--case <id>", "用于计时的用例 ID")
    .option("--worker <id>", "执行者 ID，仅用于统计耗时")
    .option("--group <id>", "计时分组")
    .option("--category <name>", "计时类别，可选 plan、data、db、env、analysis 或 report")
    .description("执行外部命令并自动记录步骤和耗时")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--phase <phase>", "步骤阶段，可选 prep、exec、evidence 或 recover", "exec")
    .option("--driver <driver>", "浏览器驱动，可选 agent-browser、playwright-mcp 或 ego-browser")
    .option("--retry", "将本次命令标记为重试")
    .option("--role <role>", "让 agent-browser 使用本轮指定角色的会话和登录状态。支持 verify <text>、wait-ready、batch 和 discover")
    .option("--note <text>", "写入步骤日志的备注")
    .argument("<cmd...>", "要执行的命令和参数，放在 -- 之后")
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
    .description("对比多轮测试结果，例如不同浏览器驱动的执行表现")
    .requiredOption("--run <runId>", "自测任务 ID")
    .option("--rounds <list>", "要对比的轮次，多个用逗号分隔，默认为全部轮次")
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
    .description("管理写入账本，登记新增记录的主键");

  recordCmd
    .command("add")
    .description("登记实际新增记录的主键，包括子记录和级联新增记录")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .requiredOption("--table <table>", "数据库表名")
    .option("--resolve-entry <number>", "登记同一用例跟踪的写入。跨用例更新已有记录时，请核对 record correct --resolve-entry --reason")
    .requiredOption("--record-id <id>", "实际主键值")
    .requiredOption("--case <caseId>", "测试用例编号，例如 TC-01")
    .requiredOption("--created-by <source>", "写入来源，例如 api:POST /orders 或 cascade")
    .option("--parent <table:id>", "父记录标识，例如 orders:10086")
    .option("--marker <text>", "定位记录的标记，例如名称中包含 runId")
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
    .description("一次登记多条新增记录，可用 --table 和 --ids，或从 --file、--stdin 读取 JSON")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--file <jsonPath>", "包含记录数组或 { records: [...] } 的 JSON 文件")
    .option("--stdin", "从标准输入读取批量登记的 JSON")
    .option("--table <table>", "使用 --ids 时必填的表名，也可作为 JSON 各项的默认表名")
    .option("--ids <csv>", "同一张表的记录 ID，多个用逗号分隔")
    .option("--case <caseId>", "使用 --ids 时必填的用例编号，也可作为 JSON 各项的默认值")
    .option("--created-by <source>", "使用 --ids 时必填的写入来源，也可作为 JSON 各项的默认值")
    .option("--parent <table:id>", "默认父记录标识")
    .option("--marker <text>", "默认记录标记")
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
    .description("更正账本并记录依据，或核销一项已人工复核的例外")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .requiredOption("--table <table>", "数据库表名")
    .requiredOption("--reason <reason>", "复核结论和依据")
    .option("--record-id <id>", "当前登记的主键")
    .option("--exclude", "将误登记或已消耗的记录排除出清理范围")
    .option("--new-id <id>", "更正后的主键")
    .option("--new-case <case>", "更正后的用例编号")
    .option("--resolve-entry <number>", "已复核的例外在 record list --round 中的序号，从 1 开始")
    .action((opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const result = recordCorrectCommand({ ...g, ...opts, runId: opts.run });
      emitResult(result, () => "Ledger updated. Regenerate cleanup SQL before manual review.", g.json);
    });

  recordCmd
    .command("unregistered")
    .description("登记未能取得记录 ID 的写入操作")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次")
    .requiredOption("--table <table>", "数据库表名")
    .requiredOption("--case <caseId>", "测试用例编号")
    .requiredOption("--created-by <source>", "触发写入的接口或操作")
    .requiredOption("--reason <reason>", "未能取得记录 ID 的原因")
    .option("--hint <hint>", "查询线索，例如业务键或 runId 标记")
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
    .description("列出已登记的记录及未取得 ID 的写入")
    .requiredOption("--run <runId>", "自测任务 ID")
    .option("--round <round>", "按轮次筛选")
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
    .description("检查自测清单的需求追溯和预期来源");

  charterCmd
    .command("lint")
    .description("在首次人工确认前检查 charter.md 的需求覆盖情况，禁止留空预期或用源码作为预期")
    .requiredOption("--run <runId>", "自测任务 ID")
    .option("--target-min <n>", "核对核心场景范围时使用的时间预算（5–120 分钟）")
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
                  `  Outside Core (${r.plan.outsideCoreReqs.length} REQs): conditional-only=${r.plan.conditionalOnlyReqs.length} (${r.plan.conditionalCasesCount} cases, optional when time permits), deferred/pending=${r.plan.deferredOnlyReqs.length} (${r.plan.deferredCasesCount + r.plan.pendingCasesCount} cases)`,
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
    .description("管理本地预期库（expectations/*.yaml）");

  expectCmd
    .command("check")
    .description("依据 Git 差异、需求版本和 PRD 指纹检查已确认的预期")
    .option("--base <ref>", "Git 比较基准，默认读取 config.yaml")
    .option("--req-version <ver>", "用于比对的当前需求版本")
    .option("--prd <path>", "检查指纹变化的本地 PRD 文件或目录，可重复指定", collectOption, [])
    .option("--dry-run", "不保存变为 needs_review 的状态")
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
    .description("添加由 Agent 提出的预期，初始状态固定为 proposed")
    .requiredOption("--feature <feature>", "功能文件名，写入 expectations/<feature>.yaml")
    .requiredOption("--file <yamlPath>", "包含一条或多条候选预期的 YAML 文件")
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
    .description("仅限人工确认处于 proposed 或 needs_review 状态的预期")
    .requiredOption("--id <expId>", "预期编号，例如 EXP-order-submit-001")
    .requiredOption("--by <reviewer>", "人工审核人姓名")
    .option("--source <source>", "需求或确认依据的来源")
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
    .description("仅限人工停用已过时的预期")
    .requiredOption("--id <expId>", "预期编号")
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
    .description("列出本地预期库中的条目")
    .option("--status <status>", "按状态筛选，可选 proposed、confirmed、needs_review 或 retired")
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
    .description("按先子表后父表的顺序生成清理 SQL，跟踪清理状态");

  cleanupCmd
    .command("gen")
    .description("仅按本轮已登记的 ID 生成 cleanup-R<n>.sql")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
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
    .description("人工执行清理 SQL 后，在 run.json 中将本轮标记为已清理")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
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
    .description("直接请求 HTTP 接口，支持鉴权、断言、取证和登记写入");

  apiCmd
    .command("batch")
    .option("--case <id>", "用于计时的用例 ID")
    .option("--worker <id>", "执行者 ID，仅用于统计耗时")
    .option("--group <id>", "计时分组")
    .option("--category <name>", "计时类别，可选 plan、data、db、env、analysis 或 report")
    .description("按顺序准备测试数据，逐步断言并即时登记，首次失败即停止")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "尚未关闭的轮次")
    .option("--role <role>", "默认角色，可按步骤覆盖")
    .option("--resume", "核对执行日志和账本后跳过已完成的写入")
    .option("--params <name=value>", "模板参数，可重复指定", collectOption, [])
    .option("--asset <id>", "使用项目中的测试数据模板，替代 --file，省略 --label")
    .option("--map-role <from=to>", "显式映射模板角色，可重复指定。不同角色须分别映射", collectOption, [])
    .option("--dry-run", "仅校验批次并预览实际角色、写入和就绪检查，不发送请求")
    .option("--label <label>", "指定批次标签，供 assets capture 使用")
    .option("--file <file>", "包含创建或 GET 步骤的 JSON 数组文件")
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const result = await apiBatchCommand({ ...g, ...stepOptions(opts), runId: opts.run, round: opts.round, role: opts.role, dryRun: opts.dryRun, mapRole: opts.mapRole, file: opts.file, asset: opts.asset, label: opts.label, resume: opts.resume, params: opts.params });
      emitResult(result, formatBatchResult, g.json);
      if (!result.ok) process.exitCode = 1;
    });

  apiCmd
    .command("request")
    .option("--worker <id>", "执行者 ID，仅用于统计耗时")
    .option("--group <id>", "计时分组")
    .option("--category <name>", "计时类别，可选 plan、data、db、env、analysis 或 report")
    .description("直接发送 HTTP 请求，支持内存鉴权、双层断言、精简脱敏证据和自动登记")
    .requiredOption("--path <pathOrUrl>", "接口相对路径（基于 env.api_base_url）或完整 URL")
    .option("--method <method>", "请求方法，可选 GET、POST、PUT、DELETE 或 PATCH", "GET")
    .option("--query <query>", "查询字符串，例如 page=1&size=10")
    .option("--role <role>", "从 selftest/auth/<role>.json 加载该角色的登录状态，省略时匿名请求")
    .option("--bearer-env <envVar>", "从指定环境变量读取 Bearer 令牌")
    .option("--header <k:v>", "附加 HTTP 请求头，可重复指定", collectOption, [])
    .option("--body <text>", "直接传入 JSON 或文本请求体，支持 {{var:name}}")
    .option("--body-file <file>", "从文件读取请求体，支持 {{var:name}}")
    .option("--form", "以 application/x-www-form-urlencoded 格式发送请求体")
    .option("--timeout-ms <n>", "请求超时时间（毫秒）", "15000")
    .option("--expect-http <code>", "断言 HTTP 状态码与指定值完全一致")
    .option("--expect-json <expr>", "断言 JSON 路径，可重复指定。支持 path=val、!=、~、#exists、#absent、#empty 和 #len>=N", collectOption, [])
    .option("--expect-denied", "应用项目的 backend.api_denied_assertions 模板，默认检查 success=false 和 data#empty")
    .option("--no-default-assertions", "本次请求跳过 config.yaml 中的 backend.api_success_assertions")
    .option("--run <runId>", "指定自测任务 ID 后可保存证据、记录步骤并使用 --capture 和 --record-table")
    .option("--round <round>", "目标轮次，例如 R1")
    .option("--phase <phase>", "步骤日志阶段，可选 prep、exec、evidence 或 recover", "exec")
    .option("--case <caseId>", "测试用例编号，例如 API-01")
    .option("--label <label>", "证据文件名（不含扩展名），写入 evidence/<round>/<label>.json")
    .option("--save <path>", "指定证据 JSON 的输出路径")
    .option("--record-table <table>", "指定表名，将新增记录的主键自动登记到 run.json")
    .option("--record-id-path <jsonPath>", "新增记录主键在 JSON 中的路径，例如 data.nodeId")
    .option("--record-parent <table:id>", "父记录标识，支持 {{var:name}}")
    .option("--record-marker <text>", "登记记录时使用的标记")
    .option("--capture <var=jsonPath>", "将指定 JSON 路径的值保存为本轮私有变量，可重复指定", collectOption, [])
    .option("--request-pick <keys>", "使用 --brief 时展示的 JSON 请求体字段")
    .option("--brief", "保存完整脱敏 JSON，仅返回选定字段")
    .option("--rows <path>", "要提取的响应数组路径")
    .option("--fields <keys>", "每行保留的字段，多个用逗号分隔")
    .option("--pick <paths>", "成功时在精简证据中保留的 JSON 路径，多个用逗号分隔")
    .option("--filter-run-id", "仅保留证据中匹配当前 runId 的数组对象")
    .option("--filter-text <text>", "仅保留证据中匹配指定文本的数组对象")
    .option("--where <expr>", "用 field=value 或 field~text 筛选 --pick 数组。多次指定时需同时满足，断言仍检查原始响应", collectOption, [])
    .option("--max-items <n>", "成功时在精简证据中最多保留的数组元素数", "20")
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
    .description("导出自测概览、文本摘要或缺陷交接包");

  exportCmd
    .command("overview")
    .description("导出可离线查看的单页 HTML 概览或聊天用文本摘要")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--format <fmt>", "导出格式，可选 html 或 text", "html")
    .option("--images <mode>", "图片范围，可选 defects（缺陷图片）或 none（不含图片）", "defects")
    .option("--revision <revision>", "仅导出预览时的完整报告版本")
    .option("--out <path>", "输出路径，HTML 默认写入 <runDir>/exports/<name>.html，文本默认输出到终端")
    .option("--dry-run", "预览导出统计和安全检查结果，不写入文件")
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
                `  Defects: ${r.defectCount} | Core risks: ${r.pendingCount} | Embedded images: ${r.imageCount} | Size: ${(r.estimatedBytes / 1024).toFixed(1)} KB`,
                ...(r.imageCount > 0
                  ? [`  Reminder: includes ${r.imageCount} screenshot(s); visually verify no sensitive info before sharing.`]
                  : []),
              ].join("\n"),
        g.json,
      );
    });

  exportCmd
    .command("bugs")
    .description("导出供研发使用的 ZIP 包，仅包含缺陷说明和必要证据")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--bugs <ids>", "要导出的缺陷编号，多个用逗号分隔，默认包含全部活动缺陷")
    .option("--layout <mode>", "目录布局，可选 flat（bugs.md 和 evidence/）或 split（按缺陷分目录）", "flat")
    .option("--revision <revision>", "仅导出预览时的完整报告版本")
    .option("--out <path>", "输出 ZIP 文件的路径")
    .option("--dry-run", "预览精简后的证据范围和安全检查结果，不生成 ZIP 文件")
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
    .description("启动本地工作台，查看报告、证据、配置和诊断结果")
    .option("--port <n>", "本地监听端口", "4318")
    .option("--no-open", "不自动打开浏览器")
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
    .description("检查本机自测环境，无需项目配置文件")
    .action((_opts, cmd) => {
      const g = getGlobalOpts(cmd);
      const res = runDoctor();
      emitResult(res, formatDoctor, g.json);
      if (!res.ok) {
        process.exitCode = 1;
      }
    });

  // --- evidence ---
  const evidenceCmd = program
    .command("evidence")
    .description("核验证据链接并检查敏感信息");

  evidenceCmd
    .command("sanitize")
    .description("扫描报告和证据中的凭据、令牌及数据库连接密码")
    .requiredOption("--path <fileOrDir>", "要扫描的文件或目录")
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
    .description("递归检查报告和明细的本地链接，核对文件位置、内容和脱敏情况")
    .requiredOption("--run <runId>", "自测任务 ID")
    .requiredOption("--round <round>", "目标轮次，例如 R1")
    .option("--report <file>", "任务目录内的报告文件名，默认为 report-<round>.md")
    .option("--require-actions", "核对报告、证据和未完成核心分支的续测条件")
    .option("--group-actions", "仅预览合并后的受阻项和独立待测分支，不保存核证结果")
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
            ...decisionLines(r.decision, r.cleanupWarning),
            `Evidence verify: ${r.ok ? "PASS" : "FAIL"} (${r.reportPath})`,
            `  交付状态：${r.delivery.label}（${r.delivery.reason}） · 报告版本 ${r.delivery.revision}`,
            ...r.gates.report.issues.map(w => "  [报告] " + w),
            ...r.gates.assertions.issues.map(w => "  [断言] " + w),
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
            ...r.sanitize.findings.map(f => `  [脱敏] ${f.file}:L${f.line} [${f.rule}]`),
            ...(r.sanitize.skippedBinaryFiles ? ["  图片和二进制附件未做文本脱敏扫描，外发前请人工复核。"] : []),
            ...r.warnings.filter(w => !r.gates.report.issues.includes(w) && !r.gates.assertions.issues.includes(w) &&
              w !== r.coreCoverage?.warning &&
              !w.includes("未替换模板占位符")).map(w => "  [WARN] " + w),
            ...(r.groupedActions?.after ? [r.groupedActions.markdownTable] : []),
            ...(r.groupedActions?.pending.map(g =>
              ["待续测", g.location, g.behavior, g.reason, g.next].filter(Boolean).join(" · ")) ?? []),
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
