import { describe, expect, it, vi } from "vitest";
import {
  buildAgentForkContextAttachment,
  curateAgentActivity,
  loadForkCompactionSummary,
  resolveForkBoundaryMessageId,
} from "./activity-curator.js";
import type { AgentTimelineItem } from "./agent-sdk-types.js";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { formatAgentMessage, projectAgentMessages } from "./agent-messages/index.js";
import { AgentTimeline } from "./timeline/index.js";

function toolCallItem(params: {
  callId: string;
  name: string;
  status?: "running" | "completed" | "failed" | "canceled";
  input?: unknown;
  output?: unknown;
  error?: unknown;
  metadata?: Record<string, unknown>;
  detail?: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"];
}): Extract<AgentTimelineItem, { type: "tool_call" }> {
  const status = params.status ?? "completed";
  const detail = params.detail ?? {
    type: "unknown" as const,
    input: params.input ?? null,
    output: params.output ?? null,
  };
  return {
    type: "tool_call",
    callId: params.callId,
    name: params.name,
    status,
    detail,
    error: status === "failed" ? (params.error ?? { message: "failed" }) : null,
    metadata: params.metadata,
  };
}

function row(seq: number, item: AgentTimelineItem): AgentTimelineRow {
  return {
    seq,
    timestamp: `2026-06-28T00:00:${String(seq).padStart(2, "0")}.000Z`,
    item,
  };
}

/** Rows as the daemon hands them to a fork: projected by the timeline store. */
async function storeTimeline(items: readonly AgentTimelineItem[]) {
  const store = new AgentTimeline();
  const scope = { agentId: "agent-1" };
  await store.create(scope);
  await store.append(
    scope,
    items.map((item) => ({ item })),
  );
  return await store.fetch(scope, { limit: 0 });
}

function backgroundTaskItem(input: { status: "running" | "completed"; log: string }) {
  return toolCallItem({
    callId: "background-task",
    name: "Task",
    status: input.status,
    detail: {
      type: "sub_agent",
      subAgentType: "Explore",
      description: "Audit the migrations",
      log: input.log,
    },
  });
}

