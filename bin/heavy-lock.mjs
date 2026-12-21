#!/usr/bin/env node
/**
 * heavy-lock.mjs — the one heavy verification gate for this user on this machine.
 *
 * ## Why it is not per checkout
 * Agents run in parallel worktrees of the same repository. A lock inside
 * `node_modules/` is a *different* lock in every worktree, so two worktrees
 * still run tsc, Oxlint, vitest and xcodebuild at the same time and the shared
 * machine swaps out. This gate lives in the user's cache directory instead, so
 * every checkout and worktree competes for one slot.
 *
 * ## The gate
 * `$XDG_CACHE_HOME/agent-gate/heavy-gate.<host>.<user>.lock` — one gate shared
 * by every repository on this machine (the file is copied verbatim into each
 * repo's `scripts/`), an atomically `mkdir`-ed directory, so no two processes
 * can both believe they own it. The host and user in the name keep a network
 * home directory from making one machine wait on another machine's pid.
 *
 * Inside the directory, `owner.json` names the holder:
 *   { pid, ppid, token, label, command, cwd, host, startedAt, startedAtMs,
 *     processStartedAt, pgid, workloadPid }
 * It is written to a temporary file and renamed into place, so a reader never
 * sees a half-written owner. `pid` is the supervising owner (this wrapper's
 * internal `--supervise` process), not the process that started the command;
 * `pgid` records the workload's process group. Readers that only know the
 * older fields keep working, and `pgid` absent means "group unknown".
 *
 * ## Supervision and the workload process group
 * The process that runs the command is not the process that holds the gate.
 * `heavy-lock.mjs -- <cmd>` spawns an internal supervisor in its own session;
 * the supervisor takes the gate, spawns the workload with `detached: true` so
 * it leads its own process group, and records that group in `owner.json`.
 * Signals travel outward-in: the CLI forwards SIGINT/SIGTERM/SIGHUP to the
 * supervisor, and the supervisor forwards them to the whole workload group, so
 * every descendant sees them. A second interrupt is an escalation: the CLI
 * sends the supervisor SIGUSR2 and the supervisor sends SIGKILL to the group.
 *
 * The supervisor releases the gate only after the workload leader has exited
 * *and* the process group has drained. If the CLI is killed with SIGKILL the
 * supervisor keeps running, keeps the gate, and finishes the workload. If the
 * supervisor itself is killed, the gate stays behind with a dead `pid` but a
 * live `pgid`, and waiters treat that group as the holder instead of stealing
 * the gate mid-work. Exit codes follow the workload: its code, or 128 + the
 * POSIX signal number that ended it. A nested call (see below) is not detached:
 * it stays in the process group it inherited, so the outer supervisor's drain
 * keeps covering that subtree. Group liveness is a `kill(-pgid, 0)` probe; on
 * Linux the process table (`/proc`) is also read, so a group holding only
 * zombies counts as drained — a container whose PID 1 does not reap cannot
 * strand the gate — while an unreadable table fails closed.
 *
 * ## Inherited (nested) calls
 * `pnpm check` holds the gate and then runs `pnpm test`, which asks for the
 * same gate. That would deadlock if the gate were not reentrant. A request is
 * treated as nested — it proceeds immediately and releases nothing — when:
 *   * its environment carries the holder's token (BUNDMAA_HEAVY_LOCK_TOKEN,
 *     inherited from the process that acquired the gate), or
 *   * the holder pid is an ancestor of this process (covers a tool that scrubs
 *     the environment, and re-acquiring inside one process).
 * A token is only trusted while the holder that minted it is alive or is the
 * ancestor that exported it, so a stray variable from a dead gate contends
 * like any other process.
 *
 * ## Crash recovery
 * A waiter treats the gate as stale only when it can prove the holder is gone:
 *   * the pid no longer exists, is a zombie, or is a different process than the
 *     one that wrote `owner.json` (pid reuse, compared by process start time),
 *     and the recorded workload group is verifiably drained, or
 *   * `owner.json` never appeared and the directory is older than
 *     HEAVY_LOCK_ORPHAN_GRACE_MS (15 s) — the holder died between mkdir and write.
 * The supervisor records `launchInProgress: true` before it can know the
 * workload's group id, and clears it when the group is recorded. A holder that
 * died in that gap (or in the mkdir-to-owner gap) leaves a directory nothing
 * can prove free, so it is never recovered automatically: the run fails closed
 * and the path is left for manual removal. Recovery is verified-owner only,
 * never a guess.
 * The removal itself is serialized by a second `mkdir` mutex
 * (`<lock>.cleanup`, holding only a `pid` file), so a waiter can never delete a
 * gate that was re-acquired under its feet.
 *
 * ## Ownership cleanup
 * Every holder releases on normal exit, on exit code, and (unless the caller
 * asked otherwise) on SIGINT/SIGTERM/SIGHUP. Release re-reads `owner.json` and
 * removes the directory only while the token still matches and only when the
 * directory is a real directory whose entries are exactly the files this gate
 * writes (`owner.json` and its temporary files). Removal is a per-file unlink
 * followed by `rmdir`, never a recursive delete: an unrelated configured path,
 * a symlink, or a directory holding anything else is left untouched. Anything
 * that cannot be inspected or verified is refused, not guessed at.
 *
 * ## Failure policy
 * The gate fails *closed*. An unwritable or uninspectable cache directory, a
 * gate path that is not a plain directory, and a stale gate that cannot be
 * removed safely all stop the run instead of letting it proceed ungated. A
 * live holder that will not finish within the wait limit is the same: exit 75
 * after saying who holds the gate. Cleanup and stale recovery delete only a
 * directory whose `owner.json` was read and whose contents are exactly this
 * gate's files; a directory holding foreign files, a directory with no owner
 * metadata, and a holder that died before recording its workload group are
 * never deleted automatically and have to be inspected and removed by hand.
 * That includes a crashed `<gate>.cleanup` mutex: recovering one automatically
 * could delete a mutex another waiter has just taken.
 *
 * ## Usage
 *   node scripts/heavy-lock.mjs [--label <text>] [--wait <seconds>] -- <command...>
 *   node scripts/heavy-lock.mjs --status          # exit 0 idle or stale, 1 held, 2 unsafe
 *   node scripts/heavy-lock.mjs --break-stale     # remove only a provably stale, verifiably owned gate
 *
 * Env:
 *   BUNDMAA_HEAVY_LOCK_WAIT   seconds to wait for a live holder (default 600)
 *   TEST_LOCK_WAIT            legacy name, still honored
 *   BUNDMAA_HEAVY_LOCK_DIR    override the lock directory (tests, unusual hosts)
 *   BUNDMAA_HEAVY_LOCK=off    bypass the gate for this process tree
 *
 * Callers: `scripts/agent-verify.mjs` (`pnpm check`, `pnpm verify`),
 * `scripts/with-test-lock.sh` (`pnpm test`, `test:integration`, `test:related`,
 * and the run inside `pnpm test:changed`), `scripts/ios.sh` and
 * `scripts/verify-migrations.sh` (both re-exec themselves under the gate).
 * Long-lived dev servers (`scripts/run.sh`, `scripts/run-start.sh`) and the
 * per-session simulator pool (`scripts/qa-sim.sh`) deliberately do not hold it:
 * they outlive a verification run, and serializing them would block every
 * other agent on this machine.
 *
 * Known limits: an older copy of this file in another checkout still releases
 * and recovers by pid alone and treats the gate as idle once the supervisor is
 * gone, so a mixed set of copies is only as safe as the oldest one running; a
 * descendant that leaves the workload's process group (`setsid`, a daemonizing
 * tool) is outside the group the supervisor waits for; and a supervisor killed
 * before it records its group leaves a gate that needs manual removal.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { constants as osConstants, homedir, hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TOKEN_ENV = "BUNDMAA_HEAVY_LOCK_TOKEN";
export const WAIT_ENV = "BUNDMAA_HEAVY_LOCK_WAIT";
export const LEGACY_WAIT_ENV = "TEST_LOCK_WAIT";
export const DIR_ENV = "BUNDMAA_HEAVY_LOCK_DIR";
export const DISABLE_ENV = "BUNDMAA_HEAVY_LOCK";
export const LOCK_TIMEOUT_EXIT = 75;

const DEFAULT_WAIT_SECONDS = 600;
const DEFAULT_POLL_MS = 750;
const ORPHAN_GRACE_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const DRAIN_GRACE_MS = 10_000;
const DRAIN_POLL_MS = 100;
const OWNER_FILE = "owner.json";
const OWNER_TEMP_PATTERN = /^\.owner\.json\.\d+\.\d+\.tmp$/;
const MUTEX_PID_FILE = "pid";
const EXIT_USAGE = 2;
const EXIT_SPAWN_FAILED = 127;
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const ESCALATE_SIGNAL = "SIGUSR2";
const SIGNAL_NUMBERS = osConstants.signals;

const hostKey = sanitize(hostname());

function sanitize(value) {
  const cleaned = String(value ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return cleaned === "" ? "unknown" : cleaned;
}

function userKey(env) {
  if (env.USER) return sanitize(env.USER);
  if (env.LOGNAME) return sanitize(env.LOGNAME);
  if (typeof process.getuid === "function") return `uid${process.getuid()}`;
  try {
    return sanitize(userInfo().username);
  } catch {
    return "unknown";
  }
}

/** Absolute path of the shared gate for this user on this machine. */
export function lockDirectory(env = process.env) {
  const explicit = env[DIR_ENV];
  if (explicit) return resolve(explicit);
  const home = env.HOME || homedir();
  const cacheRoot =
    env.XDG_CACHE_HOME && env.XDG_CACHE_HOME.trim() !== ""
      ? env.XDG_CACHE_HOME
      : process.platform === "darwin"
        ? join(home, "Library", "Caches")
        : join(home, ".cache");
  return join(
    cacheRoot,
    "agent-gate",
    `heavy-gate.${hostKey}.${userKey(env)}.lock`,
  );
}

