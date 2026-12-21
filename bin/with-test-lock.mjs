#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
if (args.length === 0) {
  console.error("usage: zuiio-test-lock <command...>");
  process.exit(2);
}

const heavyLock = fileURLToPath(new URL("./heavy-lock.mjs", import.meta.url));
const child = spawn(process.execPath, [heavyLock, "--label", "test run", "--", ...args], {
  stdio: "inherit",
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