describe("curateAgentActivity", () => {
  it("keeps reasoning before the assistant text that followed it", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "reasoning", text: "Check the commands first." },
      { type: "assistant_message", text: "I will list the commands." },
      toolCallItem({
        callId: "shell-order",
        name: "Bash",
        detail: {
          type: "shell",
          command: "ls packages/cli/src/commands/agent/",
          output: "",
          exitCode: 0,
        },
      }),
    ];

    expect(curateAgentActivity(timeline)).toBe(
      "[Thought] Check the commands first.\nI will list the commands.\n[Shell] ls packages/cli/src/commands/agent/",
    );
  });

  it("preserves alternating text kinds, labels, and fragment concatenation", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "assistant_message", text: "First message." },
      { type: "reasoning", text: "First " },
      { type: "reasoning", text: "thought." },
      { type: "assistant_message", text: "Second " },
      { type: "assistant_message", text: "message." },
      { type: "reasoning", text: "Second thought." },
    ];

    expect(curateAgentActivity(timeline, { labelAssistantMessages: true })).toBe(
      "[Assistant] First message.\n[Thought] First thought.\n[Assistant] Second message.\n[Thought] Second thought.",
    );
    expect(curateAgentActivity(timeline, { maxItems: 2 })).toBe(
      "Second message.\n[Thought] Second thought.",
    );
  });

  it("renders delivered agent messages with their event, sender, and body", () => {
    const delivered = (source: Parameters<typeof formatAgentMessage>[0]["source"], text: string) =>
      projectAgentMessages({
        type: "user_message",
        text: formatAgentMessage({ id: `msg-${text.length}`, source, text }),
      })[0]!;
    const timeline: AgentTimelineItem[] = [
      delivered(
        { kind: "agent-message", agentId: "agt_lead", title: "CI lead" },
        "Take ownership.\nRead the handoff.",
      ),
      delivered(
        { kind: "agent-notification", agentId: "agt_child", event: "finished" },
        "Child is done.",
      ),
      delivered(
        {
          kind: "agent-notification",
          agentId: "agt_child",
          title: "Child",
          event: "permission-required",
        },
        "Child needs approval.",
      ),
      // A row an older daemon persisted with notification metadata.
      {
        type: "tool_call",
        callId: "legacy",
        name: "agent_message",
        status: "completed",
        error: null,
        agentMessage: { event: "errored", sender: { id: "agt_old" }, text: "Old failure." },
        detail: { type: "plain_text", text: "Old failure.", icon: "bot" },
      },
    ];

    expect(curateAgentActivity(timeline)).toBe(
      [
        "[Message received] CI lead",
        "Take ownership.\nRead the handoff.",
        "[Agent finished] agt_child",
        "Child is done.",
        "[Agent needs permission] Child",
        "Child needs approval.",
        "[Agent errored] agt_old",
        "Old failure.",
      ].join("\n"),
    );
  });

  it("renders user/assistant/reasoning entries", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "Hello" },
      { type: "assistant_message", text: "Hi" },
      { type: "reasoning", text: "Thinking" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[User] Hello");
    expect(result).toContain("Hi");
    expect(result).toContain("[Thought] Thinking");
  });

  it("uses detail enrichment for tool summaries", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "read-1",
        name: "read_file",
        detail: {
          type: "read",
          filePath: "src/index.ts",
          content: "console.log('hi')",
        },
      }),
      toolCallItem({
        callId: "shell-1",
        name: "shell",
        detail: {
          type: "shell",
          command: "npm test",
          output: "ok",
          exitCode: 0,
        },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Read] src/index.ts");
    expect(result).toContain("[Shell] npm test");
  });

  it("renders terminal tool calls as one-line command summaries", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "terminal-1",
        name: "terminal",
        detail: {
          type: "plain_text",
          label: `skills/paseo-chat/bin/chat.sh post --room storage-revamp --body $'first line

second line'`,
          icon: "square_terminal",
        },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain(
      "[Terminal] skills/paseo-chat/bin/chat.sh post --room storage-revamp --body $'first line second line'",
    );
    expect(result).not.toContain("[Interacted with terminal]");
  });

  it("does not infer summary from raw input when detail is missing", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "shell-no-detail",
        name: "exec_command",
        status: "running",
        input: { command: "npm run lint" },
      }),
      toolCallItem({
        callId: "read-no-detail",
        name: "read_file",
        status: "running",
        input: { path: "src/index.ts" },
      }),
      toolCallItem({
        callId: "search-no-detail",
        name: "web_search",
        status: "running",
        input: { query: "zod union" },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Exec command]");
    expect(result).toContain("[Read file]");
    expect(result).toContain("[Web search]");
    expect(result).not.toContain("npm run lint");
    expect(result).not.toContain("src/index.ts");
    expect(result).not.toContain("zod union");
  });

  it("names an MCP call by its server and tool, whatever the provider calls it", () => {
    const result = curateAgentActivity([
      {
        ...toolCallItem({
          callId: "mcp-1",
          name: "mcp_test_mcp_echo_ping",
          input: { message: "hello" },
        }),
        mcp: { server: "test_mcp", tool: "echo_ping" },
      },
    ]);

    expect(result).toBe('[test_mcp.echo_ping] {"message":"hello"}');
  });

  it("falls back to input json for likely external tools", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "mcp-1",
        name: "paseo__create_agent",
        input: { cwd: "/tmp/repo", initialPrompt: "do the thing" },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toBe('[paseo__create_agent] {"cwd":"/tmp/repo","initialPrompt":"do the thing"}');
  });

  it("summarizes a typed row by its detail when its name looks external", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "hermes-terminal",
        name: 'terminal: echo "whoami: $(whoami)" + 1 command',
        detail: { type: "shell", command: 'echo "whoami: $(whoami)" && uname -s' },
      }),
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toBe('[Shell] echo "whoami: $(whoami)" && uname -s');
  });

  it("collapses repeated tool updates by callId", () => {
    const timeline: AgentTimelineItem[] = [
      toolCallItem({
        callId: "task-1",
        name: "Task",
        status: "running",
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Investigate repository",
          log: "[Read] README.md",
        },
      }),
      toolCallItem({
        callId: "task-1",
        name: "Task",
        status: "running",
        detail: {
          type: "sub_agent",
          subAgentType: "Explore",
          description: "Investigate repository",
          log: "[Read] README.md\n[Bash] ls",
        },
      }),
    ];

    const result = curateAgentActivity(timeline);
    const lines = result.split("\n");

    expect(lines.filter((line) => line.startsWith("[Explore]"))).toEqual([
      "[Explore] Investigate repository",
    ]);
  });

  it("lists each sub-agent as its launch marker", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "assistant_message", text: "Before first child." },
      toolCallItem({
        callId: "child-1",
        name: "Sub-agent",
        detail: {
          type: "sub_agent",
          subAgentType: "Child one",
          description: "First investigation",
          log: "",
        },
      }),
      { type: "assistant_message", text: "Between children." },
      toolCallItem({
        callId: "child-2",
        name: "Sub-agent",
        detail: {
          type: "sub_agent",
          subAgentType: "Child two",
          description: "Second investigation",
          log: "",
        },
      }),
      { type: "assistant_message", text: "After second child." },
    ];

    const result = curateAgentActivity(timeline, { labelAssistantMessages: true });

    expect(result.split("\n")).toEqual([
      "[Assistant] Before first child.",
      "[Child one] First investigation",
      "[Assistant] Between children.",
      "[Child two] Second investigation",
      "[Assistant] After second child.",
    ]);
  });

  it("renders todo/error/compaction entries", () => {
    const timeline: AgentTimelineItem[] = [
      {
        type: "todo",
        items: [
          { text: "One", completed: false },
          { text: "Two", completed: true },
        ],
      },
      { type: "error", message: "boom" },
      { type: "compaction", status: "completed", trigger: "auto" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result).toContain("[Tasks]");
    expect(result).toContain("- [ ] One");
    expect(result).toContain("- [x] Two");
    expect(result).toContain("[Error] boom");
    expect(result).toContain("[Compacted]");
  });

  it("prints one [Compacted] marker per compaction instead of one per status", () => {
    // The log from #10046: a loading item when it starts, a completed one when it ends.
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "/compact" },
      { type: "compaction", status: "loading" },
      { type: "user_message", text: "Reply exactly: SECOND_AFTER" },
      { type: "compaction", status: "completed", trigger: "manual" },
      { type: "assistant_message", text: "SECOND_AFTER" },
    ];

    const result = curateAgentActivity(timeline);

    expect(result.split("\n").filter((line) => line === "[Compacted]")).toHaveLength(1);
    expect(result.split("\n")).toEqual([
      "[User] /compact",
      "[User] Reply exactly: SECOND_AFTER",
      "[Compacted]",
      "SECOND_AFTER",
    ]);
  });

  it("leaves out a compaction that never finished", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "/compact" },
      { type: "compaction", status: "loading" },
    ];

    expect(curateAgentActivity(timeline)).toBe("[User] /compact");
  });

  it("truncates to maxItems", () => {
    const timeline: AgentTimelineItem[] = [
      { type: "user_message", text: "Message 1" },
      { type: "user_message", text: "Message 2" },
      { type: "user_message", text: "Message 3" },
      { type: "user_message", text: "Message 4" },
    ];

    const result = curateAgentActivity(timeline, { maxItems: 2 });

    expect(result).not.toContain("Message 1");
    expect(result).not.toContain("Message 2");
    expect(result).toContain("Message 3");
    expect(result).toContain("Message 4");
  });

  it("returns a default message when timeline is empty", () => {
    expect(curateAgentActivity([])).toBe("No activity to display.");
  });

  it("builds fork context from user messages, assistant messages, and tool summaries", () => {
    const result = buildAgentForkContextAttachment({
      agentTitle: "Source Agent",
      cwd: "/repo",
      boundaryMessageId: "assistant-1",
      rows: [
        row(1, { type: "user_message", text: "Ship the thing", messageId: "user-1" }),
        row(2, { type: "reasoning", text: "private chain of thought" }),
        row(
          3,
          toolCallItem({
            callId: "read-1",
            name: "read_file",
            detail: {
              type: "read",
              filePath: "src/index.ts",
              content: "console.log('hi')",
            },
          }),
        ),
        row(
          4,
          toolCallItem({
            callId: "external-1",
            name: "paseo__create_agent",
            input: { initialPrompt: "do not include raw external tool input" },
          }),
        ),
        row(5, {
          type: "assistant_message",
          text: "Done.",
          messageId: "assistant-1",
        }),
        row(6, {
          type: "assistant_message",
          text: "Later answer.",
          messageId: "assistant-2",
        }),
      ],
    });

    expect(result.boundaryMessageId).toBe("assistant-1");
    expect(result.attachment).toMatchObject({
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
    });
    expect(result.attachment.text).toMatch(/^<chat-history-summary>\n/);
    expect(result.attachment.text).toMatch(/\n<\/chat-history-summary>$/);
    expect(result.attachment.text).toContain("Source agent: Source Agent");
    expect(result.attachment.text).toContain("Source directory: /repo");
    expect(result.attachment.text).toContain("[User] Ship the thing");
    expect(result.attachment.text).toContain("[Read] src/index.ts");
    expect(result.attachment.text).toContain("[paseo__create_agent]");
    expect(result.attachment.text).toContain("[Assistant] Done.");
    expect(result.attachment.text).not.toContain("private chain of thought");
    expect(result.attachment.text).not.toContain("do not include raw external tool input");
    expect(result.attachment.text).not.toContain("Later answer.");
  });

  it("does not cap fork context to the generic recent activity limit", () => {
    const messageRows = Array.from({ length: 25 }, (_, index) =>
      row(index + 1, {
        type: "user_message",
        text: `Message ${index + 1}`,
        messageId: `user-${index + 1}`,
      }),
    );
    const result = buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      rows: [
        ...messageRows,
        row(26, {
          type: "assistant_message",
          text: "Done.",
          messageId: "assistant-1",
        }),
      ],
    });

    expect(result.itemCount).toBe(26);
    expect(result.attachment.text).toContain("[User] Message 1");
    expect(result.attachment.text).toContain("[User] Message 25");
    expect(result.attachment.text).toContain("[Assistant] Done.");
  });

  it("forks at a response that background work outlives, by message id", async () => {
    const { rows } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started.", messageId: "assistant-1" },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "user_message", text: "Any findings?", messageId: "user-2" },
    ]);
    expect(rows[1]).toMatchObject({ seqStart: 2, seqEnd: 4 });

    const result = buildAgentForkContextAttachment({ boundaryMessageId: "assistant-1", rows });

    expect(result.itemCount).toBe(3);
    expect(result.boundaryMessageId).toBe("assistant-1");
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("Any findings?");
  });

  it("forks at a response that background work outlives, by timeline cursor", async () => {
    const { epoch, rows } = await storeTimeline([
      { type: "user_message", text: "Audit in the background", messageId: "user-1" },
      backgroundTaskItem({ status: "running", log: "scanning" }),
      { type: "assistant_message", text: "Audit started." },
      backgroundTaskItem({ status: "completed", log: "FINAL REPORT after the response" }),
      { type: "assistant_message", text: "The audit finished." },
    ]);

    const result = buildAgentForkContextAttachment({
      cursorBoundary: { timelineEpoch: epoch, cursor: { epoch, seq: 3 } },
      rows,
    });

    expect(result.boundaryCursor).toEqual({ epoch, seq: 3 });
    expect(result.itemCount).toBe(3);
    expect(result.attachment.text).toContain(
      "[User] Audit in the background\n[Explore] Audit the migrations\n[Assistant] Audit started.\n",
    );
    expect(result.attachment.text).not.toContain("FINAL REPORT");
    expect(result.attachment.text).not.toContain("The audit finished.");
  });

  it("forks from a checkpoint when a plugin card was updated after it", () => {
    const card = (seq: number, turns: number) =>
      row(seq, {
        type: "plugin",
        id: "memory-receipt",
        pluginId: "memorise",
        kind: "memory-receipt",
        version: 1,
        data: { turns },
      });
    const result = buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      rows: [
        row(1, { type: "user_message", text: "First question", messageId: "user-1" }),
        card(2, 1),
        row(3, { type: "assistant_message", text: "First answer.", messageId: "assistant-1" }),
        row(4, { type: "user_message", text: "Second question", messageId: "user-2" }),
        row(5, { type: "assistant_message", text: "Second answer.", messageId: "assistant-2" }),
        card(6, 2),
      ],
    });

    expect(result.attachment.text).toContain("[User] First question");
    expect(result.attachment.text).toContain("[Assistant] First answer.");
    expect(result.attachment.text).not.toContain("Second question");
    expect(result.attachment.text).not.toContain("memory-receipt");
  });

  it("selects a synthetic assistant error by its timeline cursor", () => {
    const result = buildAgentForkContextAttachment({
      cursorBoundary: {
        timelineEpoch: "timeline-1",
        cursor: { epoch: "timeline-1", seq: 2 },
      },
      rows: [
        row(1, { type: "user_message", text: "Try the task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "[System Error] provider failed" }),
        row(3, {
          type: "assistant_message",
          text: "This belongs to a later turn.",
          messageId: "assistant-2",
        }),
      ],
    });

    expect(result.boundaryCursor).toEqual({ epoch: "timeline-1", seq: 2 });
    expect(result.boundaryMessageId).toBeNull();
    expect(result.attachment.text).toContain("[System Error] provider failed");
    expect(result.attachment.text).not.toContain("This belongs to a later turn.");
  });

  it("rejects a cursor from a previous timeline epoch", () => {
    expect(() =>
      buildAgentForkContextAttachment({
        cursorBoundary: {
          timelineEpoch: "timeline-2",
          cursor: { epoch: "timeline-1", seq: 2 },
        },
        rows: [row(2, { type: "assistant_message", text: "Stale result." })],
      }),
    ).toThrow("Selected timeline position is no longer available.");
  });

  it("rejects missing assistant boundaries instead of silently using the wrong context", () => {
    expect(() =>
      buildAgentForkContextAttachment({
        boundaryMessageId: "missing",
        rows: [row(1, { type: "assistant_message", text: "Done.", messageId: "assistant-1" })],
      }),
    ).toThrow("Selected assistant message is no longer available.");
  });
});

