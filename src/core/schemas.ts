import { z } from "zod";

export const BrowserDriverSchema = z.enum([
  "agent-browser",
  "playwright-mcp",
  "ego-browser",
]);
export type BrowserDriver = z.infer<typeof BrowserDriverSchema>;

export const PlaywrightBrowserEngineSchema = z.enum([
  "chromium",
  "chrome",
  "msedge",
  "firefox",
  "webkit",
]);
export type PlaywrightBrowserEngine = z.infer<
  typeof PlaywrightBrowserEngineSchema
>;

export const ViewportSizeSchema = z
  .string()
  .regex(/^\d+x\d+$/, "viewport_size must match <width>x<height>, e.g. 1280x800");

export const RoleConfigSchema = z.object({
  account_alias: z.string().trim().min(1).optional(),
  data_scopes: z.array(z.string().trim().min(1)).optional(),
  state_file: z.string().min(1).optional(),
  ego_profile_id: z.string().optional(),
  verify_url: z.string().optional(),
  expired_indicator: z.string().optional(),
  token_storage_key: z.string().min(1).optional(),
  token_header: z.string().min(1).optional(),
  token_prefix: z.string().optional(),
});

export const RepoTargetSchema = z.object({
  path: z.string().min(1),
  base_branch: z.string().min(1).optional(),
});
export type RepoTarget = z.infer<typeof RepoTargetSchema>;

export const RepoModeSchema = z.enum(["none", "single", "multi"]);
export type RepoMode = z.infer<typeof RepoModeSchema>;

export const PrdFingerprintSchema = z.object({
  path: z.string().min(1),
  sha256: z.string().min(1),
});
export type PrdFingerprint = z.infer<typeof PrdFingerprintSchema>;

export const ConfigSchema = z.object({
  execution: z.object({
    assets: z.object({ enabled: z.boolean().default(false), capture: z.boolean().default(false) }).optional(),
    metrics: z.object({ detailed_timing: z.boolean().optional() }).optional(),
  }).optional(),
  project: z.object({
    name: z.string().min(1),
    workspace_root: z.string().min(1).default("./selftest"),
    repo_mode: RepoModeSchema.optional(),
    base_branch: z.string().min(1).default("origin/main"),
    repos: z
      .object({
        backend: RepoTargetSchema.optional(),
        frontend: RepoTargetSchema.optional(),
      })
      .optional(),
  }),
  env: z
    .object({
      frontend_base_url: z.string().url().optional(),
      api_base_url: z.string().url().optional(),
      health_check_url: z.string().url().optional(),
    })
    .default({}),
  backend: z
    .object({
      run_unit_tests: z.boolean().default(false),
      test_cmd: z.string().optional(),
      test_output_dir: z.string().default("src/test/java"),
      openapi_url: z.string().url().optional(),
      api_success_assertions: z.array(z.string().min(1)).default([]),
      api_denied_assertions: z
        .array(z.string().min(1))
        .default(["success=false", "data#empty"]),
      backend_globs: z
        .array(z.string().min(1))
        .default(["**/*.java", "**/pom.xml", "**/build.gradle*", "src/main/**"]),
      frontend_globs: z
        .array(z.string().min(1))
        .default([
          "**/*.tsx",
          "**/*.jsx",
          "**/*.vue",
          "**/*.ts",
          "**/*.js",
          "**/*.css",
          "**/*.scss",
          "**/*.html",
        ]),
      escalation_globs: z
        .array(z.string().min(1))
        .default([
          "**/dto/**",
          "**/vo/**",
          "**/enums/**",
          "**/*DTO*.java",
          "**/*VO*.java",
          "**/*Enum*.java",
          "**/*Controller.java",
          "**/*Permission*.java",
          "**/security/**",
        ]),
    })
    .default({}),
  database: z
    .object({
      enabled: z.boolean().default(false),
      mcp_server: z.string().min(1).default("dbhub"),
      source_id: z.string().optional(),
      dbhub_config: z.string().optional(),
      cleanup_table_order: z.array(z.string().min(1)).default([]),
    })
    .default({}),
  browser: z
    .object({
      enabled: z.boolean().default(false),
      driver: BrowserDriverSchema.default("agent-browser"),
      mcp_server: z.string().min(1).default("playwright"),
      auth_dir: z.string().default("./selftest/auth"),
      e2e_output_dir: z.string().default("./selftest/e2e"),
      loading_mask_selectors: z.array(z.string().min(1)).default([]),
      playwright_mcp: z
        .object({
          headless: z.boolean().default(true),
          isolated: z.boolean().default(true),
          browser: PlaywrightBrowserEngineSchema.default("chromium"),
          viewport_size: ViewportSizeSchema.default("1280x800"),
          storage_state: z.string().min(1).optional(),
          output_dir: z.string().min(1).optional(),
        })
        .default({}),
      ego: z
        .object({
          profile_id: z.string().default(""),
          server_name: z.string().optional(),
        })
        .default({}),
      roles: z.record(z.string(), RoleConfigSchema).default({}),
    })
    .default({}),
}).superRefine((cfg, ctx) => {
  if (
    cfg.project.repo_mode === "none" &&
    (cfg.project.repos?.backend || cfg.project.repos?.frontend)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["project", "repos"],
      message:
        'project.repo_mode is "none" (pure black-box mode), so project.repos must not be configured.',
    });
  }
});

