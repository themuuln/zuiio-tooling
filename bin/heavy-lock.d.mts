export type HeavyLockEnv = Record<string, string | undefined>;

export interface HeavyLockOwner {
  pid: number;
  ppid: number;
  token: string;
  label: string;
  command: string;
  cwd: string;
  host: string;
  startedAt: string;
  startedAtMs: number;
  processStartedAt: string | null;
}

export interface HeavyLockHandle {
  lockDir: string;
  token: string | null;
  nested: boolean;
  disabled: boolean;
  owner: HeavyLockOwner | null;
  reason: string | null;
  release(): boolean;
}

export interface HeavyLockOptions {
  /** What this holder is doing; shown to waiters. */
  label?: string;
  /** Seconds to wait for a live holder (default 600, or BUNDMAA_HEAVY_LOCK_WAIT). */
  waitSeconds?: number;
  /** Retry interval in milliseconds (default 750). */
  pollMs?: number;
  /** Install exit/signal cleanup in this process (default true). */
  manageProcess?: boolean;
  env?: HeavyLockEnv;
  log?: (message: string) => void;
}

export interface HeavyLockInspection {
  lockDir: string;
  exists: boolean;
  owner: HeavyLockOwner | null;
  /** Milliseconds since the gate directory last changed. */
  ageMs: number;
  /** True when a holder is recorded and provably alive. */
  alive: boolean;
  /** True when the recorded holder is provably gone. */
  stale: boolean;
  reason: string | null;
}

export interface HeavyLockRunResult {
  code: number;
  signal: string | null;
}

export const TOKEN_ENV: string;
export const WAIT_ENV: string;
export const LEGACY_WAIT_ENV: string;
export const DIR_ENV: string;
export const DISABLE_ENV: string;
export const LOCK_TIMEOUT_EXIT: number;

export function lockDirectory(env?: HeavyLockEnv): string;
export function heavyLockDisabled(env?: HeavyLockEnv): boolean;
export function inspectLock(env?: HeavyLockEnv): HeavyLockInspection;
export function acquireHeavyLock(
  options?: HeavyLockOptions,
): Promise<HeavyLockHandle>;
export function releaseHeavyLock(
  handle: HeavyLockHandle | null | undefined,
): boolean;
export function withHeavyLock<T>(
  options: HeavyLockOptions,
  task: (handle: HeavyLockHandle) => T | Promise<T>,
): Promise<T>;
export function runUnderHeavyLock(
  argv: readonly string[],
  options?: HeavyLockOptions,
): Promise<HeavyLockRunResult>;
