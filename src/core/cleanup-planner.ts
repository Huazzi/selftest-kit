import type { RunFile, RunRecord, UnregisteredRecord } from "./schemas.js";

export interface TableCleanupGroup {
  table: string;
  ids: string[];
  statement: string;
}

export interface CleanupPlan {
  blocked: boolean;
  runId: string;
  round: string;
  groups: TableCleanupGroup[];
  totalRows: number;
  unregistered: UnregisteredRecord[];
  warnings: string[];
  sql: string;
}

const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_$.]*$/;

function quoteSqlId(id: string): string {
  if (/^\d+$/.test(id)) {
    return id;
  }
  const escaped = id.replaceAll("'", "''");
  return `'${escaped}'`;
}

function validateTableIdentifier(table: string): void {
  if (!SAFE_IDENT_RE.test(table)) {
    throw new Error(`Unsafe table identifier in run.json: "${table}"`);
  }
}

/**
 * Topologically sorts tables so child tables are always deleted before parent tables.
 * Uses both explicit `record.parent` ("parent_table:id") relationships and optional
 * `configuredTableOrder` (child-first order from config.yaml).
 */
export function sortTablesChildFirst(
  records: RunRecord[],
  configuredTableOrder: string[],
): { ordered: string[]; conflict?: string } {
  const tableSet = new Set(records.map(r => r.table));
  const tables = [...tableSet];
  tables.forEach(validateTableIdentifier);

  // Edge u -> v means "delete u BEFORE v" (u is child, v is parent)
  const edges = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();

  for (const t of tables) {
    edges.set(t, new Set());
    inDegree.set(t, 0);
  }

  const addEdge = (child: string, parent: string) => {
    if (child === parent) return;
    if (!tableSet.has(child) || !tableSet.has(parent)) return;
    const adj = edges.get(child)!;
    if (!adj.has(parent)) {
      adj.add(parent);
      inDegree.set(parent, (inDegree.get(parent) ?? 0) + 1);
    }
  };

  // 1. Derive child -> parent edges from run.json parent pointers
  for (const rec of records) {
    if (!rec.parent) continue;
    const colonIdx = rec.parent.indexOf(":");
    if (colonIdx <= 0) continue;
    const parentTable = rec.parent.slice(0, colonIdx).trim();
    addEdge(rec.table, parentTable);
  }

  // Both sources are constraints. Dropping a contradictory edge would hide a
  // conflict in a two-table cycle that a longer cycle correctly exposes.
  const orderIndex = new Map<string, number>();
  configuredTableOrder.forEach((t, idx) => orderIndex.set(t, idx));
  const configuredInScope = configuredTableOrder.filter((t) => tableSet.has(t));
  for (let i = 0; i < configuredInScope.length - 1; i += 1) {
    const earlier = configuredInScope[i]!;
    const later = configuredInScope[i + 1]!;
    addEdge(earlier, later);
  }

  // Kahn's algorithm with deterministic priority (configured order, then alphabetical)
  const compareTie = (a: string, b: string) => {
    const ia = orderIndex.get(a) ?? Number.MAX_SAFE_INTEGER;
    const ib = orderIndex.get(b) ?? Number.MAX_SAFE_INTEGER;
    if (ia !== ib) return ia - ib;
    return a.localeCompare(b);
  };

  const queue = tables
    .filter((t) => (inDegree.get(t) ?? 0) === 0)
    .sort(compareTie);
  const ordered: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    ordered.push(current);
    for (const next of edges.get(current) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) {
        queue.push(next);
        queue.sort(compareTie);
      }
    }
  }

  if (ordered.length < tables.length) {
    // Include the remaining constraints, not an executable partial order.
    // Tables downstream of the cycle can also be waiting on these edges.
    const remaining = tables.filter(t => inDegree.get(t)! > 0).sort(compareTie);
    const constraints = remaining.flatMap(t => [...edges.get(t)!].map(parent => `${t} -> ${parent}`));
    return {
      ordered: [],
      conflict: `BLOCKED: circular table dependency (${constraints.join(", ")}). Check record.parent and database.cleanup_table_order (child first), then rerun selftest cleanup gen.`,
    };
  }

  return { ordered };
}

export function planCleanup(
  runFile: RunFile,
  roundName: string,
  configuredTableOrder: string[] = [],
  now = new Date(),
): CleanupPlan {
  const roundRecords = runFile.records.filter((r) => r.round === roundName);
  const roundUnregistered = runFile.unregistered.filter(
    (u) => u.round === roundName && !u.resolution,
  );
  const { ordered, conflict } = roundUnregistered.length
    ? { ordered: [], conflict: "BLOCKED: unresolved ledger exceptions. Review with record list and record correct." }
    : sortTablesChildFirst(roundRecords, configuredTableOrder);
  if (conflict) {
    const lines = roundUnregistered.map(u =>
      "-- [UNREGISTERED] table=" + u.table + " case=" + u.case + " reason=" + u.reason,
    );
    return {
      blocked: true, runId: runFile.runId, round: roundName, groups: [], totalRows: 0,
      unregistered: roundUnregistered, warnings: [conflict],
      sql: ["-- " + conflict, ...lines.map(line => line.replace(/[\r\n\u2028\u2029]/g, " "))].join("\n") + "\n",
    };
  }

  const idsByTable = new Map<string, string[]>();
  for (const rec of roundRecords) {
    const list = idsByTable.get(rec.table) ?? [];
    if (!list.includes(rec.id)) {
      list.push(rec.id);
    }
    idsByTable.set(rec.table, list);
  }

  const groups: TableCleanupGroup[] = ordered.map((table) => {
    const ids = idsByTable.get(table)!;
    const inList = ids.map(quoteSqlId).join(", ");
    const statement = `DELETE FROM ${table} WHERE id IN (${inList});`;
    return { table, ids, statement };
  });

  const totalRows = groups.reduce((acc, g) => acc + g.ids.length, 0);

  const headerLines = [
    `-- ============================================================================`,
    `-- selftest-kit cleanup script (MANUAL REVIEW REQUIRED BEFORE EXECUTION)`,
    `-- runId: ${runFile.runId} | round: ${roundName} | env: ${runFile.env}`,
    `-- generatedAt: ${now.toISOString()}`,
    `-- total registered rows: ${totalRows}`,
    `-- RULE: Strictly scoped by WHERE id IN (...). NEVER use LIKE prefix cleanup.`,
    `-- ============================================================================`,
  ];

  if (groups.length > 0) {
    headerLines.push("-- Expected deletion counts (child tables first):");
    for (const g of groups) {
      headerLines.push(`--   ${g.table}: ${g.ids.length} row(s)`);
    }
  } else {
    headerLines.push("-- No registered write records for this round.");
  }

  const sqlBlocks = [headerLines.join("\n")];
  if (groups.length > 0) {
    sqlBlocks.push("BEGIN;");
    for (const g of groups) {
      sqlBlocks.push(`-- ${g.table} (${g.ids.length} row(s))\n${g.statement}`);
    }
    sqlBlocks.push(
      "-- Verify affected row counts match the summary above, then COMMIT (or ROLLBACK).\n-- COMMIT;",
    );
  }

  return {
    blocked: false,
    runId: runFile.runId,
    round: roundName,
    groups,
    totalRows,
    unregistered: roundUnregistered,
    warnings: [],
    sql: `${sqlBlocks.join("\n\n")}\n`,
  };
}