export type SelftestConfig = z.infer<typeof ConfigSchema>;

export const RoundStatusSchema = z.enum(["open", "closed", "cleaned"]);
export type RoundStatus = z.infer<typeof RoundStatusSchema>;

export const StepPhaseSchema = z.enum(["prep", "exec", "evidence", "recover"]);
export type StepPhase = z.infer<typeof StepPhaseSchema>;

export const StepKindSchema = z.enum(["ui", "api", "cmd"]);
export type StepKind = z.infer<typeof StepKindSchema>;

export const ActivityCategorySchema = z.enum(["plan", "data", "db", "env", "analysis", "report", "external"]);
export const StepCategorySchema = z.enum([...ActivityCategorySchema.options, "ui", "api", "evidence"]);
export type StepCategory = z.infer<typeof StepCategorySchema>;

export const StepLogEntrySchema = z.object({
  ts: z.string().min(1),
  round: z.string().regex(/^R[1-9]\d*$/),
  phase: StepPhaseSchema,
  kind: StepKindSchema.optional(),
  roles: z.array(z.string().min(1)).optional(),
  worker: z.string().optional(),
  group: z.string().optional(),
  case: z.string().optional(),
  category: StepCategorySchema.optional(),
  outputBytes: z.number().int().nonnegative().optional(),
  pageCapture: z.object({ role: z.string(), file: z.string() }).optional(),
  archive: z.object({
    actionId: z.string(), role: z.string(), sequenceStep: z.number().int().positive().optional(),
    scope: z.enum(["new", "request", "since", "history"]),
    missing: z.number().int().nonnegative(),
    pendingIds: z.array(z.string()).optional(),
    reason: z.enum(["timeout", "no-baseline", "action-failed", "capture-failed"]).optional(),
    proofs: z.array(z.object({ id: z.string(), bodyStatus: z.string(), file: z.string().optional() })),
  }).optional(),
  operationId: z.string().min(1).optional(),
  event: z.enum(["begin", "end"]).optional(),
  driver: BrowserDriverSchema.optional(),
  action: z.string().min(1),
  ok: z.boolean(),
  exitCode: z.number().int().optional(),
  durationMs: z.number().nonnegative(),
  retry: z.boolean().default(false),
  note: z.string().optional(),
});
export type StepLogEntry = z.infer<typeof StepLogEntrySchema>;

export const PhaseMetricBucketSchema = z.object({
  steps: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative(),
  durationSec: z.number().nonnegative(),
});
export type PhaseMetricBucket = z.infer<typeof PhaseMetricBucketSchema>;

