import assert from "node:assert/strict";
import { test } from "node:test";
import { buildSql, escapeSqlString, parseArgs, parsePositiveInt, parseStatus } from "./errors.mjs";

test("escapeSqlString escapes single quotes", () => {
  assert.equal(escapeSqlString("it's a 'test'"), "'it''s a ''test'''");
});

test("parsePositiveInt rejects non-integers and zero", () => {
  assert.equal(parsePositiveInt("42", "id"), 42);
  assert.throws(() => parsePositiveInt("0", "id"));
  assert.throws(() => parsePositiveInt("-1", "id"));
  assert.throws(() => parsePositiveInt("1; DROP TABLE errors", "id"));
});

test("parseStatus validates allowlist", () => {
  assert.equal(parseStatus("fixed"), "fixed");
  assert.equal(parseStatus("all", true), "all");
  assert.throws(() => parseStatus("all", false));
  assert.throws(() => parseStatus("unknown"));
});

test("parseArgs + buildSql for summary, list, show, fix, fix-all, ignore", () => {
  assert.match(buildSql(parseArgs(["summary"])), /GROUP BY source, status/);

  const list = parseArgs(["list", "--source", "shinj-client", "--status", "new", "--limit", "10"]);
  assert.equal(
    buildSql(list),
    "SELECT id, ts, source, status, substr(message, 1, 140) AS message, context_json, resolution_note, created_at FROM errors WHERE source = 'shinj-client' AND status = 'new' ORDER BY id DESC LIMIT 10",
  );

  const show = parseArgs(["show", "14"]);
  assert.match(buildSql(show), /WHERE id = 14$/);

  const fix = parseArgs(["fix", "1", "2", "--note", "fixed it's done"]);
  assert.match(buildSql(fix), /status = 'fixed'/);
  assert.match(buildSql(fix), /resolution_note = 'fixed it''s done'/);
  assert.match(buildSql(fix), /WHERE id IN \(1, 2\)$/);

  const ignore = parseArgs(["ignore", "3", "4", "--note", "setup probe"]);
  assert.match(buildSql(ignore), /status = 'ignored'/);
  assert.match(buildSql(ignore), /WHERE id IN \(3, 4\)$/);

  const fixAll = parseArgs(["fix-all", "--source", "shinj-client", "--note", "resolved"]);
  assert.match(buildSql(fixAll), /WHERE source = 'shinj-client' AND status IN \('new', 'seen'\)$/);
});

test("parseArgs rejects bad flags and SQL injection in source", () => {
  assert.throws(() => parseArgs(["list", "--source", "foo' OR '1'='1"]));
  assert.throws(() => parseArgs(["status", "1", "bogus"]));
  assert.throws(() => parseArgs(["fix"]));
  assert.throws(() => parseArgs(["fix-all"]));
  assert.throws(() => parseArgs(["list", "--nope"]));
});