describe("fork context budget and compaction boundary", () => {
  it("starts after the last completed compaction instead of replaying pre-compaction history", () => {
    // The source session already summarized everything before the boundary;
    // replaying it is exactly what inflated a <200k-token session into ~700k.
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "ancient answer", messageId: "assistant-1" }),
        row(3, { type: "compaction", status: "completed", trigger: "auto" }),
        row(4, { type: "user_message", text: "current task", messageId: "user-2" }),
        row(5, { type: "assistant_message", text: "current answer", messageId: "assistant-2" }),
      ],
    });

    expect(result.attachment.text).not.toContain("ancient task");
    expect(result.attachment.text).not.toContain("ancient answer");
    expect(result.attachment.text).toContain("current task");
    expect(result.attachment.text).toContain("current answer");
    // No summary was available, so the header must say the history is GONE,
    // not that something stands in for it.
    expect(result.attachment.text).toContain("no compaction summary was available");
    expect(result.attachment.text).not.toContain("compaction summary below");
    expect(result.itemCount).toBe(2);
  });

  it.each(["canceled", "failed"] as const)(
    "does not treat a %s compaction as a boundary or report it as compacted",
    (outcome) => {
      const rows = [
        row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
        row(2, { type: "compaction", status: "completed", trigger: "manual", outcome }),
        row(3, { type: "user_message", text: "current task", messageId: "user-2" }),
      ];
      const result = buildAgentForkContextAttachment({ rows });

      // Nothing was summarized away, so the history before the marker is still live context.
      expect(result.attachment.text).toContain("ancient task");
      expect(result.attachment.text).not.toContain("The source session was compacted");

      const activity = curateAgentActivity(rows.map((entry) => entry.item));
      expect(activity).toContain(`[Compaction ${outcome}]`);
      expect(activity).not.toContain("[Compacted]");
    },
  );

  it("ignores a compaction that has not completed", () => {
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
        row(2, { type: "compaction", status: "running", trigger: "auto" }),
        row(3, { type: "user_message", text: "current task", messageId: "user-2" }),
      ],
    });

    expect(result.attachment.text).toContain("ancient task");
    expect(result.attachment.text).not.toContain("The source session was compacted");
  });

  it("only skips history before a compaction that precedes the boundary", () => {
    const result = buildAgentForkContextAttachment({
      boundaryMessageId: "assistant-1",
      rows: [
        row(1, { type: "user_message", text: "early task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "early answer", messageId: "assistant-1" }),
        row(3, { type: "compaction", status: "completed", trigger: "auto" }),
        row(4, { type: "user_message", text: "later task", messageId: "user-2" }),
      ],
    });

    // The compaction happened after the selected boundary, so it says nothing
    // about the selected range and must not truncate it.
    expect(result.attachment.text).toContain("early task");
    expect(result.attachment.text).not.toContain("later task");
    expect(result.attachment.text).not.toContain("last compaction omitted");
  });

  it("truncates to the budget, keeping the opening task and the recent tail", () => {
    const filler = "x".repeat(400);
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: "THE ORIGINAL TASK", messageId: "user-1" }),
    ];
    for (let index = 0; index < 20; index += 1) {
      rows.push(
        row(index + 2, {
          type: "user_message",
          text: `middle ${index} ${filler}`,
          messageId: `user-mid-${index}`,
        }),
      );
    }
    rows.push(row(100, { type: "user_message", text: "THE LATEST TASK", messageId: "user-last" }));

    const result = buildAgentForkContextAttachment({ rows, maxChars: 2000 });

    expect(result.attachment.text.length).toBeLessThan(3000);
    expect(result.attachment.text).toContain("THE ORIGINAL TASK");
    expect(result.attachment.text).toContain("THE LATEST TASK");
    expect(result.attachment.text).toContain("middle 19");
    expect(result.attachment.text).not.toContain("middle 0 ");
    expect(result.attachment.text).toContain("earlier history omitted");
  });

  it("caps an oversized opening message instead of keeping it whole", () => {
    // The opener is pinned, but pinned is not the same as unbounded: a single
    // 70k-character first message used to walk straight past the budget.
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: `OPENING ${"o".repeat(70_000)}`, messageId: "user-1" }),
      row(2, { type: "user_message", text: "middle", messageId: "user-2" }),
      row(3, { type: "user_message", text: "THE LATEST TASK", messageId: "user-3" }),
    ];

    const result = buildAgentForkContextAttachment({ rows, maxChars: 2000 });

    expect(result.attachment.text.length).toBeLessThan(2500);
    expect(result.attachment.text).toContain("OPENING ooo");
    expect(result.attachment.text).toContain("THE LATEST TASK");
    expect(result.attachment.text).toContain("message truncated");
  });

  it("keeps the selected boundary message even when it alone exceeds the budget", () => {
    // The newest entry of a bounded fork IS the message the user picked. The
    // old tail loop broke on it and emitted a header claiming only "earlier"
    // history had been dropped.
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: "THE ORIGINAL TASK", messageId: "user-1" }),
      row(2, { type: "user_message", text: "middle", messageId: "user-2" }),
      row(3, {
        type: "assistant_message",
        text: `BOUNDARY ${"b".repeat(70_000)}`,
        messageId: "assistant-3",
      }),
    ];

    const result = buildAgentForkContextAttachment({
      rows,
      boundaryMessageId: "assistant-3",
      maxChars: 2000,
    });

    expect(result.attachment.text).toContain("THE ORIGINAL TASK");
    expect(result.attachment.text).toContain("BOUNDARY bbb");
    expect(result.attachment.text).toContain("message truncated");
    expect(result.attachment.text.length).toBeLessThan(2500);
  });

  it("bounds one oversized fork message without losing its beginning and end", () => {
    // Ported from upstream (#8280 era, there against a 100k budget): an entry cut to fit keeps
    // both ends, because the end of a long reply is usually its conclusion.
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, {
          type: "assistant_message",
          text: "Beginning. " + "x".repeat(1_100_000) + " The end.",
        }),
      ],
      agentTitle: "T".repeat(200_000),
      cwd: "/" + "p".repeat(200_000),
    });
    const text = result.attachment.text;
    expect(text.length).toBeLessThanOrEqual(60_000 + 4_000);
    expect(text).toContain("[Assistant] Beginning.");
    expect(text).toContain("message truncated to fit the context budget");
    expect(text).toContain("The end.");
    expect(text).toMatch(/\n<\/chat-history-summary>$/);
  });

  it("says in the header that history was omitted, not that it was cut short", () => {
    const filler = "x".repeat(400);
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: "THE ORIGINAL TASK", messageId: "user-1" }),
    ];
    for (let index = 0; index < 20; index += 1) {
      rows.push(
        row(index + 2, {
          type: "user_message",
          text: `middle ${index} ${filler}`,
          messageId: `user-mid-${index}`,
        }),
      );
    }
    rows.push(row(100, { type: "user_message", text: "THE LATEST TASK", messageId: "user-last" }));

    const header = buildAgentForkContextAttachment({ rows, maxChars: 2000 }).attachment.text;

    expect(header).toContain("Some earlier history was omitted");
    expect(header).not.toContain("cut short");
  });

  it("says in the header that a message was cut short, not that history was dropped", () => {
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: `OPENING ${"o".repeat(9_000)}`, messageId: "user-1" }),
      row(2, { type: "user_message", text: "THE LATEST TASK", messageId: "user-2" }),
    ];

    const header = buildAgentForkContextAttachment({ rows, maxChars: 2000 }).attachment.text;

    // Nothing was dropped here: both entries are still present, one is shorter.
    expect(header).toContain("cut short");
    expect(header).not.toContain("Some earlier history was omitted");
    expect(header).toContain("THE LATEST TASK");
  });

  it("reports both when history was dropped and a message was cut short", () => {
    const rows: AgentTimelineRow[] = [
      row(1, { type: "user_message", text: `OPENING ${"o".repeat(9_000)}`, messageId: "user-1" }),
    ];
    for (let index = 0; index < 20; index += 1) {
      rows.push(
        row(index + 2, {
          type: "user_message",
          text: `middle ${index} ${"x".repeat(400)}`,
          messageId: `user-mid-${index}`,
        }),
      );
    }
    rows.push(row(100, { type: "user_message", text: "THE LATEST TASK", messageId: "user-last" }));

    const header = buildAgentForkContextAttachment({ rows, maxChars: 2000 }).attachment.text;

    expect(header).toContain("Some earlier history was omitted");
    expect(header).toContain("cut short");
  });

  it("leaves a within-budget history untouched", () => {
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "small task", messageId: "user-1" }),
        row(2, { type: "assistant_message", text: "small answer", messageId: "assistant-1" }),
      ],
      maxChars: 2000,
    });

    expect(result.attachment.text).not.toContain("earlier history omitted");
    expect(result.attachment.text).toContain("small task");
    expect(result.attachment.text).toContain("small answer");
  });
});

