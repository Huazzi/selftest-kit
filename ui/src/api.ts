export interface WorkspaceInfo {
  cwd: string;
  repoRoot: string;
  workspaceRoot: string;
  configPath: string;
  configExists: boolean;
  projectName: string;
}

export interface RepoProbeInfo {
  path: string;
  resolvedPath: string;
  exists: boolean;
  isGitRepo: boolean;
  branch: string | null;
}

export interface RoleConfig {
  state_file?: string;
  ego_profile_id?: string;
  verify_url?: string;
  expired_indicator?: string;
  token_storage_key?: string;
  token_header?: string;
  token_prefix?: string;
}

export interface SelftestConfigData {
  project: {
    name: string;
    workspace_root: string;
    repo_mode?: "none" | "single" | "multi";
    base_branch: string;
    repos?: {
      backend?: { path: string; base_branch?: string };
      frontend?: { path: string; base_branch?: string };
    };
  };
  env: {
    frontend_base_url?: string;
    api_base_url?: string;
    health_check_url?: string;
  };
  database: {
    enabled: boolean;
    mcp_server: string;
    source_id?: string;
    dbhub_config?: string;
    cleanup_table_order: string[];
  };
  browser: {
    enabled: boolean;
    driver: "agent-browser" | "playwright-mcp" | "ego-browser";
    mcp_server: string;
    auth_dir: string;
    e2e_output_dir: string;
    loading_mask_selectors: string[];
    playwright_mcp: {
      headless: boolean;
      isolated: boolean;
      browser: "chromium" | "chrome" | "msedge" | "firefox" | "webkit";
      viewport_size: string;
      storage_state?: string;
      output_dir?: string;
    };
    ego: {
      profile_id: string;
      server_name?: string;
    };
    roles: Record<string, RoleConfig>;
  };
  backend: {
    run_unit_tests?: boolean;
    test_cmd?: string;
    test_output_dir: string;
    openapi_url?: string;
    api_success_assertions?: string[];
    api_denied_assertions?: string[];
    backend_globs: string[];
    frontend_globs: string[];
    escalation_globs: string[];
  };
}

export interface ConfigResponse {
  configExists: boolean;
  configPath: string;
  workspaceRoot: string;
  config: SelftestConfigData;
  repoProbes: Record<string, RepoProbeInfo>;
  roleAuthStatus: Record<string, { exists: boolean; resolvedPath: string }>;
  dbhubHints: { mcpAliases: string[]; sourceIds: string[] };
}

export interface CheckItem {
  name: string;
  ok: boolean;
  warning?: boolean;
  detail: string;
}

export interface DoctorResponse {
  ok: boolean;
  packageVersion: string;
  checks: CheckItem[];
}

export interface PreflightResponse {
  ok: boolean;
  capabilities: string[];
  driver?: string;
  checks: CheckItem[];
}

type RoundRecommendation = "pass" | "conditional" | "block" | "pending" | "review";

type ReviewStatus = "unreviewed" | "current" | "stale";
export const reviewLabel: Record<ReviewStatus, string> = {
  unreviewed: "待复核", current: "已复核", stale: "需重新复核",
};

export interface Delivery {
  status: "draft" | "limited" | "verified" | "stale" | "legacy";
  label: string;
  revision: string;
  factsRevision: string;
  reportRevision: string;
  reason: string;
  reportReview: ReviewStatus;
  lastReview?: { by: string; note: string; at: string; revision: string };
  charter: { status: ReviewStatus; revision: string; changes: string[] };
}

interface RoundSummary {
  delivery: Delivery;
  recommendation: RoundRecommendation;
  failureCount: number;
  uncardedFailures: { caseId: string; assertionIds: string[]; observation: string }[];
  reviewNote?: string;
  defectCount: number;
  defectSummary: {
    total: number;
    complete: boolean;
    counts: Array<{ level: StructuredDefectItem["severity"]; count: number }>;
  };
  coreRiskCount: number;
  verifiedScope?: string;
  latestConclusion: string;
  latestConclusionDetail: string;
  executionStatus: string | null;
  previousConclusion: string | null;
}

export interface RunListItem extends RoundSummary {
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
}

export interface PhaseBucket {
  steps: number;
  failed: number;
  retries: number;
  durationSec: number;
}

