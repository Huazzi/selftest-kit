import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { apiRequestCommand } from "../src/commands/api.js";
import { runInit } from "../src/commands/init.js";
import { briefBody, networkReceipt } from "../src/core/receipt.js";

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