describe("resolveForkBoundaryMessageId", () => {
  const rows: AgentTimelineRow[] = [
    row(1, { type: "user_message", text: "task", messageId: "user-1" }),
    row(2, { type: "assistant_message", text: "answer", messageId: "assistant-1" }),
    row(3, { type: "todo", items: [{ text: "step", completed: false }] }),
  ];

  it("returns null when no boundary was requested", () => {
    expect(resolveForkBoundaryMessageId({ rows })).toBeNull();
  });

  it("resolves an assistant message id", () => {
    expect(resolveForkBoundaryMessageId({ rows, boundaryMessageId: "assistant-1" })).toBe(
      "assistant-1",
    );
  });

  it("walks back from a cursor row that carries no message id", () => {
    expect(
      resolveForkBoundaryMessageId({
        rows,
        cursorBoundary: { timelineEpoch: "e1", cursor: { epoch: "e1", seq: 3 } },
      }),
    ).toBe("assistant-1");
  });

  it("rejects a stale cursor", () => {
    expect(() =>
      resolveForkBoundaryMessageId({
        rows,
        cursorBoundary: { timelineEpoch: "e2", cursor: { epoch: "e1", seq: 3 } },
      }),
    ).toThrow("Selected timeline position is no longer available.");
  });

  it("rejects a boundary with no provider message before it", () => {
    expect(() =>
      resolveForkBoundaryMessageId({
        rows: [row(1, { type: "todo", items: [] })],
        cursorBoundary: { timelineEpoch: "e1", cursor: { epoch: "e1", seq: 1 } },
      }),
    ).toThrow("no provider message");
  });
});

