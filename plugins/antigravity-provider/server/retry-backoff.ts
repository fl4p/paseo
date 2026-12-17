import { readdirSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AcpSessionAttachContext, AcpSessionObserver } from "@getpaseo/plugin/server/acp";
import type { ProviderTimelineItem } from "@getpaseo/plugin/server/provider";

const DEFAULT_POLL_INTERVAL_MS = 500;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_READ_BYTES_PER_POLL = 1024 * 1024;
const MAX_PARTIAL_LINE_CHARS = 16 * 1024;
// Margin for filesystem mtime granularity when filtering out stale logs from reused PIDs.
const PID_REUSE_MTIME_MARGIN_MS = 2_000;

// agy 1.5.x suppresses retry attempts over ACP JSON-RPC and logs each backoff only to its per-PID
// glog file:
//   I1217 17:43:18.254804 29063 machine_generate.go:598] Run: attempt 2 failed (RESOURCE_EXHAUSTED (code 429): ...), retrying in 4.959014872s
const RETRY_LOG_LINE_RE =
  /\bmachine_generate\.go:\d+\]\s+Run:\s+attempt\s+(\d+)\s+failed\s+\((.+)\),\s+retrying\s+in\s+([0-9a-zA-Z.µμ]+)\s*$/;

const GO_DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|s|m|h)/g;
const WARNING_MESSAGE_PREFIX_RE = /^\s*⚠/;
const WARNING_CHUNK_FRAME_RE = /(?:^|\n)⚠\s*/;

export interface AgyRetryEvent {
  attempt: number;
  rawError: string;
  delayMs: number;
}

interface ActiveRetryState {
  callId: string;
  attempt: number;
  delayMs: number;
  rawError: string;
  summary: string;
}

type RetryOutcome =
  | { status: "running" }
  | { status: "completed" }
  | { status: "canceled" }
  | { status: "failed"; error: string };

const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

/** Parses Go `time.Duration.String()` values (e.g. `4s`, `4.959014872s`, `1m5.2s`, `500ms`). */
export function parseGoDurationMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let totalMs = 0;
  let consumed = 0;
  GO_DURATION_TOKEN_RE.lastIndex = 0;
  for (
    let match = GO_DURATION_TOKEN_RE.exec(trimmed);
    match;
    match = GO_DURATION_TOKEN_RE.exec(trimmed)
  ) {
    if (match.index !== consumed) return null;
    const value = Number(match[1]);
    const unitMs = DURATION_UNIT_MS[match[2]!];
    if (!Number.isFinite(value) || unitMs === undefined) return null;
    totalMs += value * unitMs;
    consumed = match.index + match[0].length;
  }
  return consumed === trimmed.length ? totalMs : null;
}

