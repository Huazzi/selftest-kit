import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";

export interface BuildEnvCheckItem {
  name: string;
  ok: boolean;
  warning?: boolean;
  detail: string;
}

function expandPathVars(rawPath: string, projectDir: string): string {
  const home = homedir();
  let expanded = rawPath.trim().replace(/^["']|["']$/g, "");
  expanded = expanded.replaceAll("$USER_HOME$", home);
  expanded = expanded.replaceAll("${USER_HOME}", home);
  expanded = expanded.replaceAll("$HOME", home);
  expanded = expanded.replaceAll("${HOME}", home);
  expanded = expanded.replaceAll("$PROJECT_DIR$", projectDir);
  expanded = expanded.replaceAll("${PROJECT_DIR}", projectDir);
  if (expanded === "~") return home;
  if (expanded.startsWith("~/")) return join(home, expanded.slice(2));
  return isAbsolute(expanded) ? normalize(expanded) : resolve(projectDir, expanded);
}

function hasBinary(cmd: string): boolean {
  const lookup = process.platform === "win32" ? "where" : "which";
  try {
    execFileSync(lookup, [cmd], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Extracts `userSettingsFile` from IDEA `.idea/workspace.xml` without reading any credentials.
 */
export function extractIdeaMavenSettingsPath(backendRepoPath: string): string | null {
  const workspaceXml = join(backendRepoPath, ".idea", "workspace.xml");
  if (!existsSync(workspaceXml)) return null;

  const xml = readFileSync(workspaceXml, "utf8");
  // Matches: <option name="userSettingsFile" value="$USER_HOME$/.m2/settings-cx.xml" />
  // or:      userSettingsFile="$USER_HOME$/.m2/settings-cx.xml"
  const optMatch = xml.match(
    /<option[^>]*name=["']userSettingsFile["'][^>]*value=["']([^"']+)["']/i,
  );
  if (optMatch?.[1]) {
    return expandPathVars(optMatch[1], backendRepoPath);
  }
  const attrMatch = xml.match(/userSettingsFile=["']([^"']+)["']/i);
  if (attrMatch?.[1]) {
    return expandPathVars(attrMatch[1], backendRepoPath);
  }
  return null;
}

/**
 * Checks whether pom.xml sets `<skipTests>true</skipTests>` or `<maven.test.skip>true</maven.test.skip>`.
 */
export function detectPomSkipTests(backendRepoPath: string): {
  skipTestsTrue: boolean;
  mavenTestSkipTrue: boolean;
} {
  const pomPath = join(backendRepoPath, "pom.xml");
  if (!existsSync(pomPath)) {
    return { skipTestsTrue: false, mavenTestSkipTrue: false };
  }
  const pom = readFileSync(pomPath, "utf8");
  return {
    skipTestsTrue: /<skipTests>\s*true\s*<\/skipTests>/i.test(pom),
    mavenTestSkipTrue: /<maven\.test\.skip>\s*true\s*<\/maven\.test\.skip>/i.test(
      pom,
    ),
  };
}

export function extractTestCmdSettingsPath(
  testCmd: string,
  backendRepoPath: string,
): string | null {
  const m = testCmd.match(/(?:^|\s)(?:-s|--settings)(?:\s+|=)(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  if (!raw) return null;
  return expandPathVars(raw, backendRepoPath);
}

export function extractTestCmdJavaHome(
  testCmd: string,
  backendRepoPath: string,
): string | null {
  const m = testCmd.match(/(?:^|\s)JAVA_HOME=(?:"([^"]+)"|'([^']+)'|(\S+))/);
  const raw = m?.[1] ?? m?.[2] ?? m?.[3];
  if (!raw) return null;
  return expandPathVars(raw, backendRepoPath);
}

export function inspectBackendBuildEnv(params: {
  backendRepoPath: string;
  testCmd?: string;
  hasMvnOverride?: boolean;
}): BuildEnvCheckItem[] {
  const checks: BuildEnvCheckItem[] = [];
  const { backendRepoPath, testCmd } = params;

  if (!existsSync(backendRepoPath)) {
    return checks;
  }

  const pomExists = existsSync(join(backendRepoPath, "pom.xml"));
  const usesMaven = Boolean(testCmd && /\bmvn\b/.test(testCmd)) || pomExists;
  if (!usesMaven && !testCmd) {
    return checks;
  }

  // 1. Check explicit JAVA_HOME in test_cmd if specified
  if (testCmd) {
    const javaHome = extractTestCmdJavaHome(testCmd, backendRepoPath);
    if (javaHome) {
      const ok = existsSync(javaHome);
      checks.push({
        name: "build.java_home",
        ok,
        detail: ok
          ? `Configured JAVA_HOME exists (${javaHome})`
          : `Configured JAVA_HOME in backend.test_cmd does not exist: ${javaHome}`,
      });
    }
  }

  if (!usesMaven) {
    return checks;
  }

  // 2. Check mvn binary availability
  const hasMvn =
    params.hasMvnOverride !== undefined
      ? params.hasMvnOverride
      : hasBinary("mvn");
  checks.push({
    name: "build.maven_binary",
    ok: hasMvn,
    detail: hasMvn
      ? "Maven (mvn) found in PATH"
      : "Maven (mvn) not found in PATH; install Maven or configure PATH in backend.test_cmd",
  });

  // 3. Check explicit -s / --settings path if present in test_cmd
  const cmdSettingsPath = testCmd
    ? extractTestCmdSettingsPath(testCmd, backendRepoPath)
    : null;
  if (cmdSettingsPath) {
    const exists = existsSync(cmdSettingsPath);
    checks.push({
      name: "build.maven_settings",
      ok: exists,
      detail: exists
        ? `Maven settings file exists (${cmdSettingsPath})`
        : `Maven settings file referenced in backend.test_cmd not found: ${cmdSettingsPath}`,
    });
  }

  // 4. Read-only IDEA Maven alignment check (only extracts file path, never credentials)
  const ideaSettingsPath = extractIdeaMavenSettingsPath(backendRepoPath);
  if (ideaSettingsPath) {
    const aligned =
      cmdSettingsPath !== null &&
      normalize(cmdSettingsPath) === normalize(ideaSettingsPath);
    if (aligned) {
      checks.push({
        name: "build.idea_maven_alignment",
        ok: true,
        detail: `backend.test_cmd Maven settings aligns with IDEA userSettingsFile (${ideaSettingsPath})`,
      });
    } else {
      checks.push({
        name: "build.idea_maven_alignment",
        ok: true,
        warning: true,
        detail: `IDEA .idea/workspace.xml specifies userSettingsFile=${ideaSettingsPath}, but backend.test_cmd ${
          cmdSettingsPath
            ? `uses ${cmdSettingsPath}`
            : "does not pass -s <settings.xml>"
        }. Recommend aligning -s to avoid private dependency resolution failures.`,
      });
    }
  }

  // 5. Read-only pom.xml skipTests check
  const skipFlags = detectPomSkipTests(backendRepoPath);
  if (skipFlags.skipTestsTrue || skipFlags.mavenTestSkipTrue) {
    const overridesSkipTests = Boolean(
      testCmd && /-DskipTests=false\b/.test(testCmd),
    );
    const overridesMavenSkip = Boolean(
      testCmd && /-Dmaven\.test\.skip=false\b/.test(testCmd),
    );
    const missing: string[] = [];
    if (skipFlags.skipTestsTrue && !overridesSkipTests) {
      missing.push("-DskipTests=false");
    }
    if (skipFlags.mavenTestSkipTrue && !overridesMavenSkip) {
      missing.push("-Dmaven.test.skip=false");
    }
    if (missing.length > 0) {
      checks.push({
        name: "build.pom_skip_tests",
        ok: true,
        warning: true,
        detail: `pom.xml enables test skipping by default; recommend adding ${missing.join(
          " ",
        )} to backend.test_cmd so unit tests actually execute.`,
      });
    } else {
      checks.push({
        name: "build.pom_skip_tests",
        ok: true,
        detail: "backend.test_cmd explicitly overrides pom.xml skipTests defaults",
      });
    }
  }

  return checks;
}
