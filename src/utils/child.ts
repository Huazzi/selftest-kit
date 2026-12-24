import { spawn, spawnSync } from "node:child_process";

// Forward both streams with backpressure. Never buffer an entire snapshot or
// replace an interactive terminal with a pipe just to measure its output.
export async function runForwarded(cmd: string, args: string[], cwd: string, measure: boolean) {
  if (!measure || process.stdout.isTTY || process.stderr.isTTY) {
    const child = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: false });
    return { status: child.status, error: child.error, bytes: undefined };
  }
  const child = spawn(cmd, args, { cwd, stdio: ["inherit", "pipe", "pipe"], shell: false });
  let bytes = 0;
  let error: Error | undefined;
  child.on("error", err => { error = err; });
  for (const [stream, dest] of [[child.stdout, process.stdout], [child.stderr, process.stderr]] as const) {
    stream.on("data", (chunk: Buffer) => { bytes += chunk.length; });
    stream.pipe(dest, { end: false });
  }
  const status = await new Promise<number | null>(resolve => child.once("close", resolve));
  return { status, error, bytes };
}
