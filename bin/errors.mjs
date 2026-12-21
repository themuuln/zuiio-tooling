#!/usr/bin/env node
/**
 * zuiio-errors: triage CLI for the shared error-inbox Worker D1 database.
 *
 * Zero external dependencies. Queries error-inbox D1 via `cf d1 query`
 * (falling back to `wrangler d1 execute --remote`), or via HTTP when both
 * ERROR_INBOX_URL and ERROR_INBOX_TOKEN are set.
 *
 * Usage:
 *   zuiio-errors summary
 *   zuiio-errors list [--source <src>] [--status new|seen|fixed|ignored|all] [--limit 30] [--json]
 *   zuiio-errors show <id>
 *   zuiio-errors status <id...> <new|seen|fixed|ignored> [--note "..."]
 *   zuiio-errors fix <id...> [--note "..."]
 *   zuiio-errors fix-all --source <src> [--note "..."]
 *   zuiio-errors ignore <id...> [--note "..."]
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_D1_ID =
  process.env.ERROR_INBOX_D1_ID || "eb3f109d-09fc-441d-8e07-d51c6558cca8";
export const VALID_STATUSES = new Set(["new", "seen", "fixed", "ignored"]);
const MAX_LIMIT = 200;

export function escapeSqlString(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

export function parsePositiveInt(raw, label) {
  if (!/^\d+$/.test(String(raw))) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${label}: ${raw}`);
  }
  return n;
}

export function parseStatus(raw, allowAll = false) {
  const s = String(raw ?? "").toLowerCase();
  if (allowAll && s === "all") return "all";
  if (!VALID_STATUSES.has(s)) {
    throw new Error(
      `Invalid status "${raw}". Expected one of: new, seen, fixed, ignored${allowAll ? ", all" : ""}`,
    );
  }
  return s;
}

function validateSource(raw) {
  const s = String(raw ?? "").trim();
  if (!s || s.length > 120 || !/^[A-Za-z0-9._:/-]+$/.test(s)) {
    throw new Error(`Invalid source: ${raw}`);
  }
  return s;
}

export function buildSql(parsed) {
  switch (parsed.cmd) {
    case "summary":
      return "SELECT source, status, COUNT(*) AS cnt, MIN(created_at) AS first_seen, MAX(created_at) AS last_seen FROM errors GROUP BY source, status ORDER BY last_seen DESC";
    case "list": {
      const clauses = [];
      if (parsed.source) clauses.push(`source = ${escapeSqlString(parsed.source)}`);
      if (parsed.status && parsed.status !== "all") {
        clauses.push(`status = ${escapeSqlString(parsed.status)}`);
      }
      const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
      return `SELECT id, ts, source, status, substr(message, 1, 140) AS message, context_json, resolution_note, created_at FROM errors${where} ORDER BY id DESC LIMIT ${parsed.limit}`;
    }
    case "show":
      return `SELECT id, ts, source, status, message, stack, context_json, resolution_note, created_at, updated_at FROM errors WHERE id = ${parsed.id}`;
    case "update": {
      const setParts = [
        `status = ${escapeSqlString(parsed.status)}`,
        "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
      ];
      if (parsed.note !== undefined) {
        setParts.push(`resolution_note = ${escapeSqlString(parsed.note)}`);
      }
      return `UPDATE errors SET ${setParts.join(", ")} WHERE id IN (${parsed.ids.join(", ")})`;
    }
    case "fix-all": {
      const setParts = [
        "status = 'fixed'",
        "updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
      ];
      if (parsed.note !== undefined) {
        setParts.push(`resolution_note = ${escapeSqlString(parsed.note)}`);
      }
      return `UPDATE errors SET ${setParts.join(", ")} WHERE source = ${escapeSqlString(parsed.source)} AND status IN ('new', 'seen')`;
    }
    default:
      throw new Error(`Unsupported command: ${parsed.cmd}`);
  }
}

export function parseArgs(argv) {
  const args = [...argv];
  const cmd = args.shift() ?? "summary";
  if (cmd === "-h" || cmd === "--help" || cmd === "help") {
    return { cmd: "help" };
  }

  let source;
  let status;
  let limit = 30;
  let json = false;
  let note;
  const positional = [];

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--source") {
      source = validateSource(args[++i]);
    } else if (a === "--status") {
      status = parseStatus(args[++i], true);
    } else if (a === "--limit") {
      limit = Math.min(MAX_LIMIT, parsePositiveInt(args[++i], "limit"));
    } else if (a === "--note") {
      const val = args[++i];
      if (val === undefined) throw new Error("--note requires a value");
      note = val;
    } else if (a === "--json") {
      json = true;
    } else if (a.startsWith("-")) {
      throw new Error(`Unknown flag: ${a}`);
    } else {
      positional.push(a);
    }
  }

  switch (cmd) {
    case "summary":
      return { cmd: "summary", json };
    case "list":
      return { cmd: "list", source, status: status ?? "all", limit, json };
    case "show": {
      if (positional.length !== 1) throw new Error("Usage: zuiio-errors show <id>");
      return { cmd: "show", id: parsePositiveInt(positional[0], "id"), json };
    }
    case "status": {
      if (positional.length < 2) {
        throw new Error("Usage: zuiio-errors status <id...> <new|seen|fixed|ignored> [--note \"...\"]");
      }
      const targetStatus = parseStatus(positional.pop(), false);
      const ids = positional.map((id) => parsePositiveInt(id, "id"));
      return { cmd: "update", ids, status: targetStatus, note, json };
    }
    case "fix": {
      if (positional.length < 1) {
        throw new Error("Usage: zuiio-errors fix <id...> [--note \"...\"]");
      }
      const ids = positional.map((id) => parsePositiveInt(id, "id"));
      return { cmd: "update", ids, status: "fixed", note, json };
    }
    case "ignore": {
      if (positional.length < 1) {
        throw new Error("Usage: zuiio-errors ignore <id...> [--note \"...\"]");
      }
      const ids = positional.map((id) => parsePositiveInt(id, "id"));
      return { cmd: "update", ids, status: "ignored", note, json };
    }
    case "fix-all": {
      if (!source) {
        throw new Error("Usage: zuiio-errors fix-all --source <src> [--note \"...\"]");
      }
      return { cmd: "fix-all", source, note, json };
    }
    default:
      throw new Error(`Unknown command "${cmd}". Run "zuiio-errors help" for usage.`);
  }
}

function findCfCommand() {
  const candidates = [
    process.env.CF_BIN,
    "cf",
    path.resolve(process.cwd(), "node_modules/.bin/cf"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../zuiio-orkh/node_modules/.bin/cf"),
  ].filter(Boolean);

  for (const bin of candidates) {
    if (bin === "cf") {
      try {
        execFileSync("cf", ["--version"], { stdio: "ignore" });
        return { bin: "cf", prefix: [] };
      } catch {
        continue;
      }
    }
    if (existsSync(bin)) {
      return { bin, prefix: [] };
    }
  }
  return null;
}

function parseJsonPayload(output) {
  const trimmed = output.trim();
  const start = trimmed.search(/[\[{]/);
  if (start === -1) {
    throw new Error(`Unexpected CLI output (no JSON): ${trimmed.slice(0, 200)}`);
  }
  const parsed = JSON.parse(trimmed.slice(start));
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!entry || entry.success === false) {
    throw new Error(`D1 query failed: ${JSON.stringify(entry)}`);
  }
  return {
    results: entry.results ?? [],
    changes: entry.meta?.changes ?? 0,
  };
}

function runD1Query(sql) {
  const cf = findCfCommand();
  if (cf) {
    const out = execFileSync(cf.bin, [...cf.prefix, "d1", "query", DEFAULT_D1_ID, "--sql", sql], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parseJsonPayload(out);
  }
  const out = execFileSync(
    "wrangler",
    ["d1", "execute", DEFAULT_D1_ID, "--remote", "--json", "--command", sql],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return parseJsonPayload(out);
}

async function runHttpCommand(parsed) {
  const baseUrl = process.env.ERROR_INBOX_URL.replace(/\/+$/, "");
  const token = process.env.ERROR_INBOX_TOKEN;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
  if (parsed.cmd === "list" || parsed.cmd === "summary") {
    const qs = new URLSearchParams();
    if (parsed.source) qs.set("source", parsed.source);
    if (parsed.status && parsed.status !== "all") qs.set("status", parsed.status);
    if (parsed.limit) qs.set("limit", String(parsed.limit));
    const res = await fetch(`${baseUrl}/errors?${qs.toString()}`, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const body = await res.json();
    const rows = Array.isArray(body) ? body : body.errors ?? body.results ?? [];
    return { results: rows, changes: 0 };
  }
  if (parsed.cmd === "show") {
    const res = await fetch(`${baseUrl}/errors/${parsed.id}`, { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    const row = await res.json();
    return { results: row ? [row] : [], changes: 0 };
  }
  if (parsed.cmd === "update") {
    let changes = 0;
    for (const id of parsed.ids) {
      const res = await fetch(`${baseUrl}/errors/${id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          status: parsed.status,
          ...(parsed.note !== undefined ? { resolution_note: parsed.note } : {}),
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
      changes += 1;
    }
    return { results: [], changes };
  }
  throw new Error(`Command "${parsed.cmd}" requires D1 mode (unset ERROR_INBOX_URL/TOKEN).`);
}

function printHelp() {
  console.log(`Usage: zuiio-errors <command> [options]

Commands:
  summary                                               Group errors by source & status
  list [--source S] [--status new|seen|fixed|ignored|all] [--limit N] [--json]
  show <id> [--json]                                    Show full error row and stack
  status <id...> <new|seen|fixed|ignored> [--note "..."]
  fix <id...> [--note "..."]                            Mark error(s) fixed
  fix-all --source <src> [--note "..."]                 Mark all new/seen errors for source fixed
  ignore <id...> [--note "..."]                         Mark error(s) ignored

Environment:
  ERROR_INBOX_D1_ID   Override D1 database ID (default: ${DEFAULT_D1_ID})
  ERROR_INBOX_URL     Optional HTTP base URL (requires ERROR_INBOX_TOKEN)
  ERROR_INBOX_TOKEN   Optional bearer token for HTTP mode
  CF_BIN              Optional path to cf CLI binary`);
}

function printTable(rows, columns) {
  if (rows.length === 0) {
    console.log("(no rows)");
    return;
  }
  const widths = columns.map((col) =>
    Math.max(col.label.length, ...rows.map((r) => String(r[col.key] ?? "").length)),
  );
  const line = (vals) => vals.map((v, i) => String(v ?? "").padEnd(widths[i])).join(" | ");
  console.log(line(columns.map((c) => c.label)));
  console.log(widths.map((w) => "-".repeat(w)).join("-+-"));
  for (const r of rows) {
    console.log(line(columns.map((c) => r[c.key] ?? "")));
  }
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.cmd === "help") {
    printHelp();
    return;
  }

  const useHttp = Boolean(process.env.ERROR_INBOX_URL && process.env.ERROR_INBOX_TOKEN);
  const data = useHttp ? await runHttpCommand(parsed) : runD1Query(buildSql(parsed));

  if (parsed.json) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (parsed.cmd === "summary") {
    printTable(data.results, [
      { key: "source", label: "SOURCE" },
      { key: "status", label: "STATUS" },
      { key: "cnt", label: "COUNT" },
      { key: "first_seen", label: "FIRST SEEN" },
      { key: "last_seen", label: "LAST SEEN" },
    ]);
    return;
  }
  if (parsed.cmd === "list") {
    printTable(data.results, [
      { key: "id", label: "ID" },
      { key: "source", label: "SOURCE" },
      { key: "status", label: "STATUS" },
      { key: "ts", label: "TS" },
      { key: "message", label: "MESSAGE" },
    ]);
    return;
  }
  if (parsed.cmd === "show") {
    const row = data.results[0];
    if (!row) {
      console.error(`Error #${parsed.id} not found.`);
      process.exitCode = 1;
      return;
    }
    console.log(`ID:              ${row.id}`);
    console.log(`Source:          ${row.source}`);
    console.log(`Status:          ${row.status}`);
    console.log(`Timestamp:       ${row.ts}`);
    console.log(`Created:         ${row.created_at}`);
    if (row.updated_at) console.log(`Updated:         ${row.updated_at}`);
    if (row.context_json) console.log(`Context:         ${row.context_json}`);
    if (row.resolution_note) console.log(`Resolution Note: ${row.resolution_note}`);
    console.log(`Message:         ${row.message}`);
    if (row.stack) {
      console.log("\nStack:");
      console.log(row.stack);
    }
    return;
  }
  console.log(`Updated ${data.changes} row(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