/** True when BUNDMAA_HEAVY_LOCK=off asks this process tree to skip the gate. */
export function heavyLockDisabled(env = process.env) {
  const value = String(env[DISABLE_ENV] ?? "")
    .trim()
    .toLowerCase();
  return (
    value === "off" ||
    value === "0" ||
    value === "false" ||
    value === "disabled"
  );
}

function sleep(ms) {
  return new Promise((resolveSleep) =>
    setTimeout(resolveSleep, Math.max(0, ms)),
  );
}

function formatSeconds(ms) {
  return `${Math.max(0, Math.round(ms / 1000))}s`;
}

/** `ps` probe: { state, startedAt } | null (gone) | undefined (cannot inspect). */
function probeProcess(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const result = spawnSync("ps", ["-p", String(pid), "-o", "stat=,lstart="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
  });
  if (result.error) return undefined;
  if (result.status !== 0) return null;
  const line = (result.stdout ?? "").trim();
  if (line === "") return null;
  const [state, ...rest] = line.split(/\s+/);
  if (state.startsWith("Z")) return null;
  return { state, startedAt: rest.join(" ") || null };
}

/**
 * Process-group probe: "running" | "drained" | "gone" | "unknown" | null (no
 * group recorded). A group that contains only zombies counts as drained: in a
 * container whose PID 1 does not reap, orphans can stay zombies forever, and
 * `kill(-pgid, 0)` keeps answering for them. "unknown" is a group that cannot
 * be inspected; like an unreadable process table it counts as alive, because
 * guessing would let a second heavy run start beside it.
 */
