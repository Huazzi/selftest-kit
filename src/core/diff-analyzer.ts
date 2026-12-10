import { minimatch } from "minimatch";
import type { DiffFileEntry } from "./git.js";
import type { SelftestConfig } from "./schemas.js";

export type ChangeType =
  | "none"
  | "pure-backend"
  | "api-change"
  | "pure-frontend"
  | "fullstack";

export interface DispatchAnalysis {
  changeType: ChangeType;
  conservativeEscalation: boolean;
  escalationReasons: string[];
  escalationMatchedFiles: string[];
  defaultEntry: "none" | "unit-tests" | "api-tests" | "browser";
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
}

const TEST_FILE_GLOBS = [
  "src/test/**",
  "**/__tests__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "e2e/**",
];

const DB_HINT_GLOBS = [
  "**/entity/**",
  "**/model/**",
  "**/mapper/**",
  "**/repository/**",
  "**/dao/**",
  "**/*Mapper*.java",
  "**/*Mapper*.xml",
  "**/*Repository*.java",
  "**/migration/**",
  "**/*.sql",
];

function matchesAny(filePath: string, patterns: string[]): boolean {
  return patterns.some((pattern) =>
    minimatch(filePath, pattern, { dot: true, matchBase: true }),
  );
}

export function analyzeDiff(
  files: DiffFileEntry[],
  config: SelftestConfig,
): DispatchAnalysis {
  const backendFiles: string[] = [];
  const frontendFiles: string[] = [];
  const testFiles: string[] = [];
  const otherFiles: string[] = [];
  const escalationMatchedFiles: string[] = [];
  let dbHintMatched = false;

  for (const entry of files) {
    const p = entry.path;
    const displayPath =
      entry.role && entry.role !== "single" ? `${entry.role}:${p}` : p;

    if (matchesAny(p, TEST_FILE_GLOBS)) {
      testFiles.push(displayPath);
      continue;
    }

    if (entry.role === "backend") {
      backendFiles.push(displayPath);
      if (matchesAny(p, config.backend.escalation_globs)) {
        escalationMatchedFiles.push(displayPath);
      }
      if (matchesAny(p, DB_HINT_GLOBS)) {
        dbHintMatched = true;
      }
      continue;
    }

    if (entry.role === "frontend") {
      frontendFiles.push(displayPath);
      continue;
    }

    const isFrontend = matchesAny(p, config.backend.frontend_globs);
    const isBackend = matchesAny(p, config.backend.backend_globs);

    if (isFrontend && !p.endsWith(".java")) {
      frontendFiles.push(displayPath);
    } else if (isBackend) {
      backendFiles.push(displayPath);
      if (matchesAny(p, config.backend.escalation_globs)) {
        escalationMatchedFiles.push(displayPath);
      }
      if (matchesAny(p, DB_HINT_GLOBS)) {
        dbHintMatched = true;
      }
    } else {
      otherFiles.push(displayPath);
    }
  }

  const hasBackend = backendFiles.length > 0;
  const hasFrontend = frontendFiles.length > 0;

  if (!hasBackend && !hasFrontend) {
    return {
      changeType: "none",
      conservativeEscalation: false,
      escalationReasons: [],
      escalationMatchedFiles: [],
      defaultEntry: testFiles.length > 0 ? "unit-tests" : "none",
      recommendedCapabilities: {
        api: false,
        db: false,
        ui: false,
      },
      summary: {
        totalFiles: files.length,
        backendFiles,
        frontendFiles,
        testFiles,
        otherFiles,
      },
    };
  }

  if (hasBackend && hasFrontend) {
    return {
      changeType: "fullstack",
      conservativeEscalation: false,
      escalationReasons: [],
      escalationMatchedFiles,
      defaultEntry: "api-tests",
      recommendedCapabilities: {
        api: true,
        db: dbHintMatched || config.database.enabled,
        ui: true,
      },
      summary: {
        totalFiles: files.length,
        backendFiles,
        frontendFiles,
        testFiles,
        otherFiles,
      },
    };
  }

  if (hasFrontend && !hasBackend) {
    return {
      changeType: "pure-frontend",
      conservativeEscalation: false,
      escalationReasons: [],
      escalationMatchedFiles: [],
      defaultEntry: "browser",
      recommendedCapabilities: {
        api: false,
        db: false,
        ui: true,
      },
      summary: {
        totalFiles: files.length,
        backendFiles,
        frontendFiles,
        testFiles,
        otherFiles,
      },
    };
  }

  // Only backend changed — check conservative escalation rule
  const conservativeEscalation = escalationMatchedFiles.length > 0;
  const escalationReasons = conservativeEscalation
    ? [
        `Backend diff touched contract/permission/serialization files (${escalationMatchedFiles.length} file(s)); per v1.3 conservative escalation rule, cannot classify as pure-backend and must include at least one UI spot check.`,
      ]
    : [];

  return {
    changeType: conservativeEscalation ? "api-change" : "pure-backend",
    conservativeEscalation,
    escalationReasons,
    escalationMatchedFiles,
    defaultEntry: conservativeEscalation ? "api-tests" : "unit-tests",
    recommendedCapabilities: {
      api: true,
      db: dbHintMatched,
      ui: conservativeEscalation,
      ...(conservativeEscalation
        ? {
            uiSmokeReason:
              "Conservative escalation triggered by DTO/VO/Enum/Controller/Permission changes",
          }
        : {}),
    },
    summary: {
      totalFiles: files.length,
      backendFiles,
      frontendFiles,
      testFiles,
      otherFiles,
    },
  };
}
