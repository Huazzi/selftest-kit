import { join } from "node:path";
import { z } from "zod";
import { atomicWriteFile, readTextIfExists } from "../utils/fs.js";
import { CliError } from "../utils/output.js";
import { charterReview } from "./charter-review.js";
import { digest, roundRevision } from "./round-revision.js";
import { loadRunFile } from "./run-store.js";
import type { SelftestConfig } from "./schemas.js";

const policy = "strict-v2";
const labels = {
  draft: "草稿", verified: "已核证正式版", limited: "已核证受限版", stale: "已过期", legacy: "历史报告，未核实",
};
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const version = z.object({
  factsRevision: hash, reportRevision: hash, policy: z.string().min(1), at: z.string().datetime(),
});
const receipt = z.object({
  schema: z.literal(1), runId: z.string(), round: z.string(),
  verification: version.extend({ ok: z.boolean(), limits: z.array(z.string()) }),
  reviews: version.extend({
    revision: hash, by: z.string().trim().min(1), note: z.string().trim().min(1),
  }).array(),
});
type Receipt = z.infer<typeof receipt>;

function readReceipt(path: string, runId: string, round: string) {
  const text = readTextIfExists(path);
  if (text === null) return undefined;
  try {
    const record = receipt.parse(JSON.parse(text));
    if (record.runId === runId && record.round === round) return record;
  } catch { /* Do not overwrite a receipt we cannot validate. */ }
  return null;
}

function inspect(runDir: string, round: string, config?: SelftestConfig) {
  const charter = charterReview(runDir, round, config);
  const run = loadRunFile(runDir);
  const { factsRevision, reportRevision, legacy, invalidLog } = roundRevision(
    runDir, run, round, charter, config?.database.cleanup_table_order,
  );
  const path = join(runDir, `delivery-${round}.json`);
  const record = readReceipt(path, run.runId, round);
  const verified = record?.verification;
  let status: keyof typeof labels = "draft";
  let reason = "请生成报告并执行严格核证";
  if (invalidLog) {
    status = "stale";
    reason = "步骤日志无法读取，请核对本轮日志后再核证";
  } else if (record === null) {
    status = "stale";
    reason = "核证记录损坏或轮次不符，请核对原始记录";
  } else if (charter.status === "stale") {
    status = "stale";
    reason = "清单需重新确认，变化项为" + charter.changes.join("、");
  } else if (!verified) {
    if (legacy) { status = "legacy"; reason = "未找到本轮严格核证记录"; }
  } else if (verified.policy !== policy || verified.factsRevision !== factsRevision || verified.reportRevision !== reportRevision) {
    status = "stale";
    const change = verified.policy !== policy ? "核证规则" : verified.factsRevision !== factsRevision ? "范围、结果或证据" : "报告或附件";
    reason = change + "有变化，请刷新主报告，重新严格核证并审阅";
  } else if (!verified.ok) {
    reason = "最近一次严格核证未通过";
  } else if (verified.limits.length) {
    status = "limited";
    reason = verified.limits.join("、");
  } else {
    status = "verified";
    reason = "本版严格核证通过";
  }

  const binding = { policy, factsRevision, reportRevision };
  const last = record?.reviews.at(-1);
  // Bind a preview to what the reader saw, including its status, without moving it on identical rechecks.
  const preview = (previous?: Receipt["reviews"][number]) => digest({ ...binding, status, reason, last: previous });
  const revision = preview(last);
  const reportReview: "unreviewed" | "current" | "stale" = !last ? "unreviewed" :
    (status === "verified" || status === "limited") && last.policy === policy &&
    last.factsRevision === factsRevision && last.reportRevision === reportRevision &&
    last.revision === preview(record?.reviews.at(-2)) ? "current" : "stale";
  const delivery = {
    status, label: labels[status], revision, factsRevision, reportRevision, reason, reportReview, charter, invalidLog,
    verifiedAt: verified?.ok ? verified.at : undefined,
    lastReview: last && { at: last.at, by: last.by, note: last.note, revision: last.revision },
  };
  return { runId: run.runId, round, path, delivery, record, binding };
}

export function readDelivery(runDir: string, round: string, config?: SelftestConfig) {
  return inspect(runDir, round, config).delivery;
}

function writeReceipt(path: string, value: Receipt) {
  atomicWriteFile(path, JSON.stringify(receipt.parse(value), null, 2) + "\n", 0o600);
}

export function recordVerification(runDir: string, round: string, config: SelftestConfig,
  expectedRevision: string, result: { ok: boolean; limits: string[] }) {
  const { runId, path, delivery, record, binding } = inspect(runDir, round, config);
  if (record === null) throw new CliError(delivery.reason, 2);
  if (expectedRevision !== delivery.revision) throw new CliError("核证期间材料已变化，请重新核证", 2);
  writeReceipt(path, {
    schema: 1, runId, round, reviews: record?.reviews ?? [],
    verification: { ...binding, ...result, at: new Date().toISOString() },
  });
  return readDelivery(runDir, round, config);
}

export function confirmReport(runDir: string, round: string, config: SelftestConfig,
  input: { revision: string; by: string; note: string }) {
  const { path, delivery, record, binding } = inspect(runDir, round, config);
  if (input.revision !== delivery.revision) throw new CliError("报告版本已变化，请重新预览后审阅", 2);
  if (!record || (delivery.status !== "verified" && delivery.status !== "limited")) {
    throw new CliError("仅可审阅本轮严格核证通过的版本。" + delivery.reason, 2);
  }
  record.reviews.push({ ...binding, ...input, at: new Date().toISOString() });
  writeReceipt(path, record);
  return readDelivery(runDir, round, config);
}
