import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { atomicWriteFile } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import type { LoadedConfig } from "./config.js";
import { containsSecret } from "./sanitizer.js";

const locations = {
  fixture: ["fixtures", "json"],
  flow: ["flows", "json"],
  probe: ["probes", "sql"],
  knowledge: ["knowledge", "md"],
} as const;
export type Kind = keyof typeof locations;
const idSchema = z.string().regex(/^[\w\p{L}][\w.\p{L}-]{0,95}$/u);
const metaSchema = z
  .object({
    id: idSchema,
    status: z.enum(["candidate", "verified", "stale"]),
    source: z.string().min(1),
    lastVerified: z.string().nullable(),
    roles: z.array(idSchema),
    touches: z.array(z.string()),
    params: z.record(idSchema, z.enum(["string", "json", "id"])),
    note: z.string().max(240),
  })
  .strict();
export type Meta = z.infer<typeof metaSchema>;
export type Asset = { kind: Kind; meta: Meta; content: string | unknown[] };
export function candidate(
  kind: Kind,
  id: string,
  source: string,
  note: string,
  content: Asset["content"],
  roles: string[] = [],
  touches: string[] = [],
  params: Meta["params"] = {},
): Asset {
  return {
    kind,
    content,
    meta: { id, source, note, status: "candidate", lastVerified: null, roles, touches, params },
  };
}

export function safeName(id: string) {
  if (!idSchema.safeParse(id).success) throw new CliError("Invalid asset id or label", 2);
  return id;
}

export function guardText(text: string) {
  if (
    containsSecret(text) ||
    /1[3-9]\d{9}|(?:token|cookie|bearer|password|passwd|authorization|api[_-]?key|secret|real_?name|user_?name|student_?name|teacher_?name|手机号|真实姓名|姓名|身份证)|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(
      text,
    )
  ) {
    throw new CliError("Sensitive data or identity field in asset. Remove it before capture.", 2);
  }
}

