export class CliError extends Error {
  public readonly exitCode: number;
  public readonly details?: unknown;

  constructor(message: string, exitCode = 1, details?: unknown) {
    super(message);
    this.name = "CliError";
    this.exitCode = exitCode;
    this.details = details;
  }
}

export function formatResult<T>(payload: T, formatHuman: (data: T) => string, jsonMode: boolean): string {
  return (jsonMode ? JSON.stringify(payload, null, 2) : formatHuman(payload)) + "\n";
}

export function emitResult<T>(
  payload: T,
  formatHuman: (data: T) => string,
  jsonMode: boolean,
): void {
  process.stdout.write(formatResult(payload, formatHuman, jsonMode));
}

export function formatCliError(err: CliError, jsonMode: boolean): string {
  return formatResult({
    ok: false, error: err.message, exitCode: err.exitCode,
    ...(err.details !== undefined ? { details: err.details } : {}),
  }, () => "Error: " + err.message, jsonMode);
}

export function emitError(err: unknown, jsonMode: boolean): number {
  if (err instanceof CliError) {
    process.stderr.write(formatCliError(err, jsonMode));
    return err.exitCode;
  }

  const message = err instanceof Error ? err.message : String(err);
  if (jsonMode) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: message, exitCode: 1 }, null, 2)}\n`,
    );
  } else {
    process.stderr.write(`Error: ${message}\n`);
  }
  return 1;
}
