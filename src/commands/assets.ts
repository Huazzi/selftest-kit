import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type Asset,
  candidate,
  checkProbe,
  digest,
  enabled,
  guardText,
  readAssets,
  safeName,
  transition,
} from "../core/assets.js";
import type { LoadedConfig } from "../core/config.js";
import type { RunFile } from "../core/schemas.js";
import { findRunDir, loadRunFile } from "../core/run-store.js";
import { CliError } from "../utils/output.js";

export function flowHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function batchDraftPath(root: string, runId: string, round: string, label: string) {
  return join(root, ".vars", runId + "-" + round + "-assets", safeName(label) + ".json");
}

type Input = {
  run: string;
  round: string;
  id: string;
  kind?: string;
  fromLabel?: string;
  file?: string;
  note?: string;
  role?: string;
  outcome?: string;
  evidence?: string;
};

function verifyEvidence(dir: string, round: string, relative: string | undefined) {
  if (!relative || !/^([\w.-]+\/)*[\w.-]+$/.test(relative))
    throw new CliError("Supply an evidence file relative to this round's evidence directory.", 2);
  let path = dir;
  for (const segment of ["evidence", round, ...relative.split("/")]) {
    path = join(path, segment);
    if (segment === ".." || !existsSync(path) || lstatSync(path).isSymbolicLink())
      throw new CliError("Invalid asset evidence", 2);
  }
  const s = lstatSync(path);
  if (!s.isFile() || !s.size) throw new CliError("Missing asset evidence", 2);
}

function successfulFlow(path: string, steps: unknown[], role: string | undefined, run: RunFile, round: string) {
  if (!existsSync(path) || !lstatSync(path).isFile()) return;
  const proof = JSON.parse(readFileSync(path, "utf8"));
  if (
    proof?.inputHash !== flowHash(steps) ||
    !proof.role ||
    (role && proof.role !== role) ||
    proof.failure ||
    proof.steps.length !== steps.length
  )
    return;
  const entries = run.unregistered.filter((u) => u.round === round);
  for (const step of proof.steps) {
    if (!step.ok) return;
    if (!step.write) continue;
    const pending = entries[step.write.entry - 1];
    if (
      !pending?.resolution ||
      !pending.write?.registeredId ||
      !run.records.some(
        (r) => r.round === round && r.table === pending.table && r.id === pending.write?.registeredId,
      )
    )
      return;
  }
  return proof.role as string;
}

