import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const STATE_PREFIX = "pi-bg-state-";
const STATE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STATE_BYTES = 256 * 1024;
const MAX_ENTRIES = 64;
const PS_TIMEOUT_MS = 2000;
const PS_MAX_BUFFER = 64 * 1024;
const FALLBACK_DEADLINE_GRACE_MS = 60_000;

interface PersistedBackgroundJob {
  pid: number;
  exitPath: string;
  deadlineMs?: number;
}

export interface PiBackgroundJobProbeDeps {
  tempDir?: string;
  now?: () => number;
  isSupervisorAlive?: (pid: number, exitPath: string, deadlineMs?: number) => Promise<boolean>;
}

/**
 * Matches the state-file naming used by Pi's `bash-background` extension:
 * `${tmpdir()}/pi-bg-state-${safePrefix}-${sha256(sessionId).slice(0, 16)}.json`.
 */
export function piBackgroundStatePath(sessionId: string, tempDir = tmpdir()): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
  const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 16);
  return join(tempDir, `${STATE_PREFIX}${safe}-${hash}.json`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isWithinDir(filePath: string, baseDir: string): boolean {
  const rel = relative(resolve(baseDir), resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !rel.startsWith("/") && !rel.includes("\\..\\");
}

export async function isPiBackgroundSupervisorAlive(
  pid: number,
  exitPath: string,
  deadlineMs?: number,
  now = Date.now,
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return false;
  const withinDeadline =
    deadlineMs === undefined || now() <= deadlineMs + FALLBACK_DEADLINE_GRACE_MS;
  if (process.platform === "win32") return withinDeadline;
  try {
    const { stdout } = await execFileAsync("ps", ["-p", String(pid), "-o", "pgid=,args="], {
      encoding: "utf8",
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER,
    });
    const line = stdout.trim();
    if (!line) return false;
    const match = /^(\d+)\s+([\s\S]+)$/.exec(line);
    if (!match) return false;
    return Number(match[1]) === pid && match[2]!.includes(exitPath);
  } catch (err: unknown) {
    // Non-zero exit from `ps` means the PID is gone; spawn/permission/timeout errors
    // fail closed (bounded by deadlineMs) so restricted sandboxes don't kill live jobs.
    const code = (err as NodeJS.ErrnoException & { code?: string | number })?.code;
    if (typeof code === "number") return false;
    return withinDeadline;
  }
}

async function isFreshFile(filePath: string, nowMs: number): Promise<boolean> {
  try {
    const st = await stat(filePath);
    return st.isFile() && nowMs - st.mtimeMs <= STATE_TTL_MS;
  } catch {
    return false;
  }
}

async function readPersistedJobs(
  statePath: string,
  nowMs: number,
): Promise<PersistedBackgroundJob[]> {
  try {
    const st = await stat(statePath);
    if (!st.isFile() || st.size > MAX_STATE_BYTES || nowMs - st.mtimeMs > STATE_TTL_MS) {
      return [];
    }
    const raw = JSON.parse(await readFile(statePath, "utf8"));
    if (!Array.isArray(raw)) return [];
    return raw
      .slice(0, MAX_ENTRIES)
      .filter(
        (item): item is PersistedBackgroundJob =>
          typeof item === "object" &&
          item !== null &&
          typeof item.pid === "number" &&
          typeof item.exitPath === "string" &&
          item.exitPath.length > 0 &&
          (item.deadlineMs === undefined || typeof item.deadlineMs === "number"),
      );
  } catch {
    return [];
  }
}

/**
 * Returns true if the Pi session has any live `bash_background` supervisor or
 * an unacknowledged `.exit.json` sidecar waiting to wake the session.
 */
export async function hasActivePiBackgroundJobs(
  sessionId: string | null | undefined,
  deps: PiBackgroundJobProbeDeps = {},
): Promise<boolean> {
  if (!sessionId || !sessionId.trim()) return false;
  const tempDir = deps.tempDir ?? tmpdir();
  const now = deps.now ?? Date.now;
  const nowMs = now();
  const statePath = piBackgroundStatePath(sessionId.trim(), tempDir);
  const entries = await readPersistedJobs(statePath, nowMs);
  if (entries.length === 0) return false;
  const checkAlive =
    deps.isSupervisorAlive ??
    ((pid: number, exitPath: string, deadlineMs?: number) =>
      isPiBackgroundSupervisorAlive(pid, exitPath, deadlineMs, now));
  for (const entry of entries) {
    if (!isWithinDir(entry.exitPath, tempDir)) continue;
    if (await isFreshFile(entry.exitPath, nowMs)) return true;
    if (await checkAlive(entry.pid, entry.exitPath, entry.deadlineMs)) return true;
  }
  return false;
}
