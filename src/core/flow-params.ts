import { CliError } from "../utils/output.js";

export function flowParams(args: string[] = []) {
  const values = new Map<string, string>();
  for (const raw of args) {
    const split = raw.indexOf("=");
    const name = raw.slice(0, split);
    if (split < 1 || !/^[\w.-]+$/.test(name) || values.has(name)) {
      throw new CliError("Expected unique --params name=value pairs.", 2);
    }
    values.set(name, raw.slice(split + 1));
  }
  return values;
}

export function expandFlow(value: unknown, lookup: (type: string, key: string) => unknown): unknown {
  if (Array.isArray(value)) return value.map(v => expandFlow(v, lookup));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k,v]) => [k, expandFlow(v, lookup)]));
  }
  if (typeof value !== "string") return value;
  const resolve = (type: string, key: string) => {
    const result = lookup(type, key);
    if (result === undefined) throw new CliError("Undefined " + type + " reference: " + key, 2);
    return result;
  };
  const single = /^\{\{(step|param|var):([\w.-]+)\}\}$/.exec(value);
  if (single) return resolve(single[1]!, single[2]!);
  return value.replace(/\{\{(step|param|var):([\w.-]+)\}\}/g, (_, type, key) => {
    const result = resolve(type, key);
    if (typeof result === "object") throw new CliError("Structured values require a whole-field reference.", 2);
    return String(result);
  });
}
