import { readFileSync } from "node:fs";
import { parseDocument } from "yaml";
import { loadConfig } from "../core/config.js";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";

export interface SetEgoProfileResult {
  configPath: string;
  profileId: string;
  role: string | null;
  driverUpdated: boolean;
}

/**
 * Updates browser.ego.profile_id (or browser.roles.<role>.ego_profile_id) in selftest/config.yaml
 * using the YAML document AST so user comments and formatting are preserved.
 */
export function setEgoProfileCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  profileId: string;
  role?: string;
  setDriver?: boolean;
}): SetEgoProfileResult {
  const profileId = params.profileId.trim();
  if (!profileId) {
    throw new CliError("--profile must be a non-empty Ego Lite profile ID.", 2);
  }

  const loaded = loadConfig(params.cwd, {
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });

  const doc = parseDocument(readFileSync(loaded.configPath, "utf8"));

  if (params.role) {
    doc.setIn(["browser", "roles", params.role, "ego_profile_id"], profileId);
  } else {
    doc.setIn(["browser", "ego", "profile_id"], profileId);
  }

  let driverUpdated = false;
  if (params.setDriver) {
    doc.setIn(["browser", "enabled"], true);
    doc.setIn(["browser", "driver"], "ego-browser");
    driverUpdated = true;
  }

  atomicWriteFile(loaded.configPath, doc.toString());

  // Re-validate after writing so we guarantee the resulting config is valid
  loadConfig(params.cwd, {
    configPath: loaded.configPath,
    workspaceRoot: params.workspaceRoot,
  });

  return {
    configPath: loaded.configPath,
    profileId,
    role: params.role ?? null,
    driverUpdated,
  };
}
