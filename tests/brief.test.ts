import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { apiRequestCommand, formatApiResult } from "../src/commands/api.js";
import { runInit } from "../src/commands/init.js";
import { briefBody, networkReceipt } from "../src/core/receipt.js";
import { containsSecret } from "../src/core/sanitizer.js";

it("masks generation handles in both network evidence and projections without hiding business status", () => {
  const data = { generationToken: "private-handle", versionToken: "business-version", status: "FAILED" };
  const raw = { url: "https://demo.test/practice", postData: { generation_token: "private-handle", expectedToken: "private-retry" },
    responseBody: JSON.stringify({ data }) };
  const receipt = networkReceipt(raw, { pick: ["data.generationToken"], requestPick: ["generation_token"] });
  expect(JSON.stringify(receipt)).not.toContain("private-handle");
  expect(receipt.evidence).toMatchObject({ request: { generation_token: "[REDACTED]", expectedToken: "[REDACTED]" },
    response: { data: { ...data, generationToken: "[REDACTED]" } } });
  expect(containsSecret(raw.responseBody)).toBe(true);
  expect(containsSecret(JSON.stringify({ expectedToken: "private-retry" }))).toBe(true);
  expect(containsSecret(JSON.stringify(receipt))).toBe(false);
});

it("keeps full redacted evidence independent of the projected API receipt and assertions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "brief-"));
  try {
    runInit({ cwd, projectName: "brief", blackbox: true });
    const options = { cwd, pathOrUrl: "http://localhost/tasks", brief: true,
      rows: "data.list", fields: ["id","time"], pick: ["data.total"], maxItems: 1,
      expectJson: ["data.list.1.id=2"], fetchImpl: async () => Response.json({
        data: { total: 2, list: [{ id: 1, time: null, token: "secret" }, { id: 2, time: 10 }] },
      }) };
    await expect(apiRequestCommand(options)).rejects.toThrow(/evidence/);
    const result = await apiRequestCommand({ ...options, savePath: "proof.json" });
    expect(result.ok).toBe(true);
    expect(result.responseBody).toMatchObject({ count: 2, shown: 1, items: [[1,null]], data: { "data.total": 2 } });
    const proof = readFileSync(result.evidencePath!, "utf8");
    expect(proof).not.toContain("secret");
    expect(JSON.parse(proof).response.body.data.list).toHaveLength(2);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("keeps a 60-row #exists check out of brief receipts but preserves evidence and failures", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "brief-list-"));
  try {
    runInit({ cwd, projectName: "brief", blackbox: true });
    const list = Array.from({ length: 60 }, (_, id) => ({ id, description: "detail".repeat(100) }));
    const note = "行".repeat(85) + ".";
    const options = { cwd, pathOrUrl: "http://localhost/tasks",
      expectJson: ["code=200", "data.list#exists", "data.list#len=60", "note#exists", "longNote#exists"],
      fetchImpl: async () => Response.json({ code: 200, data: { list }, note, longNote: note + "." }) };
    const full = await apiRequestCommand(options);
    const result = await apiRequestCommand({ ...options, savePath: "proof.json",
      brief: true, rows: "data.list", fields: ["id"], maxItems: 2 });
    expect(result.ok).toBe(true);
    expect(result.assertions[0]).toEqual(full.assertions[0]);
    expect(result.assertions[2]).toEqual(full.assertions[2]);
    expect(result.assertions[1]).toMatchObject({ expression: "data.list#exists", passed: true,
      actual: expect.stringMatching(/omitted.*bytes/) });
    expect(result.assertions[3]?.actual).toBe(note);
    expect(result.assertions[4]?.actual).toContain("omitted 257 bytes");
    expect(result.responseBody).toMatchObject({ count: 60, shown: 2, items: [[0], [1]] });
    for (const text of [JSON.stringify(result), formatApiResult(result)]) {
      expect(text.length).toBeLessThan(2000);
      expect(text).toContain(result.evidencePath);
    }
    const proof = JSON.parse(readFileSync(result.evidencePath!, "utf8"));
    expect(proof.response.body.data.list).toEqual(list);
    expect(proof.assertions).toEqual(full.assertions);
    expect(full.assertions[1]?.actual).toEqual(JSON.stringify(list));
    const failed = await apiRequestCommand({ ...options, brief: true, savePath: "failed.json",
      expectJson: ["data.list#empty"] });
    expect(failed.ok).toBe(false);
    expect(failed.assertions[0]).toMatchObject({ passed: false, actual: JSON.stringify(list) });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("evaluates raw JSON but redacts assertion values in both receipts and saved evidence", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "brief-redacted-"));
  try {
    runInit({ cwd, projectName: "brief", blackbox: true });
    const data = { list: [{ accessToken: "private-value" }], secret: { inner: [{ id: "private-id" }] },
      phone: "13800138000", versionToken: "business-value" };
    for (const brief of [false, true]) {
      const result = await apiRequestCommand({ cwd, pathOrUrl: "http://localhost/tasks", brief,
        savePath: "proof.json", fetchImpl: async () => Response.json({ data }),
        expectJson: ["data.list#exists", "data.list.0.accessToken=private-value", "data.secret.inner.0.id#exists",
          "data.phone=13800138000", "data.versionToken#exists", "data.secret.inner.0.id!=private-id"] });
      expect(result.assertions.map(a => a.passed)).toEqual([true, true, true, true, true, false]);
      for (const text of [JSON.stringify(result), formatApiResult(result), readFileSync(result.evidencePath!, "utf8")]) {
        expect(text).not.toMatch(/private-value|private-id|13800138000/);
        expect(text).toContain("[REDACTED]");
        expect(text).toContain("138****8000");
        expect(text).toContain("business-value");
      }
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

it("removes network headers and queries and keeps precise IDs and row order", () => {
  const item = { url: "https://demo.test/tasks?token=secret", headers: { Cookie: "secret" },
    postData: '{"password":"secret","start":2}', responseBody: '{"list":[{"id":999999999999999999},{"id":3}]}',
    requestId: "1.2", status: 200 };
  const result = networkReceipt(item, { rows: "list", fields: ["id"], requestPick: ["start"] });
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(result.summary).toMatchObject({ request: { start: 2 }, body: { items: [["999999999999999999"],[3]] } });
  expect(result.evidence).toMatchObject({ request: { start: 2 } });
  expect(networkReceipt({ requests: [item] }, {}).summary).toMatchObject({ count: 1, latest: [{id: "1.2"}] });
});

it("distinguishes absent projected fields from null only in shown rows", () => {
  const opts = { rows: "list", fields: ["v", "obj.t"], maxItems: 3 };
  const result = briefBody({ list: [{ v: null }, { obj: { t: false } }, { v: 0 }, {}] }, opts);
  expect(result).toMatchObject({ count: 4, shown: 3, items: [[null,null],[null,false],[0,null]],
    missingFields: { v: [1], "obj.t": [0,2] } });
  expect(briefBody({ list: [{ v: null, obj: { t: null } }] }, opts)).not.toHaveProperty("missingFields");
  expect(briefBody({}, opts)).toMatchObject({ missingArray: "list" });
});

it("separates evicted bodies, non-JSON, missing paths and empty rows",()=>{
  const read=(responseBody?:string)=>networkReceipt({url:"https://demo.test/t",responseBody},{rows:"list",fields:["id"]}).summary;
  expect(read()).toMatchObject({bodyStatus:"unavailable"});
  expect(read("html")).toMatchObject({bodyStatus:"non-json"});
  expect(read("{}")).toMatchObject({body:{missingArray:"list"}});
  expect(read('{"list":[]}')).toMatchObject({body:{count:0}});
});