const seconds = z.number().nonnegative();
const GapEndpointSchema = z.object({
  step: z.number().int().positive(), command: z.string(), case: z.string().optional(),
});
const GapTotalSchema = z.object({ count: z.number().int().nonnegative(), seconds });
const TimingWindowSchema = z.object({
  wallSec: seconds,
  netSec: seconds,
  categorySec: z.record(seconds),
  unaccountedSec: seconds,
  gapStats: z.object({
    under5: GapTotalSchema, from5To30: GapTotalSchema, atLeast30: GapTotalSchema,
    sameCaseUi: GapTotalSchema,
  }).optional(),
  longestGaps: z.array(z.object({
    from: z.string(), to: z.string(), seconds,
    left: GapEndpointSchema.optional(), right: GapEndpointSchema.optional(),
  })),
});

export const TokenUsageSchema = z.object({
  totalTokens: z.number().int().nonnegative(),
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
});

export const RoundMetricsSchema = z.object({
  tokenUsage: TokenUsageSchema.optional(),
  timing: z.object({
    boundary: z.enum(["start", "resume"]).optional(),
    before: TimingWindowSchema.optional(),
    after: TimingWindowSchema.optional(),
    interSegmentWaitSec: seconds.optional(),
    reportStageSec: seconds.optional(),
    unfinished: z.number().int().nonnegative(),
    outputBytes: z.number().int().nonnegative().optional(),
    largestOutputs: z.array(z.object({ command: z.string(), bytes: z.number(), ts: z.string() })),
  }).optional(),
  timeline: z.object({
    firstStart: z.string(),
    lastEnd: z.string(),
    spanSec: z.number().nonnegative(),
    recordedSec: z.number().nonnegative(),
    unaccountedSec: z.number().nonnegative(),
    gapsOver120Count: z.number().int().nonnegative(),
    gapsOver120Sec: z.number().nonnegative(),
    longestGaps: z.array(z.object({ from: z.string(), to: z.string(), seconds: z.number() })),
    activitySec: z.record(z.number().nonnegative()),
  }).optional(),
  browserDriver: BrowserDriverSchema.optional(),
  durationSec: z.number().nonnegative().optional(),
  authFailures: z.number().int().nonnegative().optional(),
  uiStepsTotal: z.number().int().nonnegative().optional(),
  uiStepsFailed: z.number().int().nonnegative().optional(),
  uiStepsRetries: z.number().int().nonnegative().optional(),
  apiStepsTotal: z.number().int().nonnegative().optional(),
  apiStepsFailed: z.number().int().nonnegative().optional(),
  apiDurationSec: z.number().nonnegative().optional(),
  phaseBreakdown: z
    .object({
      prep: PhaseMetricBucketSchema.optional(),
      exec: PhaseMetricBucketSchema.optional(),
      evidence: PhaseMetricBucketSchema.optional(),
      recover: PhaseMetricBucketSchema.optional(),
    })
    .optional(),
  notes: z.string().optional(),
});
export type RoundMetrics = z.infer<typeof RoundMetricsSchema>;

export const RoundAmendmentSchema = z.object({
  id: z.string().min(1),
  timestamp: z.string().min(1),
  conclusion: z.string().min(1),
  resolvedItems: z.array(z.string().min(1)).default([]),
  remainingRisks: z.array(z.string().min(1)).default([]),
  note: z.string().min(1),
  ref: z.string().optional(),
});
export type RoundAmendment = z.infer<typeof RoundAmendmentSchema>;

export const RepoSnapshotSchema = z.object({
  role: z.enum(["backend", "frontend"]),
  path: z.string().min(1),
  branch: z.string().min(1),
  commit: z.string().min(1),
});
export type RepoSnapshot = z.infer<typeof RepoSnapshotSchema>;

export const RoundVerdictSchema = z.object({
  recommendation: z.enum(["pass", "conditional", "block"]),
  headline: z.string().min(1),
  reasons: z.array(z.string().min(1)).default([]),
});
export type RoundVerdict = z.infer<typeof RoundVerdictSchema>;

