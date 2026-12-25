import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFile, findPackageRoot } from "../utils/fs.js";

function digest(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function skills(dir: string): string {
  const hash = createHash("sha256");
  for (const name of readdirSync(dir, {withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))) {
    const path = join(dir,name.name);
    if (name.isDirectory() || name.isFile()) hash.update(name.name+"\0").update(name.isDirectory()?skills(path):digest(path));
  }
  return hash.digest("hex");
}

function fingerprint(root:string, driver?:string) {
  const command = (cmd:string, args:string[])=>{
    try { return execFileSync(cmd,args,{cwd:root,encoding:"utf8",timeout:2500,stdio:["ignore","pipe","ignore"]}).trim(); }
    catch { return null; }
  };
  const head=command("git",["rev-parse","HEAD"]);
  const status=head ? command("git",["status","--porcelain"]) : null;
  return {head,dirty:status===null?null:!!status,
    agentBrowser:driver==="agent-browser" ? command("agent-browser",["--version"]) : undefined};
}

const checked = new Set<string>();
// Sample once per process/round, before the first logged step. Never edit a sealed run on read.
export function observeTool(dir:string,round:string,driver?:string,initial=false,root?:string) {
  const path=join(dir,"tool-fingerprint-"+round+".json");
  if (!initial && (!existsSync(path) || checked.has(path))) return;
  try {
    root ??= findPackageRoot();
    const history = existsSync(path) ? JSON.parse(readFileSync(path,"utf8")) : [];
    const previous=history.at(-1);
    const cli=join(root,"dist","cli.js");
    const cliSha256=digest(existsSync(cli)?cli:fileURLToPath(import.meta.url));
    const skillSha256=skills(join(root,"skills","selftest"));
    if (!previous || previous.cliSha256!==cliSha256 || previous.skillSha256!==skillSha256) {
      history.push({at:new Date().toISOString(),cliSha256,skillSha256,...fingerprint(root,driver)});
      atomicWriteFile(path,JSON.stringify(history,null,2)+"\n",0o600);
      if (previous) process.stderr.write("[WARN] selftest CLI or packaged Skill changed during this round. Review "+path+"\n");
    }
    if (!initial) checked.add(path);
  } catch {
    process.stderr.write("[WARN] Could not record tool fingerprint for "+round+"\n");
  }
}
