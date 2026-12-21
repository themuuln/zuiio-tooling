#!/usr/bin/env node
/**
 * Type-aware oxlint over the files changed against the branch base, plus
 * uncommitted edits. Uses process.cwd() as the repo root.
 *
 * Flags:
 *   --no-type-check   omit --type-check (keeps --type-aware via tsrs-lint)
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
const noTypeCheck = process.argv.includes("--no-type-check");

function baseRef() {
  const eventBefore =
    process.env.GITHUB_EVENT_NAME === "push" ? process.env.GITHUB_EVENT_BEFORE : undefined;
  const refs =
    eventBefore && !/^0+$/.test(eventBefore)
      ? [eventBefore, "origin/main", "main", "HEAD"]
      : ["origin/main", "main", "HEAD"];
  for (const ref of refs) {
    try {
      execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], { cwd: ROOT, stdio: "ignore" });
      return ref;
    } catch {}
  }
  return null;
}

function changedFiles() {
  const base = baseRef();
  const args = ["diff", "--name-only", "--diff-filter=ACMR"];
  if (base) {
    args.push(execFileSync("git", ["merge-base", "HEAD", base], { cwd: ROOT }).toString().trim());
  }
  const tracked = execFileSync("git", args, { cwd: ROOT }).toString().split("\n");
  const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT })
    .toString()
    .split("\n");
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

const files = changedFiles().filter((file) => {
  if (!EXTENSIONS.has(path.extname(file))) return false;
  if (/^(dist|public\/r|node_modules|\.next|\.astro|\.open-next)\//.test(file)) return false;
  return fs.existsSync(path.join(ROOT, file));
});

if (files.length === 0) {
  console.log("oxlint: no changed source files");
  process.exit(0);
}

const binary = path.join(ROOT, "node_modules", ".bin", "oxlint");
const flags = noTypeCheck ? ["--type-aware"] : ["--type-aware", "--type-check"];
const result = spawnSync(binary, [...flags, ...files], {
  cwd: ROOT,
  env: { ...process.env, TSRS_FAST: "1" },
  stdio: "inherit",
});
process.exit(result.status ?? 0);
