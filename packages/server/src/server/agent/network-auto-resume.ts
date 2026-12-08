import { connect } from "node:net";
import type { Logger } from "pino";
import { formatSystemNotificationPrompt } from "./agent-messages/index.js";
import type { AgentManager, AgentManagerEvent } from "./agent-manager.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";
import { startAgentRun } from "./agent-prompt.js";

/**
 * Resumes an agent whose turn failed because the network was gone.
 *
 * Provider CLIs (Claude Code, Codex, ...) retry a dropped connection for a few minutes and then
 * end the turn with an error such as "API Error: Can't reach the API server (ENOTFOUND)". The
 * agent then sits idle until someone types "continue". This service watches for such failures,
 * waits until the network answers again, and sends the agent a short system notice telling it
 * to carry on. Anything the user does in the meantime (a new prompt, a cancel, closing the
 * agent) supersedes the pending resume.
 */

const NETWORK_ERROR_PATTERN = new RegExp(
  [
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENETUNREACH",
    "ENETDOWN",
    "EHOSTUNREACH",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_SOCKET",
    "can't reach the api",
    "cannot reach the api",
    "unable to connect to api",
    "connection error",
    "network error",
    "fetch failed",
    "socket hang up",
    "stream disconnected",
    "error sending request",
    "getaddrinfo",
  ].join("|"),
  "i",
);

export function isNetworkTurnFailure(
  event: Extract<AgentStreamEvent, { type: "turn_failed" }>,
): boolean {
  // Not `diagnostic`: for Claude that is the CLI's stderr tail, which can hold stale network
  // noise (MCP, proxies) from long before an unrelated failure.
  const parts = [event.error, event.code].filter(
    (part): part is string => typeof part === "string",
  );
  return parts.some((part) => NETWORK_ERROR_PATTERN.test(part));
}

/** Resolves true when at least one probe host accepts a TCP connection on 443. */
export type ConnectivityProbe = () => Promise<boolean>;

// Hostnames only: a connect to a bare IP skips DNS, and a DNS outage (ENOTFOUND) is the
// commonest way these turns fail.
const DEFAULT_PROBE_HOSTS = ["api.anthropic.com", "api.openai.com"];

export function createTcpConnectivityProbe(
  hosts: readonly string[] = DEFAULT_PROBE_HOSTS,
  timeoutMs = 5_000,
): ConnectivityProbe {
  const probeHost = (host: string) =>
    new Promise<boolean>((resolve) => {
      const socket = connect({ host, port: 443 });
      const finish = (ok: boolean) => {
        socket.removeAllListeners();
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs, () => finish(false));
      socket.once("connect", () => finish(true));
      socket.once("error", () => finish(false));
    });
  return async () => {
    const results = await Promise.all(hosts.map(probeHost));
    return results.some(Boolean);
  };
}

export interface NetworkAutoResumeOptions {
  agentManager: AgentManager;
  logger: Logger;
  probe?: ConnectivityProbe;
  /** Delay before the first probe, and between probes while offline. */
  pollIntervalMs?: number;
  /** Stop waiting for the network after this long; the agent then stays idle as before. */
  maxWaitMs?: number;
  /** At most this many automatic resumes per agent inside `attemptWindowMs`. */
  maxAttempts?: number;
  attemptWindowMs?: number;
  startRun?: typeof startAgentRun;
}

interface PendingResume {
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number;
  error: string;
  canceled: boolean;
}

export const NETWORK_AUTO_RESUME_PROMPT_HEADER =
  "Your previous turn stopped because the network connection was lost";

export function buildNetworkAutoResumePrompt(error: string): string {
  return formatSystemNotificationPrompt(
    `${NETWORK_AUTO_RESUME_PROMPT_HEADER} (${error.trim().slice(0, 300)}). ` +
      "The connection is back. Continue the task from where you left off; " +
      "re-check the state of anything that was in flight before relying on it.",
  );
}

export class NetworkAutoResumeService {
  private readonly agentManager: AgentManager;
  private readonly logger: Logger;
  private readonly probe: ConnectivityProbe;
  private readonly pollIntervalMs: number;
  private readonly maxWaitMs: number;
  private readonly maxAttempts: number;
  private readonly attemptWindowMs: number;
  private readonly startRun: typeof startAgentRun;
  private readonly pending = new Map<string, PendingResume>();
  private readonly attempts = new Map<string, number[]>();
  /** Agents whose current turn was started by this service. */
  private readonly resuming = new Set<string>();
  /** Agents whose last turn was canceled; a late network failure must not undo the Stop. */
  private readonly canceled = new Set<string>();
  private unsubscribe: (() => void) | null = null;
  private stopped = false;

  constructor(options: NetworkAutoResumeOptions) {
    this.agentManager = options.agentManager;
    this.logger = options.logger.child({ module: "network-auto-resume" });
    this.probe = options.probe ?? createTcpConnectivityProbe();
    this.pollIntervalMs = options.pollIntervalMs ?? 15_000;
    this.maxWaitMs = options.maxWaitMs ?? 12 * 60 * 60_000;
    this.maxAttempts = options.maxAttempts ?? 5;
    this.attemptWindowMs = options.attemptWindowMs ?? 60 * 60_000;
    this.startRun = options.startRun ?? startAgentRun;
  }