function probeProcessGroup(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return null;
  try {
    process.kill(-pgid, 0);
  } catch (error) {
    return error.code === "ESRCH" ? "gone" : "unknown";
  }
  // The group exists. Everywhere but Linux, dead members are reaped by the
  // system init, so the signal probe already answered. On Linux, orphaned dead
  // descendants can stay zombies under a PID 1 that does not reap — and
  // `kill(-pgid, 0)` still answers for them — so only the process table can
  // tell a zombie-only group (work is done) from live work.
  if (process.platform !== "linux") return "running";
  const states = linuxProcessGroupStates(pgid);
  if (states === null) return "unknown";
  if (states.length === 0) return "gone";
  return states.every((state) => state.startsWith("Z")) ? "drained" : "running";
}

/** States of every process in `pgid` from /proc; null when /proc is unreadable. */
function linuxProcessGroupStates(pgid) {
  let names;
  try {
    names = readdirSync("/proc");
  } catch {
    return null;
  }
  const states = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    let stat;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue; // that pid exited while the table was being read
    }
    // After "comm)" the fields are: state ppid pgrp ...
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (Number(fields[2]) === pgid) states.push(fields[0]);
  }
  return states;
}

/** Pids from this process up to launchd/init, this process included. */
function ancestorChain() {
  const chain = new Set([process.pid]);
  const result = spawnSync("ps", ["-A", "-o", "pid=,ppid="], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) {
    if (process.ppid > 0) chain.add(process.ppid);
    return chain;
  }
  const parents = new Map();
  for (const line of (result.stdout ?? "").split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) parents.set(Number(match[1]), Number(match[2]));
  }
  let current = process.pid;
  for (let depth = 0; depth < 256; depth++) {
    const parent = parents.get(current);
    if (
      parent === undefined ||
      parent <= 0 ||
      parent === current ||
      chain.has(parent)
    )
      break;
    chain.add(parent);
    current = parent;
  }
  return chain;
}