export const RunRoundSchema = z.object({
  round: z.string().regex(/^R[1-9]\d*$/, "Round must match R1, R2, ..."),
  commit: z.string().default("unknown"),
  repoCommits: z.record(z.string(), z.string()).optional(),
  targetRef: z.string().optional(),
  deployedVersion: z.string().optional(),
  startedAt: z.string().min(1),
  browserDriver: BrowserDriverSchema.optional(),
  status: RoundStatusSchema.default("open"),
  deliveryTiming: z.boolean().optional(),
  verdict: RoundVerdictSchema.optional(),
  cleanup: z
    .object({
      sqlFile: z.string().nullable().default(null),
      executedAt: z.string().nullable().default(null),
    })
    .default({ sqlFile: null, executedAt: null }),
  prdFingerprints: z.array(PrdFingerprintSchema).optional(),
  metrics: RoundMetricsSchema.optional(),
  amendments: z.array(RoundAmendmentSchema).default([]),
});
export type RunRound = z.infer<typeof RunRoundSchema>;

export const RunRecordSchema = z.object({
  round: z.string().regex(/^R[1-9]\d*$/),
  table: z.string().min(1),
  id: z.string().min(1),
  case: z.string().min(1),
  createdBy: z.string().min(1),
  parent: z.string().nullable().default(null),
  marker: z.string().nullable().default(null),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const UnregisteredRecordSchema = z.object({
  round: z.string().regex(/^R[1-9]\d*$/),
  table: z.string().min(1),
  case: z.string().min(1),
  createdBy: z.string().min(1),
  reason: z.string().min(1),
  hint: z.string().optional(),
  write: z.object({
    startedAt: z.string(),
    registeredId: z.string().optional(),
    requestIds: z.array(z.string()).optional(),
  }).optional(),
  resolution: z.object({ at: z.string(), reason: z.string().trim().min(1) }).optional(),
});
export type UnregisteredRecord = z.infer<typeof UnregisteredRecordSchema>;

export const RunFileSchema = z.object({
  runId: z.string().regex(/^\d{6}[a-z]{4}$/, "runId must match <yyMMdd><4 lowercase letters>"),
  slug: z.string().min(1).optional(),
  branch: z.string().min(1),
  repos: z.array(RepoSnapshotSchema).optional(),
  env: z.string().min(1),
  rounds: z.array(RunRoundSchema).min(1),
  ledgerChanges: z.array(z.object({
    at: z.string(), reason: z.string().trim().min(1),
    before: RunRecordSchema, after: RunRecordSchema.nullable(),
  })).optional(),
  records: z.array(RunRecordSchema).default([]),
  unregistered: z.array(UnregisteredRecordSchema).default([]),
});
export type RunFile = z.infer<typeof RunFileSchema>;

export const ExpectationStatusSchema = z.enum([
  "proposed",
  "confirmed",
  "needs_review",
  "retired",
]);
export type ExpectationStatus = z.infer<typeof ExpectationStatusSchema>;

export const ExpectationItemSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  status: ExpectationStatusSchema,
  source: z.string().min(1),
  confirmed_by: z.string().nullable().optional(),
  confirmed_at: z.string().nullable().optional(),
  scope: z.object({
    layers: z.array(z.enum(["api", "db", "ui"])).min(1),
    api: z.string().optional(),
    page: z.string().optional(),
    roles: z.array(z.string()).default([]),
  }),
  precondition: z.string().optional(),
  snapshot_before: z
    .array(
      z.object({
        table: z.string().min(1),
        fields: z.array(z.string().min(1)).min(1),
      }),
    )
    .optional(),
  assertions: z
    .array(
      z.object({
        layer: z.enum(["api", "db", "ui"]),
        expect: z.string().min(1),
      }),
    )
    .min(1),
  agent_explore: z.array(z.string()).optional(),
  invalidate_on: z
    .object({
      paths: z.array(z.string().min(1)).default([]),
      requirement_version: z.string().optional(),
      prd_sources: z.array(PrdFingerprintSchema).default([]),
    })
    .default({ paths: [], prd_sources: [] }),
  last_verified: z
    .object({
      run: z.string().min(1),
      round: z.string().min(1),
      result: z
        .enum(["pass", "fail", "deviated"])
        .transform((v) => (v === "deviated" ? "fail" : v)),
    })
    .optional(),
});

export type ExpectationItem = z.infer<typeof ExpectationItemSchema>;

export const ExpectationFileSchema = z.array(ExpectationItemSchema);
