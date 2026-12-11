import { spawn } from "node:child_process";
import { createUiServer } from "../ui-server/server.js";

function openBrowserUrl(url: string): void {
  const platform = process.platform;
  try {
    if (platform === "darwin") {
      spawn("open", [url], { stdio: "ignore", detached: true }).unref();
    } else if (platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], {
        stdio: "ignore",
        detached: true,
      }).unref();
    } else {
      spawn("xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    }
  } catch {
    // Non-fatal: user can still open URL manually
  }
}

export async function runUiCommand(params: {
  cwd: string;
  configPath?: string;
  workspaceRoot?: string;
  port: number;
  openBrowser: boolean;
}): Promise<void> {
  const instance = createUiServer({
    cwd: params.cwd,
    configPath: params.configPath,
    workspaceRoot: params.workspaceRoot,
  });

  const started = await instance.start(params.port);
  process.stdout.write(
    [
      `selftest ui listening on ${started.url} (loopback only: 127.0.0.1)`,
      `Workspace cwd: ${params.cwd}`,
      `Press Ctrl+C to stop.`,
    ].join("\n") + "\n",
  );

  if (params.openBrowser) {
    openBrowserUrl(started.url);
  }

  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.stdout.write("\nStopping selftest ui...\n");
      void instance.close().finally(() => resolve());
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}