function readOwner(lockDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(lockDir, OWNER_FILE), "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function writeOwner(lockDir, owner) {
  const temp = join(lockDir, `.${OWNER_FILE}.${process.pid}.${Date.now()}.tmp`);
  const fd = openSync(temp, "w");
  try {
    writeFileSync(fd, `${JSON.stringify(owner)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, join(lockDir, OWNER_FILE));
}

/**
 * Is the recorded holder gone? Returns { stale, reason }. Anything this process
 * cannot verify (a foreign host, an unreadable process table, an uninspectable
 * workload group) counts as live: the wait limit, not a guess, ends that wait.
 */
function verdictFor({ owner, ageMs }) {
  if (!owner) {
    return ageMs >= ORPHAN_GRACE_MS
      ? {
          stale: true,
          reason: `no owner metadata after ${formatSeconds(ageMs)}`,
        }
      : { stale: false, reason: "holder has not written its metadata yet" };
  }
  if (owner.host && owner.host !== hostKey) {
    return { stale: false, reason: `held on ${owner.host}` };
  }
  const probe = probeProcess(owner.pid);
  if (probe === undefined)
    return { stale: false, reason: "process table is unreadable" };
  const holderGone = probe === null;
  const holderReused =
    !holderGone &&
    owner.processStartedAt &&
    probe.startedAt &&
    owner.processStartedAt !== probe.startedAt;
  if (!holderGone && !holderReused)
    return { stale: false, reason: "holder is running" };

  // The supervisor can die while the workload it started keeps running. That
  // work still needs the gate, so the recorded process group, not only the pid,
  // decides whether the gate may be recovered.
  const failure = holderGone ? "is gone" : "was reused by another process";
  const group = probeProcessGroup(owner.pgid);
  if (group === "running" || group === "unknown") {
    return {
      stale: false,
      reason: `pid ${owner.pid} ${failure}, but workload group ${owner.pgid} is not verifiably drained`,
    };
  }
  // A supervisor records that a workload is starting before it can know the
  // group id. Killing it in that gap leaves a gate nothing can prove is free,
  // so it is never recovered automatically; the message names the path for
  // manual cleanup instead of guessing.
  if (owner.launchInProgress === true) {
    return {
      stale: false,
      reason:
        "holder vanished while starting its workload; remove the gate by hand once nothing is running",
    };
  }
  return { stale: true, reason: `pid ${owner.pid} ${failure}` };
}

function unsafeLockError(lockDir, problem) {
  const error = new Error(
    `heavy gate path ${lockDir} is unsafe: ${problem}; refusing to touch it`,
  );
  error.code = "HEAVY_LOCK_UNSAFE";
  error.lockDir = lockDir;
  return error;
}

/** Read-only snapshot of the gate: what is there, who holds it, is it alive. */
export function inspectLock(env = process.env) {
  const lockDir = lockDirectory(env);
  let stats;
  try {
    stats = lstatSync(lockDir);
  } catch (error) {
    if (error.code === "ENOENT") {
      return {
        lockDir,
        exists: false,
        owner: null,
        ageMs: 0,
        alive: false,
        stale: false,
        reason: null,
      };
    }
    throw unsafeLockError(
      lockDir,
      `it cannot be inspected (${error.code ?? error.message})`,
    );
  }
  if (!stats.isDirectory())
    throw unsafeLockError(lockDir, "it is not a directory");
  const owner = readOwner(lockDir);
  const ageMs = Date.now() - stats.mtimeMs;
  const verdict = verdictFor({ owner, ageMs });
  return {
    lockDir,
    exists: true,
    owner,
    ageMs,
    alive: Boolean(owner) && !verdict.stale,
    stale: verdict.stale,
    reason: verdict.reason,
  };
}

function isNested(owner, token) {
  if (!owner) return false;
  if (owner.pid === process.pid) return true;
  const holderIsAncestor =
    Number.isInteger(owner.pid) && ancestorChain().has(owner.pid);
  if (!token || owner.token !== token) return holderIsAncestor;
  return holderIsAncestor || probeProcess(owner.pid) !== null;
}

/**
 * Does this environment already sit under a live holder? Used before the
 * supervisor is spawned: a nested run must stay in the group it inherited so
 * the outer supervisor keeps covering it.
 */
function nestedRequest(env) {
  const lockDir = lockDirectory(env);
  let stats;
  try {
    stats = lstatSync(lockDir);
  } catch {
    return false;
  }
  if (!stats.isDirectory()) return false;
  return isNested(readOwner(lockDir), env[TOKEN_ENV] || "");
}

function describeHolder(owner, lockDir) {
  if (!owner || !Number.isInteger(owner.pid))
    return `an unidentified process (${lockDir})`;
  const label = owner.label ? ` ${owner.label}` : "";
  const age = Number.isFinite(owner.startedAtMs)
    ? `, ${formatSeconds(Date.now() - owner.startedAtMs)} in`
    : "";
  const where = owner.cwd ? ` at ${owner.cwd}` : "";
  const group = Number.isInteger(owner.pgid) ? ` [group ${owner.pgid}]` : "";
  return `pid ${owner.pid}${label}${age}${where}${group}`;
}

function resolveWaitSeconds(explicit, env) {
  if (Number.isFinite(explicit)) return Math.max(0, explicit);
  const raw = env[WAIT_ENV] ?? env[LEGACY_WAIT_ENV];
  if (raw === undefined || String(raw).trim() === "")
    return DEFAULT_WAIT_SECONDS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    const error = new Error(
      `${WAIT_ENV} (or ${LEGACY_WAIT_ENV}) must be whole seconds, got '${raw}'`,
    );
    error.code = "HEAVY_LOCK_USAGE";
    throw error;
  }
  return value;
}

function timeoutError(owner, lockDir, waitSeconds, reason) {
  const detail = reason ? ` (${reason})` : "";
  const error = new Error(
    `heavy gate still held by ${describeHolder(owner, lockDir)} after ${waitSeconds}s${detail}; ` +
      `wait for it or stop it explicitly (lock: ${lockDir})`,
  );
  error.code = "HEAVY_LOCK_TIMEOUT";
  error.holder = owner ?? null;
  error.lockDir = lockDir;
  return error;
}

function abortedError() {
  const error = new Error(
    "heavy gate acquisition was interrupted before it was held",
  );
  error.code = "HEAVY_LOCK_ABORTED";
  return error;
}

function usageError(message) {
  const error = new Error(message);
  error.code = "HEAVY_LOCK_USAGE";
  return error;
}

function ungated(lockDir, reason) {
  return {
    lockDir,
    token: null,
    nested: false,
    disabled: true,
    owner: null,
    reason,
    release() {
      return false;
    },
  };
}

function nestedHandle(lockDir, owner) {
  return {
    lockDir,
    token: owner?.token ?? null,
    nested: true,
    disabled: false,
    owner,
    reason: null,
    // A nested caller must not release the gate its ancestor still holds.
    release() {
      return false;
    },
  };
}

/**
 * Remove the gate only when it is verifiably ours: a real directory (never a
 * symlink) whose every entry is a file this gate writes. Per-file unlink plus
 * `rmdir`, so an unrelated path or unknown contents are never deleted.
 */
function removeGateDirectory(lockDir, expectedToken) {
  let stats;
  try {
    stats = lstatSync(lockDir);
  } catch (error) {
    return error.code === "ENOENT";
  }
  if (!stats.isDirectory()) return false;
  const owner = readOwner(lockDir);
  if (!owner) return false;
  if (expectedToken !== undefined && owner.token !== expectedToken)
    return false;
  let entries;
  try {
    entries = readdirSync(lockDir);
  } catch {
    return false;
  }
  if (
    entries.some(
      (name) => name !== OWNER_FILE && !OWNER_TEMP_PATTERN.test(name),
    )
  )
    return false;
  try {
    for (const name of entries) unlinkSync(join(lockDir, name));
    rmdirSync(lockDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Roll back a directory this process created a moment ago but could not
 * finish. Only called straight after this process's own mkdir, and it still
 * refuses anything that is not the directory it just made.
 */
function rollbackCreatedLock(lockDir) {
  let stats;
  try {
    stats = lstatSync(lockDir);
  } catch {
    return false;
  }
  if (!stats.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(lockDir);
  } catch {
    return false;
  }
  if (
    entries.some(
      (name) => name !== OWNER_FILE && !OWNER_TEMP_PATTERN.test(name),
    )
  )
    return false;
  try {
    for (const name of entries) unlinkSync(join(lockDir, name));
    rmdirSync(lockDir);
    return true;
  } catch {
    return false;
  }
}

/** Remove a `mkdir` mutex that holds nothing but this gate's `pid` file. */
function removeMutexDirectory(mutex) {
  let stats;
  try {
    stats = lstatSync(mutex);
  } catch (error) {
    return error.code === "ENOENT";
  }
  if (!stats.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(mutex);
  } catch {
    return false;
  }
  if (entries.some((name) => name !== MUTEX_PID_FILE)) return false;
  try {
    if (entries.length > 0) unlinkSync(join(mutex, MUTEX_PID_FILE));
    rmdirSync(mutex);
    return true;
  } catch {
    return false;
  }
}

/** Delete the gate only while the recorded token is still ours. */
function releaseOwned(handle) {
  if (!handle || handle.nested || handle.disabled) return false;
  return removeGateDirectory(handle.lockDir, handle.token);
}

function createLock(lockDir, label, launchInProgress) {
  mkdirSync(dirname(lockDir), { recursive: true });
  try {
    mkdirSync(lockDir);
  } catch (error) {
    if (error.code === "EEXIST") return null;
    throw error;
  }
  const probe = probeProcess(process.pid);
  const now = Date.now();
  const owner = {
    pid: process.pid,
    ppid: process.ppid,
    token: `${hostKey}:${process.pid}:${now}:${randomBytes(6).toString("hex")}`,
    label,
    command: [process.argv[1] ?? "", ...process.argv.slice(2)]
      .join(" ")
      .slice(0, 240),
    cwd: process.cwd(),
    host: hostKey,
    startedAt: new Date(now).toISOString(),
    startedAtMs: now,
    processStartedAt: probe?.startedAt ?? null,
    pgid: null,
    workloadPid: null,
    launchInProgress: launchInProgress === true,
  };
  try {
    writeOwner(lockDir, owner);
  } catch (error) {
    rollbackCreatedLock(lockDir);
    throw error;
  }
  return {
    lockDir,
    token: owner.token,
    nested: false,
    disabled: false,
    owner,
    reason: null,
    release() {
      return releaseOwned(this);
    },
  };
}

/**
 * Remove a provably stale gate. The `<lock>.cleanup` mkdir is the only path to
 * removal, so two waiters cannot race each other into deleting a gate that was
 * re-acquired in between. Returns true when the gate is gone (or never existed)
 * and the caller should retry the mkdir; false leaves it untouched.
 *
 * A leftover cleanup mutex (its creator died mid-cleanup) is never removed
 * automatically: two waiters can both read a dead pid and then one of them
 * deletes a fresh mutex another waiter has just taken. That case fails closed
 * and the mutex has to be inspected and removed by hand.
 */
function breakStale(lockDir) {
  const mutex = `${lockDir}.cleanup`;
  try {
    mkdirSync(mutex);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  }
  try {
    writeFileSync(join(mutex, MUTEX_PID_FILE), `${process.pid}\n`);
  } catch (error) {
    removeMutexDirectory(mutex);
    throw error;
  }
  try {
    let stats;
    try {
      stats = lstatSync(lockDir);
    } catch (error) {
      if (error.code === "ENOENT") return true;
      throw error;
    }
    if (!stats.isDirectory()) return false;
    const owner = readOwner(lockDir);
    // Verified-owner only: a directory without readable metadata is never
    // deleted automatically, because nothing proves this gate created it.
    if (!owner) return false;
    const verdict = verdictFor({ owner, ageMs: Date.now() - stats.mtimeMs });
    if (!verdict.stale) return false;
    return removeGateDirectory(lockDir, owner.token);
  } finally {
    removeMutexDirectory(mutex);
  }
}

/**
 * Wait for and take the gate.
 *
 * @param {object} [options]
 * @param {string} [options.label]        what this holder is doing (shown to waiters)
 * @param {number} [options.waitSeconds]  override the wait limit
 * @param {number} [options.pollMs]       retry interval (default 750)
 * @param {boolean} [options.manageProcess] install exit/signal cleanup (default true)
 * @param {AbortSignal} [options.signal]  cancel a wait without touching the gate
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {(message: string) => void} [options.log]  status sink (default stderr)
 * @returns {Promise<{ lockDir: string, token: string|null, nested: boolean,
 *   disabled: boolean, owner: object|null, release: () => boolean }>}
 */
export async function acquireHeavyLock(options = {}) {
  const env = options.env ?? process.env;
  if (options.manageProcess !== false) installExitHandlers();
  const log =
    options.log ?? ((message) => console.error(`heavy-gate: ${message}`));
  const lockDir = lockDirectory(env);
  const waitSeconds = resolveWaitSeconds(options.waitSeconds, env);
  const pollMs = Number.isFinite(options.pollMs)
    ? Math.max(10, options.pollMs)
    : DEFAULT_POLL_MS;
  const label = options.label ?? "heavy verification";
  const token = env[TOKEN_ENV] || "";

  if (heavyLockDisabled(env)) return ungated(lockDir, `${DISABLE_ENV}=off`);

  const deadline = Date.now() + waitSeconds * 1000;
  let announced = false;
  let announcedStale = false;
  let lastBeat = Date.now();

  for (;;) {
    if (options.signal?.aborted) throw abortedError();

    let stats = null;
    try {
      stats = lstatSync(lockDir);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (stats !== null && !stats.isDirectory())
      throw unsafeLockError(lockDir, "it is not a directory");

    if (stats === null) {
      const handle = createLock(lockDir, label, options.launchInProgress);
      if (handle) return handle;
      continue; // another process won the mkdir race
    }

    const owner = readOwner(lockDir);
    if (isNested(owner, token)) return nestedHandle(lockDir, owner);

    const verdict = verdictFor({ owner, ageMs: Date.now() - stats.mtimeMs });
    if (verdict.stale) {
      let removed = false;
      try {
        removed = breakStale(lockDir);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        removed = true;
      }
      if (removed) {
        log(`WARN: recovered a stale gate (${verdict.reason}); continuing.`);
        continue;
      }
      if (!announcedStale) {
        log(
          `WARN: stale gate at ${lockDir} cannot be removed safely; leaving it untouched (${verdict.reason}).`,
        );
        announcedStale = true;
      }
    }

    if (Date.now() >= deadline) {
      // Failing closed must still say who holds the gate. With a zero wait the
      // loop never reaches the WAIT line below, and a caller that only watches
      // its log sink would otherwise see nothing name the holder.
      if (!announced) {
        log(
          `WAIT: ${describeHolder(owner, lockDir)} holds the gate; ` +
            `not waiting (${WAIT_ENV}=${waitSeconds}s).`,
        );
      }
      throw timeoutError(owner, lockDir, waitSeconds, verdict.reason);
    }
    if (!announced) {
      log(
        `WAIT: ${describeHolder(owner, lockDir)} holds the gate — waiting up to ${waitSeconds}s (${WAIT_ENV}).`,
      );
      announced = true;
      lastBeat = Date.now();
    } else if (Date.now() - lastBeat >= HEARTBEAT_MS) {
      log(`WAIT: still queued behind ${describeHolder(owner, lockDir)}.`);
      lastBeat = Date.now();
    }
    await sleep(Math.min(pollMs, Math.max(10, deadline - Date.now())));
  }
}

/** Release a handle. Only the process whose token is still recorded deletes it. */
export function releaseHeavyLock(handle) {
  return handle ? handle.release() : false;
}

// A holder that exits or is interrupted must not leave the gate behind. This
// covers the in-process `withHeavyLock` helper; the CLI's supervisor owns its
// own release rules and disables these handlers.
const activeHandles = new Set();
let handlersInstalled = false;

function releaseAllHandles() {
  for (const handle of activeHandles) releaseHeavyLock(handle);
  activeHandles.clear();
}

function installExitHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("exit", releaseAllHandles);
  for (const signal of FORWARDED_SIGNALS) {
    process.on(signal, () => {
      releaseAllHandles();
      process.exit(exitCodeForSignal(signal));
    });
  }
}

/**
 * Take the gate, run `task(handle)`, release. The handle is released exactly
 * once, also when `task` throws, the process exits, or a signal arrives. This
 * is the in-process helper: it cannot know what `task` spawned, so a process
 * that wants the gate held until its whole workload drains uses the CLI
 * (`runUnderHeavyLock`), whose supervisor does.
 */
export async function withHeavyLock(options, task) {
  if (options?.manageProcess !== false) installExitHandlers();
  const handle = await acquireHeavyLock(options);
  activeHandles.add(handle);
  // Children of the holder must inherit the token so their own request is
  // recognized as nested (pid ancestry is the fallback, but a reparented
  // grandchild loses the chain). Only the real process environment is touched:
  // a caller that passed a copied env keeps its copy unchanged.
  if (handle.token && (!options?.env || options.env === process.env)) {
    process.env[TOKEN_ENV] = handle.token;
  }
  try {
    return await task(handle);
  } finally {
    activeHandles.delete(handle);
    releaseHeavyLock(handle);
  }
}

function exitCodeForSignal(signal) {
  return 128 + (SIGNAL_NUMBERS[signal] ?? 0);
}

function exitCodeFor(result) {
  if (result.signal) return exitCodeForSignal(result.signal);
  return result.code ?? 1;
}

/** Attach the workload's group to the recorded owner so waiters can see it. */
function recordWorkloadGroup(handle, pgid) {
  if (!handle || handle.nested || handle.disabled || !handle.owner) return;
  handle.owner = {
    ...handle.owner,
    pgid,
    workloadPid: pgid,
    launchInProgress: false,
  };
  writeOwner(handle.lockDir, handle.owner);
}

/** Resolve with the workload's code/signal once the leader has been reaped. */
function childResult(child, command) {
  return new Promise((resolveRun) => {
    child.once("error", (error) => {
      console.error(`heavy-gate: cannot start ${command}: ${error.message}`);
      resolveRun({ code: EXIT_SPAWN_FAILED, signal: null });
    });
    child.once("close", (code, signal) =>
      resolveRun({ code: code ?? 1, signal }),
    );
  });
}

/**
 * Wait until every process in `pgid` is gone. A group that cannot be inspected
 * keeps waiting (fail closed), and a zombie-only group counts as drained so a
 * container whose PID 1 does not reap cannot strand the gate. Descendants that
 * ignored the forwarded signals get one SIGKILL after the grace period; if the
 * group still will not empty, the caller keeps the gate instead of releasing it.
 */
async function drainWorkloadGroup(pgid) {
  const pending = () => {
    const state = probeProcessGroup(pgid);
    return state === "running" || state === "unknown";
  };
  let deadline = Date.now() + DRAIN_GRACE_MS;
  while (pending()) {
    if (Date.now() >= deadline) break;
    await sleep(DRAIN_POLL_MS);
  }
  if (!pending()) return true;
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    /* the group emptied between the probe and the signal */
  }
  deadline = Date.now() + DRAIN_GRACE_MS;
  while (pending()) {
    if (Date.now() >= deadline) return false;
    await sleep(DRAIN_POLL_MS);
  }
  return true;
}

/**
 * Internal `--supervise` mode: take the gate, run the workload in its own
 * process group, forward signals to that group, and release only once the group
 * has drained. This process, not the CLI that spawned it, owns the gate, so a
 * SIGKILLed CLI cannot release it while the workload still runs.
 */
async function superviseCommand(argv, options) {
  const controller = new AbortController();
  const state = {
    child: null,
    group: null,
    running: false,
    cancelled: null,
    escalated: false,
  };
  const cancel = (signal) => {
    if (state.cancelled === null) state.cancelled = signal;
    controller.abort();
  };
  const forward = (signal) => {
    if (!state.running) return;
    if (state.group) {
      try {
        process.kill(-state.group, signal);
      } catch {
        /* the group is already gone */
      }
      return;
    }
    try {
      state.child?.kill(signal);
    } catch {
      /* the workload is already gone */
    }
  };
  const listeners = [];
  for (const signal of FORWARDED_SIGNALS) {
    const listener = () => {
      if (state.running) forward(signal);
      else cancel(signal);
    };
    process.on(signal, listener);
    listeners.push([signal, listener]);
  }
  const escalate = () => {
    if (!state.running) {
      cancel("SIGINT");
      return;
    }
    if (state.escalated) return;
    state.escalated = true;
    try {
      if (state.group) process.kill(-state.group, "SIGKILL");
      else state.child?.kill("SIGKILL");
    } catch {
      /* the workload is already gone */
    }
  };
  process.on(ESCALATE_SIGNAL, escalate);

  let handle = null;
  let released = false;
  let keepGate = false;
  try {
    handle = await acquireHeavyLock({
      ...options,
      launchInProgress: true,
      manageProcess: false,
      signal: controller.signal,
    });

    const baseEnv = options.env ?? process.env;
    const childEnv = { ...baseEnv };
    const token = handle.token ?? baseEnv[TOKEN_ENV];
    if (token) childEnv[TOKEN_ENV] = token;
    else delete childEnv[TOKEN_ENV];

    const [command, ...args] = argv;
    // A nested call stays in the process group it inherited: the outer
    // supervisor's drain already covers this subtree, so detaching here would
    // make it invisible if this CLI were killed.
    const detached = !handle.nested;
    const child = spawn(command, args, {
      stdio: "inherit",
      env: childEnv,
      detached,
    });
    const group = detached ? (child.pid ?? null) : null;
    state.child = child;
    if (group) {
      try {
        recordWorkloadGroup(handle, group);
      } catch (error) {
        try {
          process.kill(-group, "SIGKILL");
        } catch {
          /* the group is already gone */
        }
        // The group is not in owner.json, so nothing else can see it. Release
        // only once it is verifiably drained; otherwise keep the gate instead
        // of letting a second heavy run start beside an invisible group.
        if (!(await drainWorkloadGroup(group))) keepGate = true;
        throw error;
      }
    }
    state.group = group;
    state.running = true;
    // A signal that arrived while the gate was being taken still has to reach
    // the workload it was meant for.
    if (state.cancelled) forward(state.cancelled);

    const result = await childResult(child, command);
    const drained = group ? await drainWorkloadGroup(group) : true;
    if (drained) {
      released = true;
      releaseHeavyLock(handle);
    } else {
      keepGate = true;
      console.error(
        `heavy-gate: workload group ${group} outlived its supervisor; keeping the gate for stale recovery.`,
      );
    }
    return { code: exitCodeFor(result), signal: result.signal };
  } catch (error) {
    if (error.code === "HEAVY_LOCK_ABORTED" && state.cancelled) {
      console.error(
        `heavy-gate: stopped waiting for the gate on ${state.cancelled}; nothing was held.`,
      );
      return {
        code: exitCodeForSignal(state.cancelled),
        signal: state.cancelled,
      };
    }
    throw error;
  } finally {
    if (handle && !released && !keepGate) releaseHeavyLock(handle);
    for (const [signal, listener] of listeners) process.off(signal, listener);
    process.off(ESCALATE_SIGNAL, escalate);
  }
}

/**
 * Run one command under the gate with inherited stdio. The gate is held by a
 * detached supervisor, so killing this process (even with SIGKILL) cannot
 * release it while the workload runs. SIGINT/SIGTERM/SIGHUP are forwarded; a
 * second interrupt escalates to SIGKILL for the workload's whole group. Returns
 * { code, signal }, with 128 + the POSIX signal number when the workload was
 * signalled.
 */
export async function runUnderHeavyLock(argv, options = {}) {
  if (argv.length === 0) throw usageError("no command to run");
  const env = options.env ?? process.env;
  const log =
    options.log ?? ((message) => console.error(`heavy-gate: ${message}`));
  const args = [
    fileURLToPath(import.meta.url),
    "--supervise",
    "--label",
    options.label ?? "heavy verification",
  ];
  if (Number.isFinite(options.waitSeconds))
    args.push("--wait", String(options.waitSeconds));
  args.push("--", ...argv);

  const supervisor = spawn(process.execPath, args, {
    env,
    stdio: "inherit",
    detached: !nestedRequest(env),
  });
  let interruptions = 0;
  let escalations = 0;
  const listeners = [];
  for (const signal of FORWARDED_SIGNALS) {
    const listener = () => {
      interruptions += 1;
      if (supervisor.exitCode !== null || supervisor.signalCode !== null)
        return;
      const escalate = interruptions > 1 && escalations === 0;
      if (escalate) escalations += 1;
      try {
        supervisor.kill(escalate ? ESCALATE_SIGNAL : signal);
      } catch {
        /* the supervisor is already gone */
      }
    };
    process.on(signal, listener);
    listeners.push([signal, listener]);
  }

  const result = await new Promise((resolveRun) => {
    supervisor.once("error", (error) => {
      log(`cannot start the supervisor: ${error.message}`);
      resolveRun({ code: EXIT_SPAWN_FAILED, signal: null });
    });
    supervisor.once("close", (code, signal) =>
      resolveRun({ code: code ?? 1, signal }),
    );
  });

  for (const [signal, listener] of listeners) process.off(signal, listener);
  return { code: exitCodeFor(result), signal: result.signal };
}

function printLine(line) {
  process.stdout.write(`${line}\n`);
}

function printStatus(env) {
  let info;
  try {
    info = inspectLock(env);
  } catch (error) {
    console.error(`heavy gate: ${error.message}`);
    return EXIT_USAGE;
  }
  if (!info.exists) {
    printLine(`heavy gate: idle (${info.lockDir})`);
    return 0;
  }
  if (info.stale) {
    printLine(
      `heavy gate: stale — ${info.reason}; the next caller recovers it only if the directory holds nothing else (${info.lockDir})`,
    );
    return 0;
  }
  printLine(
    `heavy gate: held by ${describeHolder(info.owner, info.lockDir)} (${info.lockDir})`,
  );
  return 1;
}

function breakStaleCli(env) {
  const lockDir = lockDirectory(env);
  let info;
  try {
    info = inspectLock(env);
  } catch (error) {
    console.error(`heavy gate: ${error.message}`);
    return EXIT_USAGE;
  }
  if (!info.exists) {
    printLine(`heavy gate: no gate at ${lockDir}.`);
    return 0;
  }
  if (!info.stale) {
    printLine(`heavy gate: ${lockDir} is live; not removing it.`);
    return 1;
  }
  let removed = false;
  try {
    removed = breakStale(lockDir);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    removed = true;
  }
  if (!removed) {
    console.error(
      `heavy gate: ${lockDir} is stale but cannot be removed safely (unknown contents or unreadable); leaving it untouched.`,
    );
    return EXIT_USAGE;
  }
  printLine(`heavy gate: removed a stale gate at ${lockDir}.`);
  return 0;
}

function usage() {
  return `usage: heavy-lock.mjs [--label <text>] [--wait <seconds>] -- <command...>
       heavy-lock.mjs --status        # exit 0 when free or stale, 1 when held, 2 when unsafe
       heavy-lock.mjs --break-stale   # remove only a gate whose holder is provably gone

Env: ${WAIT_ENV} / ${LEGACY_WAIT_ENV} (wait seconds, default ${DEFAULT_WAIT_SECONDS}),
     ${DIR_ENV} (lock directory override), ${DISABLE_ENV}=off (skip the gate)`;
}

function parseArguments(argv) {
  const options = {
    label: "heavy verification",
    waitSeconds: undefined,
    env: { ...process.env },
    mode: "run",
    command: [],
  };
  const valueFlags = new Set(["--label", "--wait", "--lock-dir"]);
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--") {
      options.command = argv.slice(index + 1);
      return options;
    }
    if (arg === "--status") {
      options.mode = "status";
      continue;
    }
    if (arg === "--break-stale") {
      options.mode = "break-stale";
      continue;
    }
    if (arg === "--supervise") {
      options.mode = "supervise";
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      options.mode = "help";
      continue;
    }
    const equals = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = equals > 2 ? arg.slice(0, equals) : arg;
    if (!valueFlags.has(flag)) throw usageError(`unknown option: ${arg}`);
    const value = equals > 2 ? arg.slice(equals + 1) : argv[++index];
    if (value === undefined) throw usageError(`${flag} requires a value`);
    if (flag === "--label") options.label = value;
    else if (flag === "--lock-dir") options.env[DIR_ENV] = value;
    else {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds < 0) {
        throw usageError(`--wait must be whole seconds, got '${value}'`);
      }
      options.waitSeconds = seconds;
    }
  }
  return options;
}

async function main(argv) {
  const options = parseArguments(argv);
  if (options.mode === "help") {
    printLine(usage());
    return 0;
  }
  if (options.mode === "status") return printStatus(options.env);
  if (options.mode === "break-stale") return breakStaleCli(options.env);
  if (options.command.length === 0) throw usageError("no command to run");
  try {
    if (options.mode === "supervise") {
      const result = await superviseCommand(options.command, {
        label: options.label,
        waitSeconds: options.waitSeconds,
        env: options.env,
      });
      return result.code;
    }
    const result = await runUnderHeavyLock(options.command, {
      label: options.label,
      waitSeconds: options.waitSeconds,
      env: options.env,
      log: (message) => console.error(`heavy-gate: ${message}`),
    });
    return result.code;
  } catch (error) {
    if (error.code === "HEAVY_LOCK_TIMEOUT") {
      console.error(`heavy-gate: ${error.message}`);
      return LOCK_TIMEOUT_EXIT;
    }
    if (error.code === "HEAVY_LOCK_UNSAFE") {
      console.error(`heavy-gate: ${error.message}`);
      return EXIT_USAGE;
    }
    if (error.code === "HEAVY_LOCK_ABORTED") {
      console.error(`heavy-gate: ${error.message}`);
      return EXIT_USAGE;
    }
    throw error;
  }
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    if (error.code === "HEAVY_LOCK_USAGE") {
      console.error(`heavy-gate: ${error.message}`);
      console.error(usage());
      process.exitCode = EXIT_USAGE;
    } else {
      console.error(`heavy-gate: ${error.stack ?? error.message}`);
      process.exitCode = 1;
    }
  }
}