describe("fork context compaction summary", () => {
  const COMPACTED_ROWS = [
    row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
    row(2, { type: "assistant_message", text: "ancient answer", messageId: "assistant-1" }),
    row(3, { type: "compaction", status: "completed", trigger: "auto" }),
    row(4, { type: "user_message", text: "current task", messageId: "user-2" }),
  ] as const;

  it("carries the provider's compaction summary into the attachment body", () => {
    // Without this the fork loses everything the compaction preserved: the
    // pre-compaction turns are deliberately not replayed, and the summary that
    // replaced them was never in the timeline to begin with.
    const result = buildAgentForkContextAttachment({
      rows: [...COMPACTED_ROWS],
      compactionSummary: "The user was refactoring the payment adapter.",
    });

    expect(result.attachment.text).toContain("The user was refactoring the payment adapter.");
    expect(result.attachment.text).toContain("[Compaction summary of the earlier conversation]");
    expect(result.attachment.text).toContain("[Conversation since the compaction]");
    expect(result.attachment.text).toContain("current task");
    // The raw pre-compaction turns stay out; only their summary comes through.
    expect(result.attachment.text).not.toContain("ancient answer");
  });

  it("says the earlier history is summarized, not dropped, when a summary exists", () => {
    const result = buildAgentForkContextAttachment({
      rows: [...COMPACTED_ROWS],
      compactionSummary: "Earlier context.",
    });

    expect(result.attachment.text).toContain(
      "represented by the provider's own compaction summary below",
    );
    expect(result.attachment.text).not.toContain("no compaction summary was available");
  });

  it("says the earlier history was dropped when no summary is available", () => {
    // Non-Claude providers keep no summary; the header must not imply one.
    const result = buildAgentForkContextAttachment({ rows: [...COMPACTED_ROWS] });

    expect(result.attachment.text).toContain("no compaction summary was available");
    expect(result.attachment.text).not.toContain("compaction summary below");
  });

  it("never degrades to the empty placeholder when the compaction is the last row", () => {
    // A session compacted as its newest event has nothing left to replay, which
    // used to produce an attachment that said only "No chat history to display".
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
        row(2, { type: "compaction", status: "completed", trigger: "auto" }),
      ],
      compactionSummary: "The user was refactoring the payment adapter.",
    });

    expect(result.attachment.text).not.toContain("No chat history to display.");
    expect(result.attachment.text).toContain("The user was refactoring the payment adapter.");
  });

  it("still says so when there is neither history nor a summary", () => {
    const result = buildAgentForkContextAttachment({
      rows: [
        row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
        row(2, { type: "compaction", status: "completed", trigger: "auto" }),
      ],
    });

    expect(result.attachment.text).toContain("No chat history to display.");
    expect(result.attachment.text).toContain("no compaction summary was available");
  });

  it("ignores a summary when the selection did not start at a compaction", () => {
    // Nothing was skipped, so the pre-compaction history is already in the body
    // and repeating its summary would double it.
    const result = buildAgentForkContextAttachment({
      rows: [row(1, { type: "user_message", text: "only task", messageId: "user-1" })],
      compactionSummary: "Earlier context.",
    });

    expect(result.attachment.text).not.toContain("Earlier context.");
    expect(result.attachment.text).not.toContain("Compaction summary");
  });

  it("keeps the summary inside the character budget, truncating rather than dropping it", () => {
    const result = buildAgentForkContextAttachment({
      rows: [...COMPACTED_ROWS],
      compactionSummary: "S".repeat(5_000),
      maxChars: 400,
    });

    expect(result.attachment.text).toContain("[Compaction summary of the earlier conversation]");
    expect(result.attachment.text).toContain("message truncated to fit the context budget");
    // Half the budget for the summary, the rest for the turns after it.
    expect(result.attachment.text.length).toBeLessThan(400 + 600);
    expect(result.attachment.text).toContain("current task");
  });
});

