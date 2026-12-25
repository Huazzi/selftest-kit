import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type LoadedConfig, resolveTargetRepos } from "../core/config.js";
import {
  type Asset,
  assetPath,
  candidate,
  catalog,
  digest,
  guardText,
  readAssets,
  saveAsset,
} from "../core/assets.js";
import { CliError } from "../utils/output.js";
import { atomicWriteFile } from "../utils/fs.js";
import { RunFileSchema } from "../core/schemas.js";

function entries(path: string) {
  if (!existsSync(path) || !lstatSync(path).isDirectory()) return [];
  return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
}
function read(file: string, limit = 4_000_000) {
  if (!existsSync(file)) return "";
  const stat = lstatSync(file);
  return stat.isFile() && stat.size <= limit ? readFileSync(file, "utf8") : "";
}
function json(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function safe(value: string) {
  try {
    guardText(value);
    return true;
  } catch {
    return false;
  }
}
function localPath(raw: string) {
  const path = raw
    .split(/[?#]/)[0]!
    .replace(/\/+/g, "/")
    .replace(/\/\d+(?=\/|$)/g, "/:id");
  return /^\/[\w./:{}-]+$/.test(path) && !path.includes("..") && !/\d{5}|[a-f0-9]{16}/i.test(path) && safe(path)
    ? path
    : "";
}

export function bootstrap(
  loaded: LoadedConfig,
  opts: { repoScan?: boolean; fromRuns?: boolean; dryRun?: boolean },
) {
  const start = Date.now(),
    root = loaded.workspaceRoot;
  const existing = readAssets(root);
  const ids = new Set(existing.map((a) => a.meta.id)),
    hashes = new Set(existing.map(digest));
  const added: Asset[] = [],
    skipped: string[] = [];
  const accounts = new Set<string>(),
    routes = new Set<string>(),
    apis = new Set<string>(),
    tables = new Set<string>();
  const check = () => {
    if (Date.now() - start >= 14 * 60_000) throw new CliError("Bootstrap time limit reached. Narrow the scan.");
  };
  function add(a: Asset) {
    const key = digest(a);
    if (hashes.has(key)) return;
    if (ids.has(a.meta.id)) {
      skipped.push(a.meta.id);
      return;
    }
    if (!safe(JSON.stringify(a)) || existsSync(assetPath(root, a.kind, a.meta.id))) return;
    ids.add(a.meta.id);
    hashes.add(key);
    added.push(a);
  }
  for (const role of [
    ...Object.keys(loaded.config.browser.roles),
    ...entries(join(root, "auth"))
      .filter((f) => f.isFile() && f.name.endsWith(".json"))
      .map((f) => f.name.slice(0, -5)),
  ]) {
    if (/^[a-zA-Z][\w-]{0,60}$/.test(role) && !/\d{4}/.test(role) && safe(role)) accounts.add(role);
  }
  let runs = 0;
  if (opts.fromRuns)
    for (const folder of entries(join(root, "runs"))) {
      check();
      if (!folder.isDirectory()) continue;
      const dir = join(root, "runs", folder.name);
      const parsed = RunFileSchema.safeParse(json(read(join(dir, "run.json"))));
      if (!parsed.success) {
        skipped.push("invalid-run");
        continue;
      }
      const run = parsed.data;
      runs++;
      for (const r of run.records) {
        const parent = r.parent?.split(":")[0];
        if (/^[a-z_][\w.]*$/i.test(r.table) && safe(r.table)) {
          tables.add(
            parent && /^[a-z_][\w.]*$/i.test(parent) && safe(parent) ? parent + " → " + r.table : r.table,
          );
        }
      }
      for (const { round } of run.rounds) {
        const good = new Set<string>();
        for (const line of read(join(dir, "step-log-" + round + ".jsonl"), 16_000_000).split("\n")) {
          const step = json(line);
          if (!step?.ok || typeof step.action !== "string") continue;
          const api = /^(GET|POST|PUT|PATCH|DELETE) (\/\S+)/.exec(step.action);
          if (api && localPath(api[2]!)) {
            apis.add(api[1] + " " + localPath(api[2]!));
            good.add(api[1] + " " + api[2]);
          }
          const route = /\bopen (?:https?:\/\/[^/ ]+)?(\/\S+)/.exec(step.action);
          if (route && localPath(route[1]!)) routes.add(localPath(route[1]!));
        }
        const ev = join(dir, "evidence");
        if (!existsSync(ev) || !lstatSync(ev).isDirectory()) continue;
        const base = loaded.config.env.api_base_url?.replace(/\/+$/, "");
        if (!base) continue;
        for (const f of entries(join(ev, round))) {
          check();
          if (!f.isFile() || !f.name.endsWith(".json")) continue;
          const e = json(read(join(ev, round, f.name)));
          const method = e?.request?.method,
            url = e?.request?.url,
            body = e?.request?.body;
          if (
            e?.meta?.round !== round ||
            e.meta.runId !== run.runId ||
            !["POST", "PUT"].includes(method) ||
            typeof url !== "string" ||
            !url.startsWith(base + "/") ||
            !body ||
            typeof body !== "object" ||
            Array.isArray(body) ||
            !Array.isArray(e.assertions) ||
            !e.assertions.length ||
            !e.assertions.every((x: { passed: boolean }) => x?.passed === true)
          )
            continue;
          const path = url.slice(base.length);
          if (!path || localPath(path) !== path || /[{}:]/.test(path)) continue;
          const full = new URL(url).pathname,
            role = e.meta.auth?.role;
          const resp = e.response?.body,
            status = e.response?.status;
          if (
            !good.has(method + " " + full) ||
            !Number.isInteger(status) ||
            status < 200 ||
            status >= 300 ||
            !Number.isInteger(resp?.code) ||
            resp.success === false ||
            !/^[a-z][\w-]*$/i.test(role ?? "")
          )
            continue;
          const id = resp.data?.id ?? resp.data;
          const record = run.records.find(
            (r) =>
              r.round === round &&
              r.id === String(id) &&
              [path, full].some((p) => r.createdBy === "api:" + method + " " + p),
          );
          if (!record || !/^[a-z_][\w.]*$/i.test(record.table)) continue;
          const keys = Object.keys(body);
          if (keys.some((k) => !/^[a-z][\w]*$/i.test(k) || /\d{4}/.test(k))) continue;
          const key = "create." + path.slice(1).replaceAll("/", ".");
          if (key.length > 96) continue;
          const step = {
            label: key,
            method,
            path,
            role,
            body: Object.fromEntries(keys.map((k) => [k, "{{param:" + k + "}}"])),
            expectHttp: status,
            expectJson: ["code=" + resp.code],
            recordTable: record.table,
            recordIdPath: resp.data?.id != null ? "data.id" : "data",
          };
          add(
            candidate(
              "fixture",
              key,
              "run:" + run.runId + "/" + round,
              "创建 " + record.table + "，核对角色和本轮参数",
              [step],
              [role],
              [method + " " + path],
              Object.fromEntries(keys.map((k) => [k, "json" as const])),
            ),
          );
        }
      }
    }

  // Extract only navigation fragments from old notes. Never copy free text, identities or example values.
  const notes = read(join(root, "project-notes.md"));
  for (const m of notes.matchAll(/(?:^|[\s\x60(（])(\/[\w/-]+(?:\/[\w/-]*)?)/gm)) {
    const path = localPath(m[1]!);
    if (path && path.split("/").length >= 3) (/^\/(?:front|pages)\//.test(path) ? routes : apis).add(path);
  }
  let scanned = 0;
  function walk(dir: string) {
    for (const f of entries(dir)) {
      check();
      const file = join(dir, f.name);
      if (
        f.name.startsWith(".") ||
        file === root ||
        /^(node_modules|target|build|dist|auth|vendor|coverage)$/.test(f.name)
      )
        continue;
      if (f.isDirectory()) {
        walk(file);
        continue;
      }
      if (!f.isFile()) continue;
      if (f.name.endsWith(".java")) {
        scanned++;
        const raw = read(file);
        const classAt = raw.search(/\bclass\s+\w+/);
        if (classAt < 0) continue;
        const prefix = /@RequestMapping\s*\([^)]*?"([^"]+)"/.exec(raw.slice(0, classAt))?.[1] ?? "";
        for (const m of raw
          .slice(classAt)
          .matchAll(/@(Get|Post|Put|Patch|Delete|Request)Mapping\s*\(([^)]*)\)/g)) {
          const method =
            m[1] === "Request" ? (/RequestMethod\.(\w+)/.exec(m[2]!)?.[1] ?? "ANY") : m[1]!.toUpperCase();
          const path = localPath("/" + prefix + "/" + (/"([^"]+)"/.exec(m[2]!)?.[1] ?? ""));
          if (path) apis.add(method + " " + path);
        }
      } else if (/router|routes|menu/i.test(file) && /\.(?:[jt]s|vue|json)$/.test(file)) {
        scanned++;
        for (const m of read(file).matchAll(/["']?(?:path|url|route)["']?\s*:\s*["'](\/[^"']+)["']/g)) {
          if (localPath(m[1]!)) routes.add(localPath(m[1]!));
        }
      }
    }
  }
  if (opts.repoScan && loaded.config.project.repo_mode !== "none") {
    for (const repo of resolveTargetRepos(loaded)) walk(repo.path);
  }
  for (const [id, title, set] of [
    ["accounts", "角色别名（待核实单位、兼任和互踢）", accounts],
    ["routes", "页面入口", routes],
    ["apis", "接口路径（用途与成功条件待核实）", apis],
    ["tables", "登记表与级联关系", tables],
  ] as const) {
    if (!set.size) continue;
    const rows = [...set].sort();
    const body = [
      "# " + title,
      "",
      "仅供导航，禁止作为产品预期。" + (scanned ? "包含源码推断，仅供导航。" : ""),
      ...rows.map((s) => "- " + s),
    ].join("\n");
    add(
      candidate(
        "knowledge",
        id,
        "bootstrap",
        title,
        body,
        id === "accounts" ? rows : [],
        id === "accounts" ? [] : rows,
      ),
    );
  }
  const summary = {
    dryRun: !!opts.dryRun,
    runs,
    scanned,
    created: added.map((a) => a.meta.id),
    skipped: [...new Set(skipped)],
    fixtures: added.filter((a) => a.kind === "fixture").length,
    review: ["核对账号归属、入口和接口契约", "补充副作用、级联和配方用途", "原备忘保留，人工整理自由文本"],
  };
  if (!opts.dryRun) {
    for (const a of added) saveAsset(root, a);
    catalog(root);
    atomicWriteFile(join(root, "assets/bootstrap-report.json"), JSON.stringify(summary, null, 2) + "\n", 0o600);
  }
  return summary;
}