export interface RoundAmendment {
  id: string;
  timestamp: string;
  conclusion: string;
  resolvedItems: string[];
  remainingRisks: string[];
  note: string;
  ref?: string;
}

export interface RunRound {
  round: string;
  commit: string;
  repoCommits?: Record<string, string>;
  startedAt: string;
  browserDriver?: string;
  status: "open" | "closed" | "cleaned";
  cleanup: { sqlFile: string | null; executedAt: string | null };
  metrics?: {
    browserDriver?: string;
    durationSec?: number;
    authFailures?: number;
    uiStepsTotal?: number;
    uiStepsFailed?: number;
    uiStepsRetries?: number;
    apiStepsTotal?: number;
    apiStepsFailed?: number;
    apiDurationSec?: number;
    phaseBreakdown?: {
      prep?: PhaseBucket;
      exec?: PhaseBucket;
      evidence?: PhaseBucket;
      recover?: PhaseBucket;
    };
    notes?: string;
  };
  amendments?: RoundAmendment[];
}

export interface RunRecord {
  round: string;
  table: string;
  id: string;
  case: string;
  createdBy: string;
  parent: string | null;
  marker: string | null;
}

export interface UnregisteredRecord {
  round: string;
  table: string;
  case: string;
  createdBy: string;
  reason: string;
  hint?: string;
}

export type NormalizedCaseStatus =
  | "pass"
  | "fail"
  | "partial"
  | "blocked"
  | "untested"
  | "pending"
  | "mixed"
  | "other";

export type CaseLayer = "unit" | "smoke" | "api" | "ui" | "vis" | "other";

export interface CoverageRow {
  caseId: string;
  layer: CaseLayer;
  result: string;
  normalizedStatus: NormalizedCaseStatus;
  expectationSource?: string;
  followUps?: Array<{ reason: string; owner: string; next: string; done: string }>;
  summary: string;
  evidenceLinks: Array<{ label: string; target: string }>;
  rawCells: string[];
}

export interface CoverageCounts {
  total: number;
  pass: number;
  fail: number;
  partial: number;
  blocked: number;
  untested: number;
  pending: number;
  mixed: number;
  other: number;
}

export interface ParsedTable {
  headers: string[];
  rows: string[][];
}

export interface ParsedDefectCard {
  id: string;
  severity: string | null;
  title: string;
  rawMarkdown: string;
  fields: Array<{ label: string; valueMarkdown: string }>;
  evidenceLinks: Array<{ label: string; target: string }>;
}

export interface ValidationSummaryRow {
  layer: string;
  summaryMarkdown: string;
  detailAnchor?: string;
}

export interface StructuredReport {
  hasStructuredFormat: boolean;
  isDualFile: boolean;
  statusBlockMarkdown: string | null;
  metaLineMarkdown: string | null;
  summaryProseMarkdown: string | null;
  crossRoundTable: ParsedTable | null;
  defects: ParsedDefectCard[];
  envIssuesMarkdown: string | null;
  pendingTable: ParsedTable | null;
  pendingProseMarkdown: string | null;
  validationRows: ValidationSummaryRow[];
  expectationStatusMarkdown: string | null;
  cleanupProseMarkdown: string | null;
  timingMarkdown: string | null;
  scopeNoteMarkdown: string | null;
}

export interface DetailsSection {
  id: string;
  heading: string;
  kind: "matrix" | "reconciliation" | "visual" | "process" | "verify" | "other";
  markdown: string;
}

export interface VisualComparisonItem {
  state: string;
  leftViewport: string;
  rightViewport: string;
  leftLabel: string;
  leftPath: string;
  rightLabel: string;
  rightPath: string;
}

export interface RoundAttachmentItem {
  name: string;
  relPath: string;
  kind: string;
  size: number;
}

export interface EvidenceFileItem {
  name: string;
  relPath: string;
  category: "image" | "api-json" | "db-json" | "json" | "log" | "other";
  size: number;
  referenced: boolean;
  casePrefix: string;
}

export interface EvidenceVerifyReport {
  ok: boolean;
  totalLocalLinks: number;
  validLinks: string[];
  missingLinks: Array<{ target: string; line: number; reason: string }>;
  emptyFiles: Array<{ target: string; line: number; reason: string }>;
  escapedPaths: Array<{ target: string; line: number; reason: string }>;
  sanitize: {
    scannedFiles: number;
    clean: boolean;
    findings: Array<{ file: string; line: number; rule: string; snippet: string }>;
  };
  warnings: string[];
}

