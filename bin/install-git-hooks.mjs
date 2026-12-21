#!/usr/bin/env node
/**
 * Points this checkout at the committed .githooks directory so the pre-push /
 * pre-commit static gate runs without a hook-manager dependency.
 *
 * Runs from `pnpm install` (prepare). Deliberately conservative: it never
 * overwrites an existing core.hooksPath and never fails the install.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

const HOOKS_DIR = ".githooks";
const root = process.cwd();

if (
  !existsSync(path.join(root, HOOKS_DIR, "pre-push")) &&
  !existsSync(path.join(root, HOOKS_DIR, "pre-commit"))
) {
  process.exit(0);
}

const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

const inside = git(["rev-parse", "--is-inside-work-tree"]);
if (inside.status !== 0) process.exit(0);

const current = git(["config", "--get", "core.hooksPath"]);
const value = (current.stdout ?? "").trim();

if (value !== "" && value !== HOOKS_DIR) process.exit(0);

if (value !== HOOKS_DIR) {
  const set = git(["config", "core.hooksPath", HOOKS_DIR]);
  if (set.status === 0) {
    console.log(`git hooks: static gate enabled (core.hooksPath=${HOOKS_DIR})`);
  }
}

process.exit(0);
