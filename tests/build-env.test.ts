import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectBackendBuildEnv } from "../src/core/build-env.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "selftest-build-env-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("inspectBackendBuildEnv", () => {
  it("warns when IDEA userSettingsFile or pom skipTests are not aligned with backend.test_cmd", () => {
    const repo = makeTempDir();
    const fakeSettings = join(repo, "settings-cx.xml");
    writeFileSync(fakeSettings, "<settings/>", "utf8");

    mkdirSync(join(repo, ".idea"), { recursive: true });
    writeFileSync(
      join(repo, ".idea", "workspace.xml"),
      `<project>
  <component name="MavenImportPreferences">
    <option name="userSettingsFile" value="$PROJECT_DIR$/settings-cx.xml" />
  </component>
</project>`,
      "utf8",
    );
    writeFileSync(
      join(repo, "pom.xml"),
      `<project><properties><skipTests>true</skipTests></properties></project>`,
      "utf8",
    );

    const checksUnaligned = inspectBackendBuildEnv({
      backendRepoPath: repo,
      testCmd: "mvn test",
      hasMvnOverride: true,
    });
    const ideaWarn = checksUnaligned.find(
      (c) => c.name === "build.idea_maven_alignment",
    );
    expect(ideaWarn?.ok).toBe(true);
    expect(ideaWarn?.warning).toBe(true);
    expect(ideaWarn?.detail).toContain("settings-cx.xml");

    const skipWarn = checksUnaligned.find(
      (c) => c.name === "build.pom_skip_tests",
    );
    expect(skipWarn?.ok).toBe(true);
    expect(skipWarn?.warning).toBe(true);
    expect(skipWarn?.detail).toContain("-DskipTests=false");

    // Now align both -s and -DskipTests=false -> both pass with no warning
    const checksAligned = inspectBackendBuildEnv({
      backendRepoPath: repo,
      testCmd: `mvn -s "${fakeSettings}" -DskipTests=false test`,
      hasMvnOverride: true,
    });
    expect(
      checksAligned.find((c) => c.name === "build.idea_maven_alignment")
        ?.warning,
    ).toBeUndefined();
    expect(
      checksAligned.find((c) => c.name === "build.pom_skip_tests")?.warning,
    ).toBeUndefined();
    expect(
      checksAligned.find((c) => c.name === "build.maven_settings")?.ok,
    ).toBe(true);
  });

  it("fails when explicit JAVA_HOME or -s settings path in backend.test_cmd does not exist", () => {
    const repo = makeTempDir();
    writeFileSync(join(repo, "pom.xml"), "<project/>", "utf8");

    const checks = inspectBackendBuildEnv({
      backendRepoPath: repo,
      testCmd:
        "JAVA_HOME=/nonexistent/jdk-17 mvn -s /nonexistent/settings.xml test",
      hasMvnOverride: true,
    });
    expect(checks.find((c) => c.name === "build.java_home")?.ok).toBe(false);
    expect(checks.find((c) => c.name === "build.maven_settings")?.ok).toBe(
      false,
    );
  });
});
