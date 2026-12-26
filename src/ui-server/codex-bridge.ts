import {
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { TokenUsageSchema, type RoundMetrics } from "../core/schemas.js";
import { readStepLog } from "../core/step-log.js";
import { charterReview } from "../core/charter-review.js";
import { reviewRoundCommand } from "../commands/review.js";
import { loadConfig } from "../core/config.js";
import { findRunDir, loadRunFile, updateRoundMetrics } from "../core/run-store.js";
import { atomicWriteFile, ensureDir, findPackageRoot } from "../utils/fs.js";

export type CodexSessionMode = "new" | "rerun";
export type CodexApprovalMode = "auto-safe" | "on-request";
export type CodexSessionStatus =
  | "starting"
  | "running"
  | "waiting_approval"
  | "waiting_gate1"
  | "waiting_user"
  | "completed"
  | "interrupted"
  | "error";

export type SelftestStageKey =
  | "preflight"
  | "charter"
  | "gate1"
  | "executing"
  | "reporting"
  | "gate2";

export interface LaunchSessionRequest {
  title?: string;
  mode: CodexSessionMode;
  rerunRunId?: string;
  reuseCharter?: boolean;
  prdPaths: string[];
  prdNotes: string;
  capabilities: string[];
  driverOverride?: string;
  approvalMode?: CodexApprovalMode;
  model?: string;
  /** Optional runtime hints injected from selftest/config.yaml */
  repoMode?: "none" | "single" | "multi";
  runUnitTests?: boolean;
  detailedTiming?: boolean;
}

export interface TimelineItem {
  id: string;
  type:
    | "userMessage"
    | "agentMessage"
    | "commandExecution"
    | "mcpToolCall"
    | "fileChange"
    | "reasoning"
    | "systemNote";
  status: "inProgress" | "completed" | "failed" | "declined";
  timestamp: string;
  text?: string;
  command?: string;
  cwd?: string;
  output?: string;
  exitCode?: number | null;
  server?: string;
  tool?: string;
  files?: string[];
}

export interface PendingApprovalItem {
  rpcId: string | number;
  kind: "command" | "fileChange" | "permissions";
  summary: string;
  command?: string;
  cwd?: string;
  reason?: string;
  files?: string[];
  outsideWorkspace?: boolean;
  createdAt: string;
}

export interface SessionDiskSnapshot {
  linkedRunId: string | null;
  linkedRound: string | null;
  charterExists: boolean;
  charterMarkdown: string | null;
  charterRevision: string | null;
  charterChanges: string[];
  charterScope: { env: string; roles: string[]; writes: string[] } | null;
  reportExists: boolean;
  reportFileName: string | null;
  stepCount: number;
}

export interface LiveCodexSession {
  sessionId: string;
  threadId: string | null;
  activeTurnId: string | null;
  title: string;
  mode: CodexSessionMode;
  status: CodexSessionStatus;
  stage: SelftestStageKey;
  startedAt: string;
  updatedAt: string;
  errorMessage: string | null;
  launchConfig: LaunchSessionRequest;
  previousRound?: string;
  confirmedCharterRevision?: string;
  tokenUsage?: RoundMetrics["tokenUsage"];
  usageRound?: string;
  promptText: string;
  items: TimelineItem[];
  pendingApprovals: PendingApprovalItem[];
  disk: SessionDiskSnapshot;
}

export interface CodexStatusInfo {
  available: boolean;
  version: string | null;
  codexPath: string | null;
  skillPath: string | null;
}

export interface CodexBridgeOptions {
  cwd: string;
  workspaceRoot: string;
  configPath?: string;
  codexBin?: string;
  codexArgs?: string[];
}

const SAFE_COMMAND_PATTERNS = [
  /^\s*(?:selftest|agent-browser|ego-browser)\b/,
  /^\s*(?:mvn|mvnw|\.\/mvnw)\s+(?:.*\s)?(?:test|test-compile)\b/,
  /^\s*(?:npm|pnpm|yarn|npx)\s+(?:run\s+)?(?:test|vitest|typecheck)\b/,
  /^\s*git\s+(?:status|diff|log|rev-parse|branch|show|merge-base)\b/,
  /^\s*(?:ls|pwd|cat|head|tail|wc|rg|grep|find|which|where|java\s+-version|mvn\s+-v|node\s+-v)\b/,
];

function isPathInside(parentDir: string, targetPath: string): boolean {
  const normParent = resolve(parentDir).replace(/\/+$/, "");
  const normTarget = resolve(targetPath);
  return normTarget === normParent || normTarget.startsWith(`${normParent}/`);
}

function summarizePrdPaths(prdPaths: string[]): string[] {
  const lines: string[] = [];
  for (const raw of prdPaths) {
    const p = raw.trim();
    if (!p) continue;
    if (!existsSync(p)) {
      lines.push(`- ${p}（路径不存在，请核对）`);
      continue;
    }
    try {
      const st = statSync(p);
      if (st.isDirectory()) {
        const children = readdirSync(p)
          .filter((name) => !name.startsWith("."))
          .slice(0, 20);
        lines.push(
          `- 目录：\`${p}\`${children.length > 0 ? `（含：${children.join("、")}）` : "（空目录）"}`,
        );
      } else {
        lines.push(`- 文件：\`${p}\``);
      }
    } catch {
      lines.push(`- \`${p}\``);
    }
  }
  return lines;
}

export function resolveSelftestSkillPath(): string | null {
  const globalSkill = join(homedir(), ".agents", "skills", "selftest", "SKILL.md");
  if (existsSync(globalSkill)) return globalSkill;
  try {
    const pkgSkill = join(findPackageRoot(), "skills", "selftest", "SKILL.md");
    if (existsSync(pkgSkill)) return pkgSkill;
  } catch {
    // ignore
  }
  return null;
}

export function detectCodexStatus(codexBin = "codex"): CodexStatusInfo {
  const whichCmd = process.platform === "win32" ? "where" : "which";
  const loc = spawnSync(whichCmd, [codexBin], {
    encoding: "utf8",
    timeout: 4000,
  });
  const codexPath =
    loc.status === 0
      ? (loc.stdout.trim().split(/\r?\n/)[0]?.trim() || null)
      : existsSync(codexBin)
        ? codexBin
        : null;

  if (!codexPath) {
    return {
      available: false,
      version: null,
      codexPath: null,
      skillPath: resolveSelftestSkillPath(),
    };
  }

  const ver = spawnSync(codexPath, ["--version"], {
    encoding: "utf8",
    timeout: 4000,
  });
  const version =
    ver.status === 0 ? ver.stdout.trim().split(/\r?\n/)[0]?.trim() || null : null;

  return {
    available: ver.status === 0,
    version,
    codexPath,
    skillPath: resolveSelftestSkillPath(),
  };
}

export function buildSelftestLaunchPrompt(req: LaunchSessionRequest): string {
  const lines: string[] = [
    "请使用 `selftest` skill，按规范对当前项目工作区执行提测前本地自测。",
    "",
  ];

  if (req.title?.trim()) {
    lines.push(`【测试任务标题】\n${req.title.trim()}`, "");
  }

  const prdLines = summarizePrdPaths(req.prdPaths);
  const notes = req.prdNotes.trim();
  if (prdLines.length > 0 || notes) {
    lines.push("【需求 / PRD 输入】");
    if (prdLines.length > 0) {
      lines.push("本机 PRD 文档/目录：");
      lines.push(...prdLines);
    }
    if (notes) {
      lines.push(prdLines.length > 0 ? "\n补充需求要点 / 飞书文档链接：" : "");
      lines.push(notes);
    }
    lines.push("");
  }

  lines.push("【本次任务参数】");
  if (req.repoMode) {
    const modeDesc =
      req.repoMode === "none"
        ? "none（零仓库纯黑盒模式）"
        : req.repoMode === "multi"
          ? "multi（前后端双仓库）"
          : "single（单仓库）";
    lines.push(`- 仓库模式：${modeDesc}`);
  }
  const caps = req.capabilities.length > 0 ? req.capabilities.join(", ") : "api";
  lines.push(`- 启用测试能力：${caps}`);
  if (req.driverOverride) {
    lines.push(`- 浏览器驱动覆写：\`${req.driverOverride}\`（仅本轮生效，不改写 config.yaml）`);
  }
  if (req.runUnitTests !== undefined) {
    lines.push(
      `- 已有单测开关：${req.runUnitTests ? "已开启（backend.run_unit_tests=true）" : "关闭（默认跳过）"}`,
    );
  }

  if (req.mode === "rerun" && req.rerunRunId) {
    lines.push(`- 运行模式：追加新一轮复测（\`runId=${req.rerunRunId}\`）`);
    lines.push(
      `- 清单处理：${req.reuseCharter ? "将现有 charter.md 作为本轮草稿" : "重新核对并更新 charter.md"}，创建新轮次并通过预检后，暂停在人工闸门 1 等待本轮确认`,
    );
  } else {
    lines.push("- 运行模式：新建自测任务（新建 runId，生成 charter.md 并通过 `selftest charter lint` 后暂停在人工闸门 1 等待确认）");
  }
  lines.push("- 只有工作台明确确认当前清单版本后才能开始执行。补充要求只用于修改清单并重新预览，禁止代替人工审核。");

  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function isAutoSafeCommand(command: string, workspaceRoot: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/\brun\s+review\b/.test(trimmed) && /--gate\b/.test(trimmed)) return false;
  // Never auto-approve obviously destructive commands
  if (/\b(?:rm\s+-rf\s+\/|git\s+(?:push|reset\s+--hard|clean\s+-fd|checkout\s+--)|drop\s+table|truncate\s+table)\b/i.test(trimmed)) {
    return false;
  }
  if (SAFE_COMMAND_PATTERNS.some((re) => re.test(trimmed))) {
    return true;
  }
  // Allow node/python read-only helper scripts inside selftest workspace
  if (/^\s*node\s+/.test(trimmed) && trimmed.includes(basename(workspaceRoot))) {
    return true;
  }
  return false;
}

export class CodexSessionManager {
  private readonly cwd: string;
  private readonly workspaceRoot: string;
  private readonly configPath?: string;
  private readonly sessionsDir: string;
  private readonly codexBin: string;
  private readonly codexArgs: string[];

  private proc: ChildProcessWithoutNullStreams | null = null;
  private stdoutBuf = "";
  private nextRpcId = 1;
  private initializedPromise: Promise<void> | null = null;
  private pendingRpc = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  private sessions = new Map<string, LiveCodexSession>();
  private threadToSession = new Map<string, string>();
  private subscribers = new Map<string, Set<(event: string, data: unknown) => void>>();

  constructor(opts: CodexBridgeOptions) {
    this.cwd = opts.cwd;
    this.workspaceRoot = opts.workspaceRoot;
    this.configPath = opts.configPath;
    this.sessionsDir = join(opts.workspaceRoot, ".sessions");
    this.codexBin = opts.codexBin ?? "codex";
    this.codexArgs = opts.codexArgs ?? ["app-server"];
    this.loadPersistedSessions();
  }

  private loadPersistedSessions(): void {
    if (!existsSync(this.sessionsDir)) return;
    try {
      for (const file of readdirSync(this.sessionsDir)) {
        if (!file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(
            readFileSync(join(this.sessionsDir, file), "utf8"),
          ) as LiveCodexSession;
          if (!parsed?.sessionId) continue;
          // Any previously in-flight session after a server restart becomes interrupted/waiting_user
          if (
            parsed.status === "running" ||
            parsed.status === "starting" ||
            parsed.status === "waiting_approval"
          ) {
            parsed.status = "interrupted";
            parsed.activeTurnId = null;
            parsed.pendingApprovals = [];
          }
          this.sessions.set(parsed.sessionId, parsed);
          if (parsed.threadId) {
            this.threadToSession.set(parsed.threadId, parsed.sessionId);
          }
        } catch {
          // skip corrupt session json
        }
      }
    } catch {
      // ignore
    }
  }

  private persistSession(session: LiveCodexSession): void {
    try {
      ensureDir(this.sessionsDir);
      const compact: LiveCodexSession = {
        ...session,
        // Cap huge command outputs on disk to keep session files snappy
        items: session.items.slice(-200).map((it) => ({
          ...it,
          output:
            it.output && it.output.length > 8000
              ? `${it.output.slice(0, 4000)}\n...[truncated]...\n${it.output.slice(-3000)}`
              : it.output,
        })),
      };
      atomicWriteFile(
        join(this.sessionsDir, `${session.sessionId}.json`),
        `${JSON.stringify(compact, null, 2)}\n`,
      );
    } catch {
      // ignore disk errors
    }
  }

  private emitToSubscribers(sessionId: string, event: string, data: unknown): void {
    const subs = this.subscribers.get(sessionId);
    if (!subs) return;
    for (const fn of subs) {
      try {
        fn(event, data);
      } catch {
        // ignore broken subscriber
      }
    }
  }

  public subscribe(
    sessionId: string,
    listener: (event: string, data: unknown) => void,
  ): () => void {
    let set = this.subscribers.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscribers.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.subscribers.delete(sessionId);
      }
    };
  }

  private ensureProcess(): Promise<void> {
    if (this.proc && !this.proc.killed && this.initializedPromise) {
      return this.initializedPromise;
    }

    this.initializedPromise = new Promise<void>((resolveInit, rejectInit) => {
      const child = spawn(this.codexBin, this.codexArgs, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.proc = child;
      this.stdoutBuf = "";

      child.on("error", (err) => {
        this.proc = null;
        this.initializedPromise = null;
        for (const p of this.pendingRpc.values()) {
          p.reject(err);
        }
        this.pendingRpc.clear();
        rejectInit(err);
      });

      child.on("exit", (code, signal) => {
        this.proc = null;
        this.initializedPromise = null;
        const exitErr = new Error(
          `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
        );
        for (const p of this.pendingRpc.values()) {
          p.reject(exitErr);
        }
        this.pendingRpc.clear();
        for (const s of this.sessions.values()) {
          if (s.status === "running" || s.status === "starting" || s.status === "waiting_approval") {
            s.status = "error";
            s.errorMessage = exitErr.message;
            s.activeTurnId = null;
            s.pendingApprovals = [];
            s.updatedAt = new Date().toISOString();
            this.persistSession(s);
            this.emitToSubscribers(s.sessionId, "session", s);
          }
        }
      });

      child.stdout.on("data", (chunk: Buffer) => {
        this.stdoutBuf += chunk.toString("utf8");
        const lines = this.stdoutBuf.split("\n");
        this.stdoutBuf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            this.handleIncomingMessage(msg);
          } catch {
            // ignore non-json stdout noise
          }
        }
      });

      child.stderr.on("data", () => {
        // codex app-server emits config warnings to stderr; keep pipe drained
      });

      this.sendRpcRequest("initialize", {
        clientInfo: { name: "selftest-ui", version: "0.2.0" },
        capabilities: null,
      })
        .then(() => {
          this.sendRpcNotification("initialized");
          resolveInit();
        })
        .catch((err) => {
          rejectInit(err instanceof Error ? err : new Error(String(err)));
        });
    });

    return this.initializedPromise;
  }

  private sendRaw(payload: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("codex app-server process is not running");
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private sendRpcRequest(method: string, params: unknown): Promise<unknown> {
    const id = this.nextRpcId++;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pendingRpc.set(id, { resolve: resolvePromise, reject: rejectPromise });
      try {
        this.sendRaw({ id, method, params });
      } catch (err) {
        this.pendingRpc.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendRpcNotification(method: string, params?: unknown): void {
    if (params === undefined) {
      this.sendRaw({ method });
    } else {
      this.sendRaw({ method, params });
    }
  }

  private sendRpcResponse(id: string | number, result: unknown): void {
    this.sendRaw({ id, result });
  }

  private findSessionByThreadId(threadId: unknown): LiveCodexSession | undefined {
    if (typeof threadId !== "string") return undefined;
    const sid = this.threadToSession.get(threadId);
    return sid ? this.sessions.get(sid) : undefined;
  }

  private handleIncomingMessage(msg: Record<string, unknown>): void {
    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // 1. Response to one of our ClientRequests
    if (hasId && !hasMethod) {
      const idNum = Number(msg.id);
      const pending = this.pendingRpc.get(idNum);
      if (pending) {
        this.pendingRpc.delete(idNum);
        if (msg.error) {
          const errObj = msg.error as { message?: string };
          pending.reject(new Error(errObj.message || JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // 2. Server-initiated Request (Approval / UserInput)
    if (hasId && hasMethod) {
      this.handleServerRequest(
        msg.id as string | number,
        msg.method as string,
        (msg.params ?? {}) as Record<string, unknown>,
      );
      return;
    }

    // 3. Server Notification (Streaming deltas, item lifecycle, turn lifecycle)
    if (hasMethod) {
      this.handleServerNotification(
        msg.method as string,
        (msg.params ?? {}) as Record<string, unknown>,
      );
    }
  }

  private handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const session = this.findSessionByThreadId(params.threadId);
    if (!session) {
      // Safe fallback decline if unknown thread
      if (method.includes("Approval")) {
        this.sendRpcResponse(rpcId, { decision: "decline" });
      }
      return;
    }

    const approvalMode = session.launchConfig.approvalMode ?? "auto-safe";

    if (method === "item/commandExecution/requestApproval") {
      const command = typeof params.command === "string" ? params.command : "";
      const cwd = typeof params.cwd === "string" ? params.cwd : undefined;
      const reason = typeof params.reason === "string" ? params.reason : undefined;

      if (approvalMode === "auto-safe" && isAutoSafeCommand(command, this.workspaceRoot)) {
        this.sendRpcResponse(rpcId, { decision: "accept" });
        return;
      }

      session.pendingApprovals.push({
        rpcId,
        kind: "command",
        summary: command || "请求执行本机命令",
        command,
        cwd,
        reason,
        createdAt: new Date().toISOString(),
      });
      session.status = "waiting_approval";
      session.updatedAt = new Date().toISOString();
      this.persistSession(session);
      this.emitToSubscribers(session.sessionId, "session", session);
      return;
    }

    if (method === "item/fileChange/requestApproval") {
      const grantRoot =
        typeof params.grantRoot === "string" ? params.grantRoot : "";
      const reason = typeof params.reason === "string" ? params.reason : undefined;
      const files: string[] = [];
      if (grantRoot) files.push(grantRoot);
      const outsideWorkspace =
        files.length === 0 ||
        files.some((f) => !isPathInside(this.workspaceRoot, f));

      if (approvalMode === "auto-safe" && !outsideWorkspace) {
        this.sendRpcResponse(rpcId, { decision: "accept" });
        return;
      }

      session.pendingApprovals.push({
        rpcId,
        kind: "fileChange",
        summary: outsideWorkspace
          ? "警告：请求修改工作区（selftest/）之外的文件"
          : "请求写入工作区文件",
        reason,
        files,
        outsideWorkspace,
        createdAt: new Date().toISOString(),
      });
      session.status = "waiting_approval";
      session.updatedAt = new Date().toISOString();
      this.persistSession(session);
      this.emitToSubscribers(session.sessionId, "session", session);
      return;
    }

    // Other approval-like requests -> surface to user
    session.pendingApprovals.push({
      rpcId,
      kind: "permissions",
      summary: `Codex 请求权限或确认（${method}）`,
      reason: typeof params.reason === "string" ? params.reason : undefined,
      createdAt: new Date().toISOString(),
    });
    session.status = "waiting_approval";
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    this.emitToSubscribers(session.sessionId, "session", session);
  }

  private upsertTimelineItem(session: LiveCodexSession, item: TimelineItem): void {
    const idx = session.items.findIndex((x) => x.id === item.id);
    if (idx >= 0) {
      session.items[idx] = { ...session.items[idx], ...item };
    } else {
      session.items.push(item);
    }
  }

  // One app-server thread per launched task. "total" is a cumulative snapshot,
  // not a delta. Keep early notifications until the agent creates its round.
  private flushUsage(session: LiveCodexSession): void {
    const { linkedRunId, linkedRound } = session.disk;
    if (!session.tokenUsage || !linkedRunId || !linkedRound || !session.launchConfig.detailedTiming) return;
    if (session.items.some(i => i.type === "commandExecution" && i.status === "inProgress")) return;
    const runsDir = join(this.workspaceRoot, "runs");
    try {
      const run = loadRunFile(findRunDir(runsDir, linkedRunId));
      const round = run.rounds.find(r => r.round === linkedRound);
      // Never charge a pre-existing round.
      if (!round || !(Date.parse(round.startedAt) >= Date.parse(session.startedAt))) return;
      if (session.mode === "rerun" && linkedRunId !== session.launchConfig.rerunRunId) return;
      if (session.mode === "new" && linkedRound !== "R1") return;
      session.usageRound ??= linkedRound;
      if (linkedRound !== session.usageRound || round.metrics?.tokenUsage?.totalTokens === session.tokenUsage.totalTokens) return;
      updateRoundMetrics(runsDir, linkedRunId, linkedRound, { tokenUsage: session.tokenUsage });
    } catch {
      // Telemetry must not interrupt a turn. Retry on its next lifecycle event.
    }
  }

  private handleServerNotification(
    method: string,
    params: Record<string, unknown>,
  ): void {
    const session = this.findSessionByThreadId(params.threadId);
    if (!session) return;

    const now = new Date().toISOString();

    if (method === "thread/tokenUsage/updated" && session.launchConfig.detailedTiming) {
      const usage = TokenUsageSchema.safeParse((params.tokenUsage as { total?: unknown } | undefined)?.total);
      if (usage.success && usage.data.totalTokens >= (session.tokenUsage?.totalTokens ?? 0)) {
        session.tokenUsage = usage.data;
        this.flushUsage(session);
      }
      return;
    }

    if (method === "turn/started") {
      const turn = params.turn as { id?: string } | undefined;
      session.activeTurnId = turn?.id ?? session.activeTurnId;
      if (session.pendingApprovals.length === 0) {
        session.status = "running";
      }
      session.updatedAt = now;
      this.enrichSessionWithDiskState(session);
      this.persistSession(session);
      this.emitToSubscribers(session.sessionId, "session", session);
      return;
    }

    if (method === "turn/completed") {
      const turn = params.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
      session.activeTurnId = null;
      session.updatedAt = now;
      this.enrichSessionWithDiskState(session);

      this.flushUsage(session);
      if (turn?.status === "interrupted") {
        session.status = "interrupted";
      } else if (turn?.status === "failed") {
        session.status = "error";
        session.errorMessage = turn.error?.message ?? "Codex turn failed";
      } else if (session.disk.reportExists) {
        session.status = "completed";
      } else if (session.disk.charterExists && session.stage === "gate1") {
        session.status = "waiting_gate1";
      } else {
        session.status = "waiting_user";
      }

      this.persistSession(session);
      this.emitToSubscribers(session.sessionId, "session", session);
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const raw = params.item as Record<string, unknown> | undefined;
      if (!raw || typeof raw.id !== "string" || typeof raw.type !== "string") return;
      const done = method === "item/completed";

      if (raw.type === "agentMessage") {
        this.upsertTimelineItem(session, {
          id: raw.id,
          type: "agentMessage",
          status: done ? "completed" : "inProgress",
          timestamp: now,
          text: typeof raw.text === "string" ? raw.text : "",
        });
      } else if (raw.type === "commandExecution") {
        const exitCode = typeof raw.exitCode === "number" ? raw.exitCode : null;
        this.upsertTimelineItem(session, {
          id: raw.id,
          type: "commandExecution",
          status: done
            ? exitCode === 0 || exitCode === null
              ? "completed"
              : "failed"
            : "inProgress",
          timestamp: now,
          command: typeof raw.command === "string" ? raw.command : "",
          cwd: typeof raw.cwd === "string" ? raw.cwd : undefined,
          output:
            typeof raw.aggregatedOutput === "string"
              ? raw.aggregatedOutput
              : undefined,
          exitCode,
        });
      } else if (raw.type === "mcpToolCall") {
        this.upsertTimelineItem(session, {
          id: raw.id,
          type: "mcpToolCall",
          status: done
            ? raw.error
              ? "failed"
              : "completed"
            : "inProgress",
          timestamp: now,
          server: typeof raw.server === "string" ? raw.server : "",
          tool: typeof raw.tool === "string" ? raw.tool : "",
        });
      } else if (raw.type === "fileChange") {
        const changes = Array.isArray(raw.changes)
          ? (raw.changes as Array<{ path?: string }>)
              .map((c) => c.path)
              .filter((p): p is string => Boolean(p))
          : [];
        this.upsertTimelineItem(session, {
          id: raw.id,
          type: "fileChange",
          status: done ? "completed" : "inProgress",
          timestamp: now,
          files: changes,
        });
      } else if (raw.type === "reasoning") {
        const summary = Array.isArray(raw.summary)
          ? (raw.summary as string[]).join("\n")
          : "";
        if (summary) {
          this.upsertTimelineItem(session, {
            id: raw.id,
            type: "reasoning",
            status: done ? "completed" : "inProgress",
            timestamp: now,
            text: summary,
          });
        }
      }

      session.updatedAt = now;
      if (done) {
        this.enrichSessionWithDiskState(session);
        this.flushUsage(session);
        this.persistSession(session);
      }
      this.emitToSubscribers(session.sessionId, "session", session);
      return;
    }

    if (method === "item/agentMessage/delta") {
      const itemId = String(params.itemId ?? "");
      const delta = String(params.delta ?? "");
      if (!itemId || !delta) return;
      const existing = session.items.find((x) => x.id === itemId);
      if (existing) {
        existing.text = (existing.text ?? "") + delta;
      } else {
        session.items.push({
          id: itemId,
          type: "agentMessage",
          status: "inProgress",
          timestamp: now,
          text: delta,
        });
      }
      session.updatedAt = now;
      this.emitToSubscribers(session.sessionId, "delta", {
        sessionId: session.sessionId,
        itemId,
        kind: "agentMessage",
        delta,
      });
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const itemId = String(params.itemId ?? "");
      const delta = String(params.delta ?? "");
      if (!itemId || !delta) return;
      const existing = session.items.find((x) => x.id === itemId);
      if (existing) {
        existing.output = ((existing.output ?? "") + delta).slice(-12000);
      }
      this.emitToSubscribers(session.sessionId, "delta", {
        sessionId: session.sessionId,
        itemId,
        kind: "commandOutput",
        delta,
      });
      return;
    }

    if (method === "error") {
      const errObj = params.error as { message?: string } | undefined;
      const msgText =
        errObj?.message ??
        (typeof params.message === "string" ? params.message : "Unknown Codex error");
      session.items.push({
        id: `err-${Date.now()}`,
        type: "systemNote",
        status: "failed",
        timestamp: now,
        text: msgText,
      });
      session.errorMessage = msgText;
      session.updatedAt = now;
      this.persistSession(session);
      this.emitToSubscribers(session.sessionId, "session", session);
    }
  }

  private reviewConfig() {
    return loadConfig(this.cwd, {
      workspaceRoot: this.workspaceRoot,
      configPath: this.configPath,
    }).config;
  }

  public enrichSessionWithDiskState(session: LiveCodexSession): LiveCodexSession {
    const runsDir = join(this.workspaceRoot, "runs");
    let runDir: string | null = null;
    let runId = session.disk.linkedRunId || session.launchConfig.rerunRunId || null;

    if (runId && existsSync(runsDir)) {
      try {
        runDir = findRunDir(runsDir, runId);
      } catch {
        runDir = null;
      }
    }

    // Auto-discover newly created run directory started after session.startedAt
    if (!runId && session.mode === "new" && existsSync(runsDir)) {
      const startedMs = Date.parse(session.startedAt);
      let latestMatch: { dir: string; runId: string; mtime: number } | null = null;
      for (const entry of readdirSync(runsDir)) {
        const full = join(runsDir, entry);
        if (!statSync(full).isDirectory()) continue;
        const rj = join(full, "run.json");
        if (!existsSync(rj)) continue;
        try {
          const rf = loadRunFile(full);
          const lastRound = rf.rounds[rf.rounds.length - 1];
          const roundStartedMs = lastRound
            ? new Date(lastRound.startedAt).getTime()
            : statSync(rj).mtimeMs;
          if (lastRound?.round === "R1" && roundStartedMs >= startedMs) {
            if (!latestMatch || roundStartedMs > latestMatch.mtime) {
              latestMatch = { dir: full, runId: rf.runId, mtime: roundStartedMs };
            }
          }
        } catch {
          // ignore
        }
      }
      if (latestMatch) {
        runDir = latestMatch.dir;
        runId = latestMatch.runId;
      }
    }

    let linkedRound: string | null = null;
    let env = "";
    let charterExists = false;
    let charterMarkdown: string | null = null;
    let charterRevision: string | null = null;
    let charterChanges: string[] = [];
    let charterScope: SessionDiskSnapshot["charterScope"] = null;
    let approved = false;
    let reportExists = false;
    let reportFileName: string | null = null;
    let stepCount = 0;

    if (runDir) {
      try {
        const rf = loadRunFile(runDir);
        env = rf.env;
        // A rerun must create its own round, even when reusing charter.md.
        // Never silently move a running session to a different round.
        linkedRound = rf.rounds.find(round =>
          round.round !== session.previousRound &&
          Date.parse(round.startedAt) >= Date.parse(session.startedAt),
        )?.round ?? null;
      } catch {
        // run.json may be in the process of being written.
      }
    }

    if (runDir && linkedRound) {
      try {
        const charterPath = join(runDir, "charter.md");
        if (existsSync(charterPath)) {
          charterExists = true;
          charterMarkdown = readFileSync(charterPath, "utf8");
          try {
            const config = this.reviewConfig();
            const review = charterReview(runDir, linkedRound, config);
            if (charterMarkdown !== readFileSync(charterPath, "utf8")) throw new Error("清单已变更");
            const hosts = [config.env.frontend_base_url, config.env.api_base_url]
              .flatMap(url => url ? [new URL(url).host] : []);
            charterScope = {
              env: [...new Set([env, ...hosts])].join("、"), roles: review.roles, writes: review.writes,
            };
            charterRevision = review.revision;
            charterChanges = review.changes;
            approved = review.status === "current" && review.revision === session.confirmedCharterRevision;
          } catch {
            charterChanges = ["当前配置或清单无法核对，请检查后重新预览"];
          }
        }

        const rName = `report-${linkedRound}.md`;
        const rPath = join(runDir, rName);
        if (existsSync(rPath)) {
          reportExists = true;
          reportFileName = rName;
        }

        const stepLogPath = join(runDir, `step-log-${linkedRound}.jsonl`);
        if (existsSync(stepLogPath)) {
          stepCount = readStepLog(runDir, linkedRound).length;
        }
      } catch {
        // ignore
      }
    }

    session.disk = {
      linkedRunId: runId,
      linkedRound,
      charterExists,
      charterMarkdown,
      charterRevision,
      charterChanges,
      charterScope,
      reportExists,
      reportFileName,
      stepCount,
    };

    if (reportExists) {
      session.stage = "gate2";
    } else if (approved) {
      session.stage = "executing";
      if (session.status === "waiting_gate1") session.status = "waiting_user";
    } else if (charterExists) {
      session.stage = "gate1";
      if (session.status === "waiting_user") session.status = "waiting_gate1";
    } else if (runId) {
      session.stage = "charter";
    } else {
      session.stage = "preflight";
    }

    return session;
  }

  public listSessions(): LiveCodexSession[] {
    const all = Array.from(this.sessions.values()).map((s) =>
      this.enrichSessionWithDiskState(s),
    );
    return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  public getSession(sessionId: string): LiveCodexSession | null {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    return this.enrichSessionWithDiskState(s);
  }

  public async startSession(req: LaunchSessionRequest): Promise<LiveCodexSession> {
    await this.ensureProcess();

    const sessionId = `cs-${Date.now().toString(36)}-${randomBytes(2).toString("hex")}`;
    const now = new Date().toISOString();
    const promptText = buildSelftestLaunchPrompt(req);
    const previousRound = req.mode === "rerun" && req.rerunRunId
      ? loadRunFile(findRunDir(join(this.workspaceRoot, "runs"), req.rerunRunId)).rounds.at(-1)?.round
      : undefined;
    const title =
      req.title?.trim() ||
      (req.mode === "rerun" && req.rerunRunId
        ? `追加复测 · ${req.rerunRunId}`
        : req.prdPaths[0]
          ? `自测 · ${basename(req.prdPaths[0])}`
          : "新建自测任务");

    const session: LiveCodexSession = {
      sessionId,
      threadId: null,
      activeTurnId: null,
      title,
      mode: req.mode,
      status: "starting",
      stage: "preflight",
      startedAt: now,
      updatedAt: now,
      errorMessage: null,
      launchConfig: req,
      previousRound,
      promptText,
      items: [
        {
          id: `user-init-${Date.now()}`,
          type: "userMessage",
          status: "completed",
          timestamp: now,
          text: promptText,
        },
      ],
      pendingApprovals: [],
      disk: {
        linkedRunId: req.mode === "rerun" ? (req.rerunRunId ?? null) : null,
        linkedRound: null,
        charterExists: false,
        charterMarkdown: null,
        charterRevision: null,
        charterChanges: [],
        charterScope: null,
        reportExists: false,
        reportFileName: null,
        stepCount: 0,
      },
    };

    this.sessions.set(sessionId, session);
    this.persistSession(session);

    const threadRes = (await this.sendRpcRequest("thread/start", {
      cwd: this.cwd,
      model: req.model || null,
      approvalPolicy: "on-request",
      sandbox: "workspace-write",
      developerInstructions:
        "You are an independent QA / selftest engineer operating inside selftest-kit. NEVER modify business source files or existing unit tests. Write test artifacts only inside the configured selftest workspace directory. Never record a human review yourself. Wait for an explicit workbench approval of the current charter revision before execution. Follow-ups and command approvals are not charter approvals.",
    })) as { thread: { id: string } };

    session.threadId = threadRes.thread.id;
    this.threadToSession.set(session.threadId, sessionId);

    const input: Array<Record<string, unknown>> = [];
    const skillPath = resolveSelftestSkillPath();
    if (skillPath) {
      input.push({ type: "skill", name: "selftest", path: skillPath });
    }
    input.push({ type: "text", text: promptText, text_elements: [] });

    const turnRes = (await this.sendRpcRequest("turn/start", {
      threadId: session.threadId,
      cwd: this.cwd,
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [this.workspaceRoot],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      input,
    })) as { turn: { id: string } };

    session.activeTurnId = turnRes.turn.id;
    if (session.status === "starting" && session.pendingApprovals.length === 0) {
      session.status = "running";
    }
    session.updatedAt = new Date().toISOString();
    this.enrichSessionWithDiskState(session);
    this.persistSession(session);
    this.emitToSubscribers(sessionId, "session", session);

    return session;
  }

  public async sendMessage(
    sessionId: string,
    message: string | { runId: string; round: string; revision: string; by: string; note: string },
  ): Promise<LiveCodexSession> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (!session.threadId) throw new Error("Session has no active Codex thread");

    await this.ensureProcess();
    this.enrichSessionWithDiskState(session);
    const { linkedRunId, linkedRound, charterRevision } = session.disk;
    let text: string;
    if (typeof message !== "string") {
      if (session.stage !== "gate1" || session.status !== "waiting_gate1" ||
          !linkedRunId || !linkedRound || !charterRevision ||
          linkedRunId !== message.runId || linkedRound !== message.round || charterRevision !== message.revision) {
        throw new Error("清单版本或会话状态已变化，请重新预览后确认");
      }
      const runDir = findRunDir(join(this.workspaceRoot, "runs"), linkedRunId);
      if (loadRunFile(runDir).rounds.at(-1)?.round !== linkedRound) {
        throw new Error("本轮已结束，请核对最新轮次");
      }
      reviewRoundCommand({
        ...message, gate: "charter", cwd: this.cwd, workspaceRoot: this.workspaceRoot, configPath: this.configPath,
      });
      session.confirmedCharterRevision = charterRevision;
      if (this.enrichSessionWithDiskState(session).stage !== "executing") {
        throw new Error("清单确认后发生变化，请重新预览");
      }
      text = `工作台已确认 ${linkedRunId} ${linkedRound} 清单版本 ${charterRevision}。请仅按该版范围执行和取证，范围变化请停止并重新预览。生成报告后停在人工闸门 2。`;
    } else if (session.stage === "gate2") {
      text = `以下是本轮报告的补充意见，请留在人工闸门 2，不追加执行或代为审核。\n${message.trim()}`;
    } else if (session.stage !== "executing") {
      text = `以下是补充意见，仅用于预检或修订清单。请重新检查并预览 charter.md，停在人工闸门 1，禁止开始执行。\n${message.trim()}`;
    } else {
      text = message;
    }
    const now = new Date().toISOString();
    session.items.push({
      id: `user-${Date.now()}-${randomBytes(2).toString("hex")}`,
      type: "userMessage",
      status: "completed",
      timestamp: now,
      text: text.trim(),
    });
    session.status = "running";
    session.errorMessage = null;
    session.updatedAt = now;
    this.persistSession(session);
    this.emitToSubscribers(sessionId, "session", session);

    const turnRes = (await this.sendRpcRequest("turn/start", {
      threadId: session.threadId,
      cwd: this.cwd,
      approvalPolicy: "on-request",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [this.workspaceRoot],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      },
      input: [{ type: "text", text: text.trim(), text_elements: [] }],
    })) as { turn: { id: string } };

    session.activeTurnId = turnRes.turn.id;
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    this.emitToSubscribers(sessionId, "session", session);

    return session;
  }

  public respondApproval(
    sessionId: string,
    rpcId: string | number,
    decision: "accept" | "acceptForSession" | "decline",
  ): LiveCodexSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const idx = session.pendingApprovals.findIndex(
      (a) => String(a.rpcId) === String(rpcId),
    );
    if (idx < 0) {
      throw new Error(`Approval request not found: ${rpcId}`);
    }
    const [removed] = session.pendingApprovals.splice(idx, 1);
    this.sendRpcResponse(removed!.rpcId, { decision });

    session.items.push({
      id: `approval-${Date.now()}`,
      type: "systemNote",
      status: decision === "decline" ? "declined" : "completed",
      timestamp: new Date().toISOString(),
      text:
        decision === "decline"
          ? `已拒绝：${removed!.summary}`
          : decision === "acceptForSession"
            ? `已允许（本会话）：${removed!.summary}`
            : `已允许：${removed!.summary}`,
    });

    if (session.pendingApprovals.length === 0) {
      session.status = session.activeTurnId ? "running" : "waiting_user";
    }
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    this.emitToSubscribers(sessionId, "session", session);
    return session;
  }

  public async interruptSession(sessionId: string): Promise<LiveCodexSession> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (session.threadId && session.activeTurnId) {
      try {
        await this.sendRpcRequest("turn/interrupt", {
          threadId: session.threadId,
          turnId: session.activeTurnId,
        });
      } catch {
        // ignore if already finished
      }
    }
    session.status = "interrupted";
    session.activeTurnId = null;
    session.pendingApprovals = [];
    session.updatedAt = new Date().toISOString();
    this.persistSession(session);
    this.emitToSubscribers(sessionId, "session", session);
    return session;
  }

  public close(): void {
    if (this.proc && !this.proc.killed) {
      this.proc.kill("SIGTERM");
    }
    this.proc = null;
    this.initializedPromise = null;
  }
}

export function browseLocalDirectory(targetDir?: string, fallbackDir?: string): {
  currentPath: string;
  parentPath: string | null;
  entries: Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    ext: string;
  }>;
} {
  const base = resolve(targetDir?.trim() || fallbackDir || homedir());
  if (!existsSync(base)) {
    throw new Error(`目录不存在：${base}`);
  }
  const st = statSync(base);
  const currentPath = st.isDirectory() ? base : resolve(base, "..");
  const parentCandidate = resolve(currentPath, "..");
  const parentPath = parentCandidate !== currentPath ? parentCandidate : null;

  const IGNORED = new Set([".git", "node_modules", ".DS_Store", ".idea", "target", "dist"]);
  const entries: Array<{
    name: string;
    path: string;
    isDirectory: boolean;
    size: number;
    ext: string;
  }> = [];

  for (const name of readdirSync(currentPath)) {
    if (IGNORED.has(name) || name.startsWith(".")) continue;
    const full = join(currentPath, name);
    try {
      const est = statSync(full);
      entries.push({
        name,
        path: full,
        isDirectory: est.isDirectory(),
        size: est.isFile() ? est.size : 0,
        ext: est.isFile() ? extname(name).toLowerCase() : "",
      });
    } catch {
      // skip unreadable entries
    }
  }

  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return { currentPath, parentPath, entries };
}
