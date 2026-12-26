import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { runInit } from "../src/commands/init.js";
import { nextRound, startRun } from "../src/core/run-store.js";
import type { LiveCodexSession } from "../src/ui-server/codex-bridge.js";
import { createUiServer } from "../src/ui-server/server.js";

it("requires an explicit fresh charter approval for each session and round before execution", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "kit-review-bridge-"));
  runInit({ cwd, blackbox: true });
  const configPath = join(cwd, "alternate.yaml");
  const setTarget = (target: string) => writeFileSync(configPath,
    "project: {name: bridge, repo_mode: none}\nenv: {api_base_url: 'https://" + target + ".invalid'}\n");
  setTarget("first");
  const turnsFile = join(cwd, "turns.jsonl");
  const agent = join(cwd, "agent.mjs");
  writeFileSync(agent, `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === "initialize") send({ id, result: {} });
      if (method === "thread/start") send({ id, result: { thread: { id: "thread-" + id } } });
      if (method === "turn/start") {
        appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify(params.input.at(-1).text) + "\\n");
        const turn = { id: "turn-" + id, status: "completed" };
        send({ id, result: { turn } });
        send({ method: "turn/completed", params: { threadId: params.threadId, turn } });
      }
    }`);
  const turns = () => readFileSync(turnsFile, "utf8").trim().split("\n").map(s => JSON.parse(s) as string);
  const server = createUiServer({ cwd, configPath, codexBin: process.execPath, codexArgs: [agent] });
  try {
    const { url } = await server.start(0);
    const post = (path: string, body: object) => fetch(url + "/api/codex/sessions" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const launch = async (input: object) => {
      const res = await post("", input);
      expect(res.status).toBe(201);
      const { session } = await res.json() as { session: LiveCodexSession };
      return "/" + session.sessionId;
    };
    const idle = (path: string) => vi.waitFor(async () => {
      const res = await fetch(url + "/api/codex/sessions" + path);
      const { session } = await res.json() as { session: LiveCodexSession };
      expect(session.status).toMatch(/^waiting_(user|gate1)$/);
      return session;
    });
    const session = await launch({ mode: "new" });
    const runsDir = join(cwd, "selftest", "runs");
    const { runId, runDir } = startRun({ runsDir, slug: "review", env: "local", branch: "dev", commit: "abc" });
    const path = join(runDir, "charter.md");
    const receipt = join(runDir, "charter-review-R1.json");
    const charter = "| 用例 | 预期来源 | 写操作 |\n| --- | --- | --- |\n| SC-01 | PRD | 否 |\n";
    writeFileSync(path, charter);
    const draft = await idle(session);
    expect(draft.stage).toBe("gate1");
    expect(draft.disk.charterScope?.env).toContain("first.invalid");
    const approval = { runId, round: "R1", by: "小姚", note: "核对范围", revision: draft.disk.charterRevision };
    for (const text of ["补充权限条件", "确认清单，继续执行"]) {
      expect((await post(session + "/message", { text })).status).toBe(200);
      expect((await idle(session)).stage).toBe("gate1");
      expect(turns().at(-1)).toContain("禁止开始执行");
    }
    const confirm = (fields: object) => post(session + "/confirm-charter", { ...approval, ...fields });
    expect((await confirm({ by: "" })).status).toBe(400);
    expect((await confirm({ note: "password=fake123" })).status).toBe(409);
    expect((await confirm({ round: "R2" })).status).toBe(409);
    setTarget("next");
    expect((await confirm({})).status).toBe(409);
    const revision = (await idle(session)).disk.charterRevision;
    writeFileSync(path, charter.replace("否", "是"));
    expect((await confirm({ revision })).status).toBe(409);
    expect(existsSync(receipt)).toBe(false);
    expect(turns()).toHaveLength(3);

    const fresh = (await idle(session)).disk;
    expect(fresh.charterScope?.env).toContain("next.invalid");
    expect(fresh.charterScope?.writes).toEqual(["SC-01"]);
    expect((await confirm({ revision: fresh.charterRevision })).status).toBe(200);
    expect((await idle(session)).stage).toBe("executing");
    expect(turns().at(-1)).toContain("工作台已确认");
    expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject([
      { by: "小姚", note: "核对范围", revision: fresh.charterRevision },
    ]);
    expect((await confirm({ revision: fresh.charterRevision })).status).toBe(409);
    expect(turns()).toHaveLength(4);
    writeFileSync(path, charter);
    expect(await idle(session)).toMatchObject({ stage: "gate1", status: "waiting_gate1" });
    writeFileSync(path, charter.replace("否", "是"));
    const rerun = await launch({ mode: "rerun", rerunRunId: runId, reuseCharter: true });
    expect((await idle(rerun)).disk.charterRevision).toBeNull();
    nextRound({ runsDir, runId, commit: "def" });
    expect(await idle(rerun)).toMatchObject({ stage: "gate1", disk: { linkedRound: "R2" } });
    expect((await post(rerun + "/confirm-charter", {
      ...approval, round: "R2", revision: fresh.charterRevision,
    })).status).toBe(409);
    expect(existsSync(join(runDir, "charter-review-R2.json"))).toBe(false);
  } finally {
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
