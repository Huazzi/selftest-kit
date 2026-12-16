import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { type LoadedConfig, resolvePathFromRepo } from "./config.js";
import { CliError } from "../utils/output.js";

// Only emit candidate routes observed on the configured service. Never print the network dump.
export function observedRoutes(baseUrl: string, requests: unknown[]) {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, "") + "/";
  const routes = new Set<string>();
  for (const req of requests) {
    if (!req || typeof req !== "object") continue;
    const { method, url, resourceType } = req as Record<string, unknown>;
    if (typeof url !== "string" || typeof method !== "string" || !/^(GET|POST|PUT|PATCH|DELETE)$/.test(method)) continue;
    if (resourceType && !/^(fetch|xhr)$/i.test(String(resourceType))) continue;
    let u: URL;
    try { u = new URL(url); } catch { continue; }
    if (u.origin !== base.origin || !u.pathname.startsWith(prefix)) continue;
    const parts = u.pathname.slice(prefix.length).split("/");
    const path = parts.map(p => !p || /^[a-z][a-z._-]{0,29}$/i.test(p) ? p : ":id").join("/");
    routes.add(method + " /" + path);
  }
  return [...routes].sort();
}

export function runRoleBrowser(loaded: LoadedConfig, cwd: string, runId: string, round: string, role: string, args: string[]) {
  const cfg = loaded.config.browser.roles[role];
  if (!/^[\p{L}\p{N}_-]+$/u.test(role) || !cfg?.state_file) throw new CliError("Expected a configured role with state_file", 2);
  const state = resolvePathFromRepo(loaded.repoRoot, cfg.state_file);
  if (!existsSync(state)) throw new CliError("Role state file missing. Save authorized state before restoring.", 2);
  if (!args[0] || args.some(s => /^--(?:session|session-name|state|restore|profile|cdp|auto-connect)(=|$)/.test(s)) ||
      (args[0] === "state" && args[1] === "load")) {
    throw new CliError("Use the role session and state from config. To reload, close this session and verify again.", 2);
  }
  const prefix = ["--session", ["selftest", runId, round, role].join("-"), "--state", state];
  const capture = (...command: string[]) => {
    const child = spawnSync("agent-browser", [...prefix, ...command], {
      cwd, encoding: "utf8", timeout: 20000, maxBuffer: 16 * 1024 * 1024,
    });
    if (child.status !== 0) throw new Error("agent-browser " + command[0] + " failed or timed out");
    return child.stdout.trim();
  };
  if (args[0] === "verify") {
    const base = loaded.config.env.frontend_base_url;
    const ready = args[1]?.trim();
    if (!base || !cfg.verify_url || !ready || args.length !== 2) {
      throw new CliError("Set frontend_base_url, role.verify_url and supply verify <visible role-specific text>", 2);
    }
    const target = new URL(cfg.verify_url, base);
    if (target.origin !== new URL(base).origin || target.pathname === "/" && !target.hash.startsWith("#/")) {
      throw new CliError("verify_url must be a concrete frontend route on the configured origin", 2);
    }
    const checkRoute = () => {
      const current = new URL(capture("get", "url"));
      if (current.origin !== target.origin || current.pathname !== target.pathname ||
          (target.hash && target.hash !== current.hash) ||
          (cfg.expired_indicator && current.href.includes(cfg.expired_indicator))) throw new Error("Unexpected route or expired login");
    };
    try {
      capture("open", target.href);
      checkRoute();
      capture("wait", "--text", ready);
      checkRoute();
      return { exitCode: 0, note: "Verified route and visible page marker. Confirm account and organization." };
    } catch {
      return { exitCode: 1, note: "Role page check failed. Check login, route and visible page marker before continuing." };
    }
  }
  if (args[0] === "discover") {
    const base = loaded.config.env.api_base_url;
    if (!base || args.length !== 1) throw new CliError("discover requires env.api_base_url and no additional arguments", 2);
    try {
      const data = JSON.parse(capture("--json", "network", "requests"));
      if (!data.success || !Array.isArray(data.data?.requests)) throw new Error();
      return { exitCode: 0, routes: observedRoutes(base, data.data.requests) };
    } catch {
      return { exitCode: 1, note: "Unable to read agent-browser network requests" };
    }
  }
  const child = spawnSync("agent-browser", [...prefix, ...args], { cwd, stdio: "inherit", shell: false });
  return { exitCode: child.status ?? 1, note: child.error?.message };
}
