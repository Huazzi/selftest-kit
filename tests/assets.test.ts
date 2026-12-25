import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { bootstrap } from "../src/commands/assets-bootstrap.js";
import { loadConfig } from "../src/core/config.js";
import { candidate, findAssets, readAssets, saveAsset } from "../src/core/assets.js";
import { runPreflight } from "../src/commands/preflight.js";

let cwd:string,root:string;
beforeEach(()=>{
  cwd=mkdtempSync(join(tmpdir(),"assets-"));
  root=join(cwd,"selftest");
  mkdirSync(join(root,"auth"),{recursive:true});
  writeFileSync(join(root,"config.yaml"),[
    "project: { name: demo, repo_mode: none }",
    "execution: { assets: { enabled: true, capture: true } }",
    "env: { api_base_url: 'https://demo.test', frontend_base_url: 'https://demo.test' }",
    "browser: { roles: { teacher: { state_file: './selftest/auth/teacher.json' } } }",
  ].join("\n"));
  writeFileSync(join(root,"auth/teacher.json"),'{"cookies":[],"origins":[]}');
});
afterEach(()=>rmSync(cwd,{recursive:true,force:true}));

it("keeps bootstrap offline, repeatable, and respects none mode and previously verified contents",async()=>{
  writeFileSync(join(cwd,"router.ts"),"const route={path:'/tasks'}");
  writeFileSync(join(cwd,"Demo.java"),'@RequestMapping("/tasks") class Test { @PostMapping("/create") void action() {} }');
  writeFileSync(join(root,"auth/demo.json"),"do not copy this secret");
  const cfg=loadConfig(cwd);
  expect(bootstrap(cfg,{repoScan:true,dryRun:true}).created).toEqual(["accounts"]);
  expect(existsSync(join(root,"assets"))).toBe(false);
  cfg.config.project.repo_mode="single";
  expect(bootstrap(cfg,{repoScan:true}).created).toContain("routes");
  expect(findAssets(root,{api:"/tasks/create"})).toHaveLength(1);
  expect(findAssets(root,{route:"/tasks"})[0]?.id).toBe("routes");
  expect(findAssets(root,{role:"demo"})[0]?.id).toBe("accounts");
  expect(bootstrap(cfg,{repoScan:true}).created).toEqual([]);
  const verified=candidate("knowledge","routes","manual","入口","/custom");
  verified.meta.status="verified";
  saveAsset(root,verified);
  expect(bootstrap(cfg,{repoScan:true}).skipped).toContain("routes");
  expect(readAssets(root).find(a=>a.meta.id==="routes")?.content).toBe("/custom");
  expect((await runPreflight({cwd,capabilities:[],skipHttp:true})).assets?.verified).toBe(1);
  expect(readFileSync(join(root,"assets/catalog.md"),"utf8")).toContain("verified");
});