interface AssertionEvidenceAction {
  caseId: string;
  assertionId?: string;
  text: string;
  reason: string;
  next: string;
}

export interface StructuredDefectItem {
  id: string;
  title: string;
  severity: "P0" | "P1" | "P2" | "P3";
  status: "open" | "fixed" | "reopened" | "not_retested" | "wontfix";
  side: "frontend" | "backend" | "fullstack" | "unknown";
  cases: string[];
  reqs: string[];
  dimensions: string[];
  impact: string;
  impactKind?: "outcome" | "interaction" | "presentation" | "advice";
  prdBasis: { ref: string; excerpt: string };
  repro: {
    preconditions: string;
    roles: string[];
    routes: string[];
    apis: string[];
    steps: string[];
    dataNote: string;
  };
  expected: string;
  actual: string;
  acceptance: string[];
  evidence: Array<{ label: string; path: string; kind: string }>;
  codeHints: { inspected: boolean; summary: string | null; files: string[] };
}

export interface ExportSafetyInfo {
  ok: boolean;
  issueCount: number;
  imageCount: number;
}

type DeliveryVersion = Pick<Delivery, "status" | "label" | "reportReview" | "revision">;

export function previewOnly(delivery: DeliveryVersion) {
  return delivery.reportReview !== "current" ||
    (delivery.status !== "verified" && delivery.status !== "limited");
}

export interface ExportPreviewResponse {
  delivery: DeliveryVersion;
  overview: {
    fileName: string;
    title: string;
    recommendation: RoundRecommendation;
    verdictHeadline: string;
    verdictReason: string;
    defectCount: number;
    coreRiskCount: number;
    pendingCount: number;
    verifiedScope?: string;
    imageCount: number;
    estimatedHtmlBytesDefects: number;
    estimatedHtmlBytesNone: number;
    textSummary: string;
    safety: ExportSafetyInfo;
    textSafety: ExportSafetyInfo;
  };
  bugs: {
    fileName: string;
    defectSource: "defects-json" | "report-md-legacy" | "none";
    allDefects: Array<Pick<StructuredDefectItem, "id" | "title" | "severity" | "side" | "status" | "cases" | "impactKind"> & { evidenceCount: number }>;
    includedIds: string[];
    evidenceCount: number;
    totalEvidenceInRound: number;
    filteredOutCount: number;
    estimatedZipBytes: number;
    safety: ExportSafetyInfo;
  };
}

export interface RunDetailResponse extends RoundSummary {
  title: string;
  runDir: string;
  runFile: {
    runId: string;
    slug?: string;
    branch: string;
    env: string;
    repos?: Array<{ role: string; path: string; branch: string; commit: string }>;
    rounds: RunRound[];
    records: RunRecord[];
    unregistered: UnregisteredRecord[];
  };
  activeRound: RunRound;
  charterMarkdown: string | null;
  reportFileName: string;
  reportMarkdown: string | null;
  detailsFileName: string | null;
  detailsMarkdown: string | null;
  detailsSections: DetailsSection[];
  structuredReport: StructuredReport;
  structuredDefects: StructuredDefectItem[];
  defectSource?: "defects-json" | "report-md-legacy" | "none";
  addendums: Array<{ fileName: string; content: string }>;
  coverageSource: "case-results-json" | "details-md" | "report-md" | "none";
  coverageRows: CoverageRow[];
  coreFollowUps: Array<{
    location: string;
    behavior: string;
    reason?: string;
    next?: string;
    defectId?: string;
  }>;
  reqCoverageText?: string;
  coverageCounts: CoverageCounts;
  visualComparisons: VisualComparisonItem[];
  externalResources: { filePath: string; data: Record<string, unknown> } | null;
  roundAttachments: RoundAttachmentItem[];
  evidenceVerify: EvidenceVerifyReport | null;
  assertionCoverage?: {
    supplements: AssertionEvidenceAction[];
    reviews: AssertionEvidenceAction[];
  };
  evidenceFiles: EvidenceFileItem[];
  cleanupFileName: string;
  cleanupSql: string | null;
  cleanupWarning?: string;
  roundRecords: RunRecord[];
  roundUnregistered: UnregisteredRecord[];
  compare: {
    rows: Array<{
      round: string;
      driver: string;
      commit: string;
      status: string;
      durationSec: number | null;
      prepDurationSec: number | null;
      uiStepsTotal: number | null;
      uiStepsFailed: number | null;
      uiStepsRetries: number | null;
      stepSuccessRate: string;
      authFailures: number | null;
      recordsCount: number;
      unregisteredCount: number;
      notes: string;
    }>;
    markdown: string;
  } | null;
}