/** Formats a backoff delay concisely for the compact timeline status row. */
export function formatBackoffDelay(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1s";
  const roundedMs = Math.round(ms);
  if (roundedMs < 1_000) return `${Math.max(1, roundedMs)}ms`;
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Extracts a short human-readable reason (e.g. `429 RESOURCE_EXHAUSTED`) from a raw API error. */
export function summarizeRetryError(rawError: string): string {
  const trimmed = rawError.trim();
  const statusWithCode = /^([A-Z][A-Z0-9_]+)\s*\(code\s+(\d+)\)/i.exec(trimmed);
  if (statusWithCode) {
    return `${statusWithCode[2]} ${statusWithCode[1]!.toUpperCase()}`;
  }
  const codeOnly = /\b(?:code|HTTP|status)\s+(\d{3})\b/i.exec(trimmed);
  if (codeOnly) {
    return `HTTP ${codeOnly[1]}`;
  }
  const withoutUrl = trimmed.replace(/\s*Please refer to https?:\/\/\S+.*$/i, "").trim();
  const firstSentence = (withoutUrl.split(/(?:\.\s+|\r?\n)/)[0] ?? withoutUrl)
    .replace(/\.+$/, "")
    .trim();
  return firstSentence.length > 72 ? `${firstSentence.slice(0, 69)}...` : firstSentence;
}

/** Parses one line from `agy acp`'s per-PID glog file. Returns `null` for non-retry lines. */
export function parseAgyRetryLogLine(line: string): AgyRetryEvent | null {
  const match = RETRY_LOG_LINE_RE.exec(line);
  if (!match) return null;
  const attempt = Number(match[1]);
  const rawError = match[2]?.trim() ?? "";
  const delayMs = parseGoDurationMs(match[3] ?? "");
  if (!Number.isInteger(attempt) || attempt <= 0 || !rawError || delayMs === null) return null;
  return { attempt, rawError, delayMs };
}

/** Resolves `agy`'s log directory from the spawned child's environment. */
export function resolveAgyLogDir(env: Readonly<Record<string, string | undefined>>): string {
  const explicitAppData = env.ANTIGRAVITY_APP_DATA_DIR?.trim();
  if (explicitAppData) return path.join(explicitAppData, "log");
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return path.join(home, ".gemini", "antigravity-cli", "log");
}

function selectNewestPidLogSync(
  logDir: string,
  pid: number,
  minMtimeMs?: number,
): { path: string; size: number } | null {
  const suffix = `-${pid}.log`;
  let entries: string[];
  try {
    entries = readdirSync(logDir);
  } catch {
    return null;
  }
  const candidates = entries.filter((name) => name.startsWith("acp-") && name.endsWith(suffix));
  if (candidates.length === 0) return null;

  let newest: { path: string; size: number; mtimeMs: number } | null = null;
  for (const name of candidates) {
    const fullPath = path.join(logDir, name);
    try {
      const info = statSync(fullPath);
      if (minMtimeMs !== undefined && info.mtimeMs < minMtimeMs) continue;
      if (!newest || info.mtimeMs >= newest.mtimeMs) {
        newest = { path: fullPath, size: info.size, mtimeMs: info.mtimeMs };
      }
    } catch {
      // Ignore files that disappeared between readdir and stat.
    }
  }
  return newest ? { path: newest.path, size: newest.size } : null;
}

/** Finds the newest `acp-*-<pid>.log` file in `logDir`, or `null` if none exists yet. */
export async function findAgyPidLogFile(
  logDir: string,
  pid: number,
  options?: { minMtimeMs?: number },
): Promise<string | null> {
  const suffix = `-${pid}.log`;
  let entries: string[];
  try {
    entries = await readdir(logDir);
  } catch {
    return null;
  }
  const candidates = entries.filter((name) => name.startsWith("acp-") && name.endsWith(suffix));
  if (candidates.length === 0) return null;

  let newestPath: string | null = null;
  let newestMtimeMs = -1;
  for (const name of candidates) {
    const fullPath = path.join(logDir, name);
    try {
      const info = await stat(fullPath);
      if (options?.minMtimeMs !== undefined && info.mtimeMs < options.minMtimeMs) continue;
      if (info.mtimeMs >= newestMtimeMs) {
        newestMtimeMs = info.mtimeMs;
        newestPath = fullPath;
      }
    } catch {
      // Ignore files that disappeared between readdir and stat.
    }
  }
  return newestPath;
}

function pluralizeRetries(count: number): string {
  return count === 1 ? "1 retry" : `${count} retries`;
}

function buildRetryTimelineItem(
  retry: ActiveRetryState,
  outcome: RetryOutcome,
): Extract<ProviderTimelineItem, { type: "tool_call" }> {
  let label: string;
  if (outcome.status === "running") {
    const delay = formatBackoffDelay(retry.delayMs);
    label = retry.summary
      ? `Attempt ${retry.attempt} · retrying in ${delay} (${retry.summary})`
      : `Attempt ${retry.attempt} · retrying in ${delay}`;
  } else if (outcome.status === "completed") {
    label = `Recovered after ${pluralizeRetries(retry.attempt)}`;
  } else if (outcome.status === "canceled") {
    label = `Canceled during attempt ${retry.attempt}`;
  } else {
    label = retry.summary
      ? `Failed after ${pluralizeRetries(retry.attempt)} (${retry.summary})`
      : `Failed after ${pluralizeRetries(retry.attempt)}`;
  }

  const base = {
    type: "tool_call" as const,
    id: retry.callId,
    callId: retry.callId,
    name: "antigravity_retry",
    detail: {
      type: "plain_text" as const,
      label,
      text: retry.rawError,
      icon: "sparkles" as const,
    },
    metadata: { synthetic: true, source: "antigravity_retry_backoff" },
  };
  if (outcome.status === "failed") {
    return { ...base, status: "failed", error: outcome.error };
  }
  return { ...base, status: outcome.status, error: null };
}

export interface AgyRetryBackoffOptions {
  pollIntervalMs?: number;
}

/**
 * Tails `agy acp`'s per-PID log file while a prompt turn is active and publishes one live-updating
 * synthetic status row per retry/backoff episode.
 */
export function createAgyRetryBackoffObserver(
  context: AcpSessionAttachContext,
  options?: AgyRetryBackoffOptions,
): AcpSessionObserver | null {
  const pid = context.pid;
  if (pid === undefined) return null;

  const logDir = resolveAgyLogDir(context.env);
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const minMtimeMs = Date.now() - PID_REUSE_MTIME_MARGIN_MS;

  let logPath: string | null = null;
  let offset = 0;
  let partialLine = "";
  let decoder = new StringDecoder("utf8");
  let turnActive = false;
  let turnGeneration = 0;
  let currentTurnId = "";
  let episode = 0;
  let activeRetry: ActiveRetryState | null = null;
  let sawWarningMessage = false;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let closed = false;

  const resetLogCursor = (): void => {
    logPath = null;
    offset = 0;
    partialLine = "";
    decoder = new StringDecoder("utf8");
  };

  // Locate the per-PID log file eagerly so onTurnStart can seek straight to EOF synchronously.
  const initial = selectNewestPidLogSync(logDir, pid, minMtimeMs);
  if (initial) {
    logPath = initial.path;
    offset = initial.size;
  }

  const stopPolling = (): void => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const emitRetry = (retry: ActiveRetryState, outcome: RetryOutcome): void => {
    try {
      context.emit({
        type: "timeline",
        item: buildRetryTimelineItem(retry, outcome),
      });
    } catch {
      // Best-effort status row; never surface observer errors as unhandled rejections.
    }
  };

  const isCurrentTurn = (generation: number): boolean =>
    !closed && turnActive && generation === turnGeneration;

  const consumeChunk = (text: string, generation: number): void => {
    const combined = `${partialLine}${text}`;
    const lines = combined.split("\n");
    const trailing = lines.pop() ?? "";
    partialLine =
      trailing.length > MAX_PARTIAL_LINE_CHARS
        ? trailing.slice(trailing.length - MAX_PARTIAL_LINE_CHARS)
        : trailing;

    for (const rawLine of lines) {
      if (!isCurrentTurn(generation)) return;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      const event = parseAgyRetryLogLine(line);
      if (!event) continue;
      if (!activeRetry) {
        episode += 1;
        sawWarningMessage = false;
      }
      activeRetry = {
        callId: activeRetry?.callId ?? `antigravity-retry:${currentTurnId}:${episode}`,
        attempt: event.attempt,
        delayMs: event.delayMs,
        rawError: event.rawError,
        summary: summarizeRetryError(event.rawError),
      };
      emitRetry(activeRetry, { status: "running" });
    }
  };

  const resetIfSameLog = (targetPath: string, generation: number): void => {
    if (generation === turnGeneration && logPath === targetPath) {
      resetLogCursor();
    }
  };

  const readLogDelta = async (
    targetPath: string,
    size: number,
    generation: number,
  ): Promise<void> => {
    const handle = await open(targetPath, "r").catch(() => null);
    if (!handle) {
      resetIfSameLog(targetPath, generation);
      return;
    }
    try {
      let remaining = Math.min(size - offset, MAX_READ_BYTES_PER_POLL);
      const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, remaining));
      while (remaining > 0 && isCurrentTurn(generation)) {
        const readOffset = offset;
        const toRead = Math.min(buffer.length, remaining);
        const { bytesRead } = await handle.read(buffer, 0, toRead, readOffset);
        if (!isCurrentTurn(generation) || bytesRead <= 0) break;
        offset = readOffset + bytesRead;
        remaining -= bytesRead;
        consumeChunk(decoder.write(buffer.subarray(0, bytesRead)), generation);
      }
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const pollOnce = async (): Promise<void> => {
    if (!turnActive || closed || pollInFlight) return;
    const generation = turnGeneration;
    pollInFlight = true;
    try {
      if (!logPath) {
        const discovered = await findAgyPidLogFile(logDir, pid, { minMtimeMs });
        if (!discovered || !isCurrentTurn(generation)) return;
        logPath = discovered;
      }
      const targetPath = logPath;
      const fileStat = await stat(targetPath).catch(() => null);
      if (!fileStat) {
        resetIfSameLog(targetPath, generation);
        return;
      }
      if (!isCurrentTurn(generation)) return;
      if (fileStat.size < offset) {
        offset = 0;
        partialLine = "";
        decoder = new StringDecoder("utf8");
      }
      if (fileStat.size === offset) return;
      await readLogDelta(targetPath, fileStat.size, generation);
    } finally {
      pollInFlight = false;
    }
  };

  return {
    onTurnStart(turnId) {
      if (closed) return;
      turnGeneration += 1;
      turnActive = true;
      currentTurnId = turnId;
      episode = 0;
      activeRetry = null;
      sawWarningMessage = false;
      partialLine = "";
      decoder = new StringDecoder("utf8");
      if (logPath) {
        try {
          offset = statSync(logPath).size;
        } catch {
          resetLogCursor();
        }
      }
      if (!logPath) {
        const discovered = selectNewestPidLogSync(logDir, pid, minMtimeMs);
        if (discovered) {
          logPath = discovered.path;
          offset = discovered.size;
        }
      }
      stopPolling();
      pollTimer = setInterval(() => {
        void pollOnce().catch(() => undefined);
      }, pollIntervalMs);
      pollTimer.unref?.();
    },

    onTurnActivity(activity) {
      if (!turnActive || closed) return;
      if (activity.kind === "assistant_message") {
        if (activity.delta.trim().length === 0) return;
        if (
          WARNING_CHUNK_FRAME_RE.test(activity.delta) ||
          WARNING_MESSAGE_PREFIX_RE.test(activity.text)
        ) {
          sawWarningMessage = true;
          return;
        }
      } else if (activity.kind === "reasoning" && activity.delta.trim().length === 0) {
        return;
      }
      sawWarningMessage = false;
      if (activeRetry) {
        const settled = activeRetry;
        activeRetry = null;
        emitRetry(settled, { status: "completed" });
      }
    },

    onTurnEnd(state, error) {
      turnGeneration += 1;
      turnActive = false;
      stopPolling();
      if (!activeRetry || closed) return;
      const retry = activeRetry;
      activeRetry = null;
      if (state === "canceled") {
        emitRetry(retry, { status: "canceled" });
        return;
      }
      if (state === "failed" || sawWarningMessage) {
        emitRetry(retry, {
          status: "failed",
          error: error?.message ?? retry.rawError,
        });
        return;
      }
      emitRetry(retry, { status: "completed" });
    },

    close() {
      closed = true;
      turnGeneration += 1;
      turnActive = false;
      activeRetry = null;
      stopPolling();
    },
  };
}