export function assetCommand(loaded: LoadedConfig, opts: Input) {
  enabled(loaded, !opts.outcome);
  const root = loaded.workspaceRoot,
    dir = findRunDir(join(root, "runs"), opts.run);
  const run = loadRunFile(dir),
    round = opts.round;
  if (!run.rounds.some((r) => r.round === round && r.status === "open"))
    throw new CliError("Expected an open round.", 2);
  const items = readAssets(root),
    id = safeName(opts.id);
  const source = "run:" + run.runId + "/" + round;
  if (
    !opts.outcome &&
    /\d{4}|(?:姓名|账号|学生|老师|教师)[：: ]+[\p{L}]{2,}/u.test((opts.note ?? "") + " " + id)
  ) {
    throw new CliError("Remove names and historical identifiers from the asset id and note", 2);
  }
  if (opts.outcome) {
    const asset = items.find((a) => a.meta.id === id);
    if (!asset || !["verified", "contract", "product"].includes(opts.outcome))
      throw new CliError("Expected an asset and verified, contract or product", 2);
    verifyEvidence(dir, round, opts.evidence);
    if (
      opts.outcome === "verified" &&
      asset.kind === "flow" &&
      !successfulFlow(
        join(dir, "evidence", round, opts.evidence!),
        asset.content as unknown[],
        asset.meta.roles[0],
        run,
        round,
      )
    ) {
      throw new CliError("Expected successful flow proof and registered writes", 2);
    }
    if (opts.outcome === "verified" && asset.kind === "fixture") {
      throw new CliError("Verify executable recipes by replaying them in a round.", 2);
    }
    return transition(root, dir, round, asset, opts.outcome as "verified" | "contract" | "product", opts.evidence);
  }
  let a: Asset;
  let evidence = opts.evidence;
  if (opts.kind === "fixture" && opts.fromLabel && !opts.file) {
    const path = batchDraftPath(root, run.runId, round, opts.fromLabel);
    if (!existsSync(path)) throw new CliError("Missing successful registered batch", 2);
    const draft = JSON.parse(readFileSync(path, "utf8"));
    const content: unknown[] = [];
    for (const step of draft.steps) {
      evidence = step.label + ".json";
      verifyEvidence(dir, round, evidence);
      if (
        step.method !== "GET" &&
        !run.records.some(
          (r) => r.round === round && r.table === step.recordTable && r.id === draft.ids[step.label],
        )
      ) {
        throw new CliError("Registration missing for captured batch", 2);
      }
      content.push(step);
    }
    a = candidate("fixture", id, source, opts.note ?? id, content, draft.roles, draft.touches, draft.params);
  } else if (
    opts.file &&
    !opts.fromLabel &&
    (opts.kind === "flow" || opts.kind === "probe" || opts.kind === "knowledge")
  ) {
    const raw = readFileSync(resolve(loaded.repoRoot, opts.file), "utf8").trim();
    guardText(raw);
    if (opts.kind === "knowledge") {
      if (!raw || /\d{4}|(?:姓名|账号|学生|老师|教师)[：: ]+[\p{L}]{2,}/u.test(raw))
        throw new CliError("Remove identifiers and personal details from knowledge", 2);
      verifyEvidence(dir, round, opts.evidence);
      a = candidate("knowledge", id, source, opts.note ?? id, raw, opts.role ? [opts.role] : []);
    } else if (opts.kind === "probe") {
      checkProbe(raw);
      verifyEvidence(dir, round, opts.evidence);
      const params = Object.fromEntries([...raw.matchAll(/:(\w+)/g)].map((m) => [m[1], "id" as const]));
      a = candidate("probe", id, source, opts.note ?? id, raw, [], [], params);
    } else {
      const steps = JSON.parse(raw);
      if (
        !Array.isArray(steps) ||
        !steps.length ||
        steps.some(
          (s) =>
            !s ||
            typeof s !== "object" ||
            (s.value !== undefined && !/^\{\{param:[\w.-]+\}\}$/.test(s.value)) ||
            /\d{4}|^(?:[\u4e00-\u9fff]{2,3}|[A-Z][a-z]+ [A-Z][a-z]+)$/.test(s.text ?? "") ||
            /^@/.test(s.target) ||
            /https?:|[?#].*=|\/\d+\b|\d{4}|[\u4e00-\u9fff]{2,}/.test(s.target ?? "") ||
            /\/\d+\b|\d{4}/.test(s.waitApi ?? ""),
        )
      )
        throw new CliError("Parameterize identities, inputs and dynamic targets in flow", 2);
      const ev = join(dir, "evidence", round);
      const match = readdirSync(ev, { withFileTypes: true })
        .filter((f) => f.isDirectory())
        .map((f) => ({name: f.name, role: successfulFlow(join(ev, f.name, "steps.json"), steps, opts.role, run, round)}))
        .find(f => f.role);
      if (!match?.role) throw new CliError("No matching successful act-seq proof with resolved writes", 2);
      evidence = match.name + "/steps.json";
      const params = Object.fromEntries(
        [...raw.matchAll(/\{\{param:([\w.-]+)\}\}/g)].map((m) => [m[1], "string" as const]),
      );
      a = candidate(
        "flow",
        id,
        source,
        opts.note ?? id,
        steps,
        [match.role],
        steps.flatMap((s) => [s.action === "open" ? s.target : null, s.waitApi].filter(Boolean)),
        params,
      );
    }
  } else throw new CliError("Expected fixture --from-label or flow/probe/knowledge --file", 2);
  guardText(JSON.stringify(a));
  if (a.kind === "fixture" && (a.content as unknown[]).length === 0) throw new CliError("Empty batch capture", 2);
  const dupe = items.find((x) => digest(x) === digest(a));
  if (dupe) return { id: dupe.meta.id, status: dupe.meta.status, duplicate: true };
  if (items.some((x) => x.meta.id === id))
    throw new CliError("Asset id exists. Use a new id or repair the existing recipe.", 2);
  return transition(root, dir, round, a, "capture", evidence);
}