export interface FsBrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  ext: string;
}

export interface FsBrowseResponse {
  currentPath: string;
  parentPath: string | null;
  entries: FsBrowseEntry[];
}

export interface AnalyzeDiffResponse {
  ok: boolean;
  error?: string;
  branch?: string;
  commit?: string;
  baseRef?: string;
  repos?: Array<{
    role: "single" | "backend" | "frontend";
    path: string;
    branch: string;
    commit: string;
    baseRef: string;
    changedCount: number;
  }>;
  analysis?: {
    changeType: string;
    conservativeEscalation: boolean;
    escalationReasons: string[];
    defaultEntry: string;
    recommendedCapabilities: {
      api: boolean;
      db: boolean;
      ui: boolean;
      uiSmokeReason?: string;
    };
    summary: {
      totalFiles: number;
      backendFiles: string[];
      frontendFiles: string[];
      testFiles: string[];
      otherFiles: string[];
    };
  };
}

export interface CodexStatusInfo {
  available: boolean;
  version: string | null;
  codexPath: string | null;
  skillPath: string | null;
}

export interface LaunchSessionRequest {
  title?: string;
  mode: "new" | "rerun";
  rerunRunId?: string;
  reuseCharter?: boolean;
  prdPaths: string[];
  prdNotes: string;
  capabilities: string[];
  driverOverride?: string;
  approvalMode?: "auto-safe" | "on-request";
  model?: string;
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

export interface LiveCodexSession {
  sessionId: string;
  threadId: string | null;
  activeTurnId: string | null;
  title: string;
  mode: "new" | "rerun";
  status:
    | "starting"
    | "running"
    | "waiting_approval"
    | "waiting_gate1"
    | "waiting_user"
    | "completed"
    | "interrupted"
    | "error";
  stage: "preflight" | "charter" | "gate1" | "executing" | "reporting" | "gate2";
  startedAt: string;
  updatedAt: string;
  errorMessage: string | null;
  launchConfig: LaunchSessionRequest;
  promptText: string;
  items: TimelineItem[];
  pendingApprovals: PendingApprovalItem[];
  disk: {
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
  };
}

async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { ok?: boolean; error?: string; issues?: Array<{ path: string; message: string }> };
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`) as Error & {
      issues?: Array<{ path: string; message: string }>;
    };
    err.issues = data.issues;
    throw err;
  }
  return data;
}

export const api = {
  getWorkspace: () => apiFetch<WorkspaceInfo>("/api/workspace"),
  getConfig: () => apiFetch<ConfigResponse>("/api/config"),
  saveConfig: (config: SelftestConfigData) =>
    apiFetch<{ ok: true; configPath: string; config: SelftestConfigData }>(
      "/api/config",
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      },
    ),
  probeRepo: (path: string) =>
    apiFetch<RepoProbeInfo>("/api/probe-repo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    }),
  runDoctor: () => apiFetch<DoctorResponse>("/api/doctor"),
  runPreflight: (payload: {
    capabilities: string[];
    roles?: string[];
    driver?: string;
    skipHttp?: boolean;
  }) =>
    apiFetch<PreflightResponse>("/api/preflight", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  listRuns: () => apiFetch<{ runs: RunListItem[] }>("/api/runs"),
  getRunDetail: (runId: string, round?: string) =>
    apiFetch<RunDetailResponse>(
      `/api/runs/${encodeURIComponent(runId)}${
        round ? `?round=${encodeURIComponent(round)}` : ""
      }`,
    ),
  reviewReport: (runId: string, round: string, revision: string, by: string, note: string) =>
    apiFetch<{ ok: true; delivery: Delivery }>(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/review`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ gate: "report", revision, by, note }),
      },
    ),
  runFileUrl: (runId: string, relPath: string) =>
    `/api/runs/${encodeURIComponent(runId)}/file?path=${encodeURIComponent(
      relPath,
    )}`,
  markCleaned: (runId: string, round: string) =>
    apiFetch<{ ok: true; status: string; executedAt: string }>(
      `/api/runs/${encodeURIComponent(runId)}/mark-cleaned`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ round }),
      },
    ),
  browseFs: (path?: string) =>
    apiFetch<FsBrowseResponse>(
      `/api/fs/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`,
    ),
  analyzeDiff: () => apiFetch<AnalyzeDiffResponse>("/api/analyze"),
  getCodexStatus: () => apiFetch<CodexStatusInfo>("/api/codex/status"),
  previewPrompt: (req: LaunchSessionRequest) =>
    apiFetch<{ prompt: string }>("/api/codex/preview-prompt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }),
  listCodexSessions: () =>
    apiFetch<{ sessions: LiveCodexSession[] }>("/api/codex/sessions"),
  startCodexSession: (req: LaunchSessionRequest) =>
    apiFetch<{ ok: true; session: LiveCodexSession }>("/api/codex/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(req),
    }),
  getCodexSession: (sessionId: string) =>
    apiFetch<{ session: LiveCodexSession }>(
      `/api/codex/sessions/${encodeURIComponent(sessionId)}`,
    ),
  sendCodexMessage: (sessionId: string, text: string) =>
    apiFetch<{ ok: true; session: LiveCodexSession }>(
      `/api/codex/sessions/${encodeURIComponent(sessionId)}/message`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text }),
      },
    ),
  confirmCodexCharter: (
    sessionId: string,
    approval: { runId: string; round: string; revision: string; by: string; note: string },
  ) =>
    apiFetch<{ ok: true; session: LiveCodexSession }>(
      `/api/codex/sessions/${encodeURIComponent(sessionId)}/confirm-charter`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(approval),
      },
    ),
  respondCodexApproval: (
    sessionId: string,
    rpcId: string | number,
    decision: "accept" | "acceptForSession" | "decline",
  ) =>
    apiFetch<{ ok: true; session: LiveCodexSession }>(
      `/api/codex/sessions/${encodeURIComponent(sessionId)}/approve`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rpcId, decision }),
      },
    ),
  interruptCodexSession: (sessionId: string) =>
    apiFetch<{ ok: true; session: LiveCodexSession }>(
      `/api/codex/sessions/${encodeURIComponent(sessionId)}/interrupt`,
      { method: "POST" },
    ),
  codexEventsUrl: (sessionId: string) =>
    `/api/codex/sessions/${encodeURIComponent(sessionId)}/events`,
  getExportPreview: (runId: string, round: string) =>
    apiFetch<ExportPreviewResponse>(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/export/preview`,
    ),
  getOverviewText: (runId: string, round: string, revision: string) =>
    apiFetch<{ ok: true; textSummary: string }>(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/export/overview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "text", revision }),
      },
    ),
  previewBugsExport: (
    runId: string,
    round: string,
    payload: { bugIds: string[]; layout?: "flat" | "split"; revision: string },
  ) =>
    apiFetch<{
      ok: true;
      fileName: string;
      includedCount: number;
      evidenceCount: number;
      totalEvidenceInRound: number;
      filteredOutCount: number;
      estimatedZipBytes: number;
      safety: ExportSafetyInfo;
    }>(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/export/bugs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, dryRun: true }),
      },
    ),
  async downloadOverviewHtml(
    runId: string,
    round: string,
    images: "defects" | "none",
    fallbackFileName: string,
    revision: string,
  ): Promise<void> {
    const res = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/export/overview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ format: "html", images, revision }),
      },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `导出失败 (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fallbackFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  async downloadBugsZip(
    runId: string,
    round: string,
    payload: { bugIds: string[]; layout?: "flat" | "split"; revision: string },
    fallbackFileName: string,
  ): Promise<void> {
    const res = await fetch(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/export/bugs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...payload, dryRun: false }),
      },
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(err.error || `导出失败 (${res.status})`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fallbackFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },
  getLocalFixPrompt: (runId: string, round: string, bugId: string) =>
    apiFetch<{ ok: true; prompt: string }>(
      `/api/runs/${encodeURIComponent(runId)}/rounds/${encodeURIComponent(round)}/local-fix-prompt`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bugId }),
      },
    ),
};