describe("loadForkCompactionSummary", () => {
  const compactedRows = [
    row(1, { type: "user_message", text: "ancient task", messageId: "user-1" }),
    row(2, { type: "compaction", status: "completed", trigger: "auto" }),
  ];

  it("asks the provider only when the source was actually compacted", async () => {
    const read = vi.fn(async () => "summary");
    expect(await loadForkCompactionSummary({ agentId: "agent-1", rows: compactedRows, read })).toBe(
      "summary",
    );
    // Unbounded fork: the whole session is in scope, so no bound is passed.
    expect(read).toHaveBeenCalledWith("agent-1", { untilMessageId: null });
  });

  it("bounds the read at the fork point so a LATER compaction cannot supply the summary", async () => {
    // compaction A -> the selected reply -> more conversation -> compaction B.
    // Reading unbounded answers with B's summary: content from after the fork
    // point, describing turns the fork does not contain.
    const rows = [
      row(1, { type: "user_message", text: "first", messageId: "user-1" }),
      row(2, { type: "compaction", status: "completed", trigger: "auto" }),
      row(3, { type: "assistant_message", text: "the selected reply", messageId: "msg_cut" }),
      row(4, { type: "user_message", text: "later", messageId: "user-2" }),
      row(5, { type: "compaction", status: "completed", trigger: "auto" }),
      row(6, { type: "assistant_message", text: "after B", messageId: "msg_after" }),
    ];
    const read = vi.fn(async () => "summary A");
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows,
        boundaryMessageId: "msg_cut",
        read,
      }),
    ).toBe("summary A");
    expect(read).toHaveBeenCalledWith("agent-1", { untilMessageId: "msg_cut" });
  });

  it("keeps content unique to a later compaction out of the attachment", async () => {
    const rows = [
      row(1, { type: "user_message", text: "first", messageId: "user-1" }),
      row(2, { type: "compaction", status: "completed", trigger: "auto" }),
      row(3, { type: "assistant_message", text: "the selected reply", messageId: "msg_cut" }),
      row(4, { type: "user_message", text: "later", messageId: "user-2" }),
      row(5, { type: "compaction", status: "completed", trigger: "auto" }),
      row(6, { type: "assistant_message", text: "after B", messageId: "msg_after" }),
    ];
    // Stands in for the provider transcript: unbounded reads answer with B.
    const read = async (_agentId: string, options: { untilMessageId: string | null }) =>
      options.untilMessageId === "msg_cut" ? "Summary A: adapter" : "Summary B: refund flow";

    const attachment = buildAgentForkContextAttachment({
      rows,
      boundaryMessageId: "msg_cut",
      compactionSummary: await loadForkCompactionSummary({
        agentId: "agent-1",
        rows,
        boundaryMessageId: "msg_cut",
        read,
      }),
    });

    expect(attachment.attachment.text).toContain("Summary A: adapter");
    expect(attachment.attachment.text).not.toContain("refund flow");
    expect(attachment.attachment.text).not.toContain("after B");
    expect(attachment.attachment.text).toContain(
      "represented by the provider's own compaction summary below",
    );
  });

  it("skips the read when no compaction happened at or before the boundary", async () => {
    // The only compaction is AFTER the fork point, so nothing was summarized
    // away from what the fork contains.
    const rows = [
      row(1, { type: "user_message", text: "first", messageId: "user-1" }),
      row(2, { type: "assistant_message", text: "the selected reply", messageId: "msg_cut" }),
      row(3, { type: "compaction", status: "completed", trigger: "auto" }),
      row(4, { type: "assistant_message", text: "after", messageId: "msg_after" }),
    ];
    const read = vi.fn(async () => "summary");
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows,
        boundaryMessageId: "msg_cut",
        read,
      }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses to read unbounded when a boundary names no provider message", async () => {
    // Falling back to an unbounded read here is exactly the leak; answering
    // "no summary" is the honest degradation.
    const rows = [
      row(1, { type: "compaction", status: "completed", trigger: "auto" }),
      row(2, { type: "todo", items: [] } as unknown as AgentTimelineItem),
    ];
    const read = vi.fn(async () => "summary");
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows,
        cursorBoundary: { timelineEpoch: "epoch-1", cursor: { epoch: "epoch-1", seq: 2 } },
        read,
      }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("skips the provider read when nothing was compacted away", async () => {
    // Nothing was skipped, so there is no summary to add and no reason to read
    // a transcript that can be megabytes.
    const read = vi.fn(async () => "summary");
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows: [row(1, { type: "user_message", text: "task", messageId: "user-1" })],
        read,
      }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("ignores a compaction that never completed", async () => {
    const read = vi.fn(async () => "summary");
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows: [row(1, { type: "compaction", status: "running", trigger: "auto" })],
        read,
      }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("degrades to no summary rather than failing the fork when the read throws", async () => {
    const warn = vi.fn();
    const read = vi.fn(() => Promise.reject(new Error("transcript unreadable")));
    expect(
      await loadForkCompactionSummary({
        agentId: "agent-1",
        rows: compactedRows,
        read,
        logger: { warn } as unknown as Parameters<typeof loadForkCompactionSummary>[0]["logger"],
      }),
    ).toBeNull();
    // Silently returning null would let the header claim a summary exists; the
    // caller must be able to see that the read failed.
    expect(warn).toHaveBeenCalled();
  });
});