export function checkProbe(sql: string) {
  // Deliberately limited SELECT subset. Never execute SQL or substitute values here.
  const query = sql.trim().replace(/;$/, "");
  if (
    !/^select\s/i.test(query) ||
    query.match(/\bselect\b/gi)?.length !== 1 ||
    !/\bfrom\s/i.test(query) ||
    !/^[\w\s.,:()*=<>!]+$/.test(query) ||
    /\/|::|\b(?:into|outFile|dumpfile|update|insert|delete|replace|merge|call|exec|lock|for|union|set|with|sleep|benchmark|nextval|drop|alter|create|grant|load)\b/i.test(
      query,
    ) ||
    [...query.matchAll(/\b(\w+)\s*\(/g)].some(
      (m) => !/^(?:count|max|min|sum|avg|in|and|or|where|not)$/i.test(m[1]!),
    ) ||
    !/:[a-z_]\w*/i.test(query) ||
    /\b\d+\b/.test(query)
  ) {
    throw new CliError(
      "Expected one parameterized SELECT using :name, without literals, comments or side effects",
      2,
    );
  }
}

export function digest(a: Asset) {
  const canonical = JSON.stringify([a.kind, a.meta.roles, a.meta.params, a.content], (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export function assetPath(root: string, kind: Kind, id: string) {
  const [dir, ext] = locations[kind];
  return join(root, "assets", dir, safeName(id) + "." + ext);
}

function validate(a: Asset) {
  const { kind, meta, content } = a;
  if (
    !metaSchema.safeParse(meta).success ||
    /[\r\n|]/.test(meta.note) ||
    (kind === "knowledge" || kind === "probe"
      ? typeof content !== "string"
      : !Array.isArray(content) || !content.length)
  ) {
    throw new CliError("Invalid asset metadata or body", 2);
  }
  guardText(JSON.stringify(a));
  if (kind === "probe") checkProbe(String(content));
}

export function saveAsset(root: string, a: Asset) {
  validate(a);
  const { kind, meta, content } = a;
  const header = JSON.stringify({ meta });
  const text =
    kind === "probe"
      ? "-- " + header + "\n" + content
      : kind === "knowledge"
        ? "<!-- " + header + " -->\n" + content
        : JSON.stringify({ meta, steps: content }, null, 2);
  atomicWriteFile(assetPath(root, kind, meta.id), text.trimEnd() + "\n", 0o600);
}

export function readAssets(root: string) {
  const items: Asset[] = [];
  const base = join(root, "assets");
  if (!existsSync(base)) return items;
  if (lstatSync(base).isSymbolicLink()) throw new CliError("Linked assets directory");
  for (const kind of Object.keys(locations) as Kind[]) {
    const [folder, ext] = locations[kind];
    const dir = join(base, folder);
    if (!existsSync(dir)) continue;
    if (lstatSync(dir).isSymbolicLink()) throw new CliError("Linked asset directory");
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith("." + ext)) continue;
      const path = join(dir, name);
      if (!lstatSync(path).isFile()) throw new CliError("Expected regular asset file");
      const text = readFileSync(path, "utf8").trimEnd();
      const split = text.indexOf("\n");
      let doc;
      try {
        doc = JSON.parse(ext === "json" ? text : text.slice(0, split).replace(/^(?:-- |<!-- )| -->$/g, ""));
      } catch {
        throw new CliError("Invalid asset file in " + folder, 2);
      }
      const a: Asset = { kind, meta: doc?.meta, content: ext === "json" ? doc?.steps : text.slice(split + 1) };
      validate(a);
      if (path !== assetPath(root, kind, a.meta.id) || items.some((b) => b.meta.id === a.meta.id))
        throw new CliError("Asset id mismatch or duplicate", 2);
      items.push(a);
    }
  }
  return items;
}

export function catalog(root: string, items = readAssets(root)) {
  const rows = items
    .map(({ meta: m, kind }) => {
      const [dir, ext] = locations[kind];
      return "- [" + m.id + "](" + dir + "/" + m.id + "." + ext + ") · " + m.status + " · " + m.note;
    })
    .sort();
  atomicWriteFile(
    join(root, "assets/catalog.md"),
    ["# 项目资产（自动生成，仅供导航）", "", ...rows, ""].join("\n"),
    0o600,
  );
}

export function findAssets(root: string, q: { text?: string; api?: string; role?: string; route?: string }) {
  return readAssets(root)
    .filter(
      ({ meta: m, content, kind }) =>
        (!q.role || m.roles.includes(q.role)) &&
        (!q.api ||
          m.touches.some(
            (t) =>
              (kind === "fixture" || m.id === "apis" || /^[A-Z]+ \//.test(t) || kind === "flow") &&
              t.includes(q.api!),
          )) &&
        (!q.route ||
          ((kind === "flow" || (kind === "knowledge" && m.id !== "apis")) &&
            m.touches.some((t) => t.startsWith("/") && t.includes(q.route!)))) &&
        (!q.text ||
          JSON.stringify([m.id, m.note, m.touches, content]).toLowerCase().includes(q.text.toLowerCase())),
    )
    .map(({ kind, meta: { id, status, note, lastVerified } }) => ({ id, kind, status, note, lastVerified }));
}

export function enabled(loaded: LoadedConfig, capture = false) {
  const config = loaded.config.execution?.assets;
  if (!config?.enabled || (capture && !config.capture))
    throw new CliError("Enable execution.assets.enabled" + (capture ? " and capture" : "") + " first.", 2);
}

export function recipe(loaded: LoadedConfig, kind: Kind, id: string) {
  enabled(loaded);
  const a = readAssets(loaded.workspaceRoot).find((x) => x.kind === kind && x.meta.id === id);
  if (!a) throw new CliError("Unknown asset for this command", 2);
  return a;
}

const eventSchema = z.object({
  id: idSchema,
  before: z.enum(["new", "candidate", "verified", "stale"]),
  after: metaSchema.shape.status,
  reason: z.enum(["capture", "verified", "contract", "product"]),
  evidence: z.string().optional(),
  at: z.string(),
});
function changes(dir: string, round: string) {
  const path = join(dir, "asset-changes-" + round + ".json");
  const entries = existsSync(path) ? z.array(eventSchema).parse(JSON.parse(readFileSync(path, "utf8"))) : [];
  return { path, entries };
}
export function reportAssets(dir: string, round: string) {
  const { entries } = changes(dir, round);
  return entries.length
    ? [
        "## 资产变更",
        "",
        ...entries.map((e) => "- " + e.id + " · " + e.before + " → " + e.after + " (" + e.reason + ")" +
          (e.evidence ? " · [" + e.id + " 证据](evidence/" + round + "/" + e.evidence + ")" : "")),
        "",
      ]
    : [];
}

export function transition(
  root: string,
  dir: string,
  round: string,
  a: Asset,
  reason: z.infer<typeof eventSchema>["reason"],
  evidence?: string,
) {
  const { path, entries } = changes(dir, round);
  const before = reason === "capture" ? "new" : a.meta.status;
  if (before === "new" && entries.filter((e) => e.before === "new").length >= 10)
    throw new CliError("Round asset limit reached (10)", 2);
  const at = new Date().toISOString();
  if (reason === "verified") {
    a.meta.status = "verified";
    a.meta.lastVerified = at;
  } else if (reason === "contract") a.meta.status = "stale";
  if (reason !== "product") saveAsset(root, a);
  entries.push({ id: a.meta.id, before, after: a.meta.status, reason, at, evidence });
  atomicWriteFile(path, JSON.stringify(entries, null, 2) + "\n", 0o600);
  if (reason !== "product") catalog(root);
  return { id: a.meta.id, status: a.meta.status };
}