  start(): void {
    if (this.unsubscribe) return;
    this.stopped = false;
    this.unsubscribe = this.agentManager.subscribe((event) => this.onEvent(event), {
      replayState: false,
    });
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
    for (const agentId of this.pending.keys()) this.cancel(agentId);
  }

  hasPendingResume(agentId: string): boolean {
    return this.pending.has(agentId);
  }

  private onEvent(event: AgentManagerEvent): void {
    if (event.type === "agent_removed") {
      this.cancel(event.agentId);
      this.attempts.delete(event.agentId);
      this.canceled.delete(event.agentId);
      this.resuming.delete(event.agentId);
      return;
    }
    if (event.type === "agent_state") {
      if (event.agent.lifecycle === "closed") this.cancel(event.agent.id);
      return;
    }
    if (event.type !== "agent_stream") return;
    const { agentId } = event;
    const stream = event.event;
    switch (stream.type) {
      case "turn_started":
        this.canceled.delete(agentId);
        // A turn this service did not start means the user (or a schedule) took over.
        if (!this.resuming.has(agentId)) this.cancel(agentId);
        return;
      case "turn_completed":
        this.resuming.delete(agentId);
        this.attempts.delete(agentId);
        this.cancel(agentId);
        return;
      case "turn_canceled":
        this.resuming.delete(agentId);
        this.canceled.add(agentId);
        this.cancel(agentId);
        return;
      case "turn_failed":
        this.resuming.delete(agentId);
        if (this.canceled.has(agentId)) return;
        if (isNetworkTurnFailure(stream) && this.isEligible(agentId)) {
          this.schedule(agentId, stream.error);
        }
        return;
      default:
        return;
    }
  }

  /**
   * Only agents a person drives directly. Owned agents belong to another daemon; schedule runs
   * and child agents already reported the failure to whoever is waiting on them, and resuming
   * them would duplicate work nobody is watching.
   */
  private isEligible(agentId: string): boolean {
    const agent = this.agentManager.getAgent(agentId);
    if (!agent || agent.lifecycle === "closed" || agent.owner) return false;
    const labels = agent.labels ?? {};
    return !labels["paseo.parent-agent-id"] && !labels["paseo.schedule-id"];
  }

  private schedule(agentId: string, error: string): void {
    this.cancel(agentId);
    const now = Date.now();
    const recent = (this.attempts.get(agentId) ?? []).filter(
      (at) => now - at < this.attemptWindowMs,
    );
    this.attempts.set(agentId, recent);
    if (recent.length >= this.maxAttempts) {
      this.logger.warn(
        { agentId, attempts: recent.length },
        "Network auto-resume limit reached; leaving agent idle",
      );
      return;
    }
    const entry: PendingResume = {
      timer: null,
      deadline: now + this.maxWaitMs,
      error,
      canceled: false,
    };
    this.pending.set(agentId, entry);
    this.logger.info({ agentId, error }, "Turn failed on network error; will resume when online");
    this.arm(agentId, entry);
  }

  private arm(agentId: string, entry: PendingResume): void {
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.tick(agentId, entry);
    }, this.pollIntervalMs);
    entry.timer.unref?.();
  }

  private cancel(agentId: string): void {
    const entry = this.pending.get(agentId);
    if (!entry) return;
    entry.canceled = true;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(agentId);
  }

  private async tick(agentId: string, entry: PendingResume): Promise<void> {
    if (entry.canceled) return;
    let online = false;
    try {
      online = await this.probe();
    } catch (error) {
      this.logger.debug({ err: error, agentId }, "Connectivity probe threw");
    }
    if (entry.canceled) return;
    if (!online) {
      if (Date.now() >= entry.deadline) {
        this.logger.warn({ agentId }, "Network still down; giving up on auto-resume");
        this.pending.delete(agentId);
        return;
      }
      this.arm(agentId, entry);
      return;
    }
    this.pending.delete(agentId);
    await this.resume(agentId, entry.error);
  }

  private async resume(agentId: string, error: string): Promise<void> {
    if (this.stopped) return;
    const agent = this.agentManager.getAgent(agentId);
    // The failure must still be the agent's current state: nothing ran since, nothing cleared it.
    if (!agent || agent.lifecycle !== "error" || agent.lastError !== error) return;
    if (this.agentManager.hasInFlightRun(agentId)) return;
    this.attempts.set(agentId, [...(this.attempts.get(agentId) ?? []), Date.now()]);
    this.resuming.add(agentId);
    this.logger.info({ agentId }, "Network is back; resuming agent");
    try {
      await this.startRun(
        this.agentManager,
        agentId,
        buildNetworkAutoResumePrompt(error),
        this.logger,
      );
    } catch (err) {
      this.resuming.delete(agentId);
      this.logger.warn({ err, agentId }, "Network auto-resume failed to start a run");
    }
  }
}
