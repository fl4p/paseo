import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentManager, AgentManagerEvent, AgentSubscriber } from "./agent-manager.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";
import {
  NETWORK_AUTO_RESUME_PROMPT_HEADER,
  NetworkAutoResumeService,
  createTcpConnectivityProbe,
  isNetworkTurnFailure,
} from "./network-auto-resume.js";

const AGENT = "agent-1";
const OFFLINE_ERROR =
  "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)";

function failed(error: string): Extract<AgentStreamEvent, { type: "turn_failed" }> {
  return { type: "turn_failed", provider: "claude", error };
}

function createHarness(options?: {
  maxAttempts?: number;
  maxWaitMs?: number;
  labels?: Record<string, string>;
  owner?: unknown;
}) {
  let subscriber: AgentSubscriber | null = null;
  let online = false;
  let inFlight = false;
  // What the real manager leaves behind after a failed foreground turn.
  let lifecycle = "error";
  let lastError: string | undefined = OFFLINE_ERROR;
  const agentManager = {
    subscribe: (callback: AgentSubscriber) => {
      subscriber = callback;
      return () => {
        subscriber = null;
      };
    },
    getAgent: (id: string) =>
      id === AGENT
        ? {
            id,
            lifecycle,
            lastError,
            labels: options?.labels ?? {},
            owner: options?.owner,
          }
        : null,
    hasInFlightRun: () => inFlight,
  } as unknown as AgentManager;
  const startRun = vi.fn(async () => ({
    disposition: "turn_started" as const,
  }));
  const probe = vi.fn(async () => online);
  const service = new NetworkAutoResumeService({
    agentManager,
    logger: createTestLogger(),
    probe,
    pollIntervalMs: 1_000,
    maxWaitMs: options?.maxWaitMs ?? 60_000,
    maxAttempts: options?.maxAttempts ?? 3,
    startRun: startRun as never,
  });
  service.start();
  const emit = (event: AgentManagerEvent) => subscriber?.(event);
  const stream = (event: AgentStreamEvent) => emit({ type: "agent_stream", agentId: AGENT, event });
  return {
    service,
    startRun,
    probe,
    stream,
    emit,
    setOnline: (value: boolean) => {
      online = value;
    },
    setInFlight: (value: boolean) => {
      inFlight = value;
    },
    setLifecycle: (value: string) => {
      lifecycle = value;
    },
    setLastError: (value: string | undefined) => {
      lastError = value;
    },
  };
}

describe("isNetworkTurnFailure", () => {
  test.each([
    OFFLINE_ERROR,
    "API Error: Connection error.",
    "TypeError: fetch failed",
    "stream disconnected before completion: error sending request for url",
    "getaddrinfo EAI_AGAIN api.openai.com",
    "read ECONNRESET",
  ])("matches %s", (error) => {
    expect(isNetworkTurnFailure(failed(error))).toBe(true);
  });

  test("ignores network noise that is only in the stderr diagnostic", () => {
    expect(
      isNetworkTurnFailure({
        ...failed("Claude stopped unexpectedly (exit code 137)"),
        diagnostic: "mcp server: connect ECONNREFUSED 127.0.0.1:9000\nfetch failed",
      }),
    ).toBe(false);
  });

  test.each([
    "Claude AI usage limit reached",
    "API Error: 400 invalid_request_error: prompt is too long",
    "Claude run failed",
    "Interrupted by user",
  ])("does not match %s", (error) => {
    expect(isNetworkTurnFailure(failed(error))).toBe(false);
  });
});

describe("NetworkAutoResumeService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("waits for the network, then resumes the agent once", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    expect(h.service.hasPendingResume(AGENT)).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.probe).toHaveBeenCalledTimes(5);
    expect(h.startRun).not.toHaveBeenCalled();

    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.startRun).toHaveBeenCalledTimes(1);
    const prompt = h.startRun.mock.calls[0]?.[2] as unknown as string;
    expect(prompt).toContain(NETWORK_AUTO_RESUME_PROMPT_HEADER);
    expect(prompt).toContain("ENOTFOUND");
    expect(h.service.hasPendingResume(AGENT)).toBe(false);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.startRun).toHaveBeenCalledTimes(1);
  });

  test("ignores failures that are not network errors", async () => {
    const h = createHarness();
    h.setOnline(true);
    h.stream(failed("Claude AI usage limit reached"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.service.hasPendingResume(AGENT)).toBe(false);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("a user-started turn supersedes the pending resume", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.stream({ type: "turn_started", provider: "claude" });
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("a cancel or a closed agent drops the pending resume", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.stream({ type: "turn_canceled", provider: "claude", reason: "user" });
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();

    h.setOnline(false);
    h.stream(failed(OFFLINE_ERROR));
    h.setLifecycle("closed");
    h.emit({
      type: "agent_state",
      agent: { id: AGENT, lifecycle: "closed" } as never,
    });
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("does not resume an agent that is already running", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.setInFlight(true);
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("its own resumed turn does not cancel itself, and repeated failures are capped", async () => {
    const h = createHarness({ maxAttempts: 2 });
    h.setOnline(true);
    for (let i = 0; i < 4; i += 1) {
      h.stream(failed(OFFLINE_ERROR));
      await vi.advanceTimersByTimeAsync(1_000);
      // The resumed turn starts and immediately fails on the network again.
      h.stream({ type: "turn_started", provider: "claude" });
    }
    expect(h.startRun).toHaveBeenCalledTimes(2);
  });

  test("a completed turn resets the attempt budget", async () => {
    const h = createHarness({ maxAttempts: 1 });
    h.setOnline(true);
    h.stream(failed(OFFLINE_ERROR));
    await vi.advanceTimersByTimeAsync(1_000);
    h.stream({ type: "turn_started", provider: "claude" });
    h.stream({ type: "turn_completed", provider: "claude" });
    h.stream(failed(OFFLINE_ERROR));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.startRun).toHaveBeenCalledTimes(2);
  });

  test("gives up after maxWaitMs offline", async () => {
    const h = createHarness({ maxWaitMs: 3_000 });
    h.stream(failed(OFFLINE_ERROR));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.service.hasPendingResume(AGENT)).toBe(false);
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("a network failure arriving after a Stop is not resumed", async () => {
    const h = createHarness();
    h.setOnline(true);
    h.stream({ type: "turn_canceled", provider: "claude", reason: "user" });
    h.stream(failed(OFFLINE_ERROR));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("a completed turn drops a pending resume", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.stream({ type: "turn_completed", provider: "claude" });
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("does not resume when the failure is no longer the agent's state", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.setLifecycle("idle");
    h.setLastError(undefined);
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test.each([
    ["a child agent", { labels: { "paseo.parent-agent-id": "parent" } }],
    ["a schedule run", { labels: { "paseo.schedule-id": "sched" } }],
    ["an agent owned by another daemon", { owner: { kind: "daemon" } }],
  ])("skips %s", async (_name, options) => {
    const h = createHarness(options);
    h.setOnline(true);
    h.stream(failed(OFFLINE_ERROR));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });

  test("does not start a run after stop()", async () => {
    const h = createHarness();
    h.stream(failed(OFFLINE_ERROR));
    h.service.stop();
    h.setOnline(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.startRun).not.toHaveBeenCalled();
  });
});

describe("createTcpConnectivityProbe", () => {
  test("a host that does not resolve counts as offline", async () => {
    await expect(createTcpConnectivityProbe(["paseo-probe.invalid"], 2_000)()).resolves.toBe(false);
  });
});
