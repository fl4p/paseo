import type { Logger } from "pino";
import type { AgentTimelineItem, ToolCallTimelineItem } from "./agent-sdk-types.js";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentTimelineRow } from "./agent-timeline-store-types.js";
import { isLikelyExternalToolName } from "@getpaseo/protocol/tool-name-normalization";
import { legacyAgentNotificationToolCall } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { isTimelineTurnTrigger } from "@getpaseo/protocol/timeline-turn";
import { buildToolCallDisplayModel } from "@getpaseo/protocol/tool-call-display";
import {
  projectTimelineRows,
  selectItemsByProjectedLimit,
  type TimelineProjectionEntry,
} from "./timeline-projection.js";

const DEFAULT_MAX_ITEMS = 0;
const MAX_TOOL_INPUT_CHARS = 400;
const MAX_TOOL_SUMMARY_CHARS = 200;
const MAX_FORK_METADATA_CHARS = 1_000;
// A fork copies only these kinds.
const FORK_CONTEXT_KINDS: readonly AgentTimelineItem["type"][] = [
  "user_message",
  "assistant_message",
  "tool_call",
];

interface ActivityCuratorOptions {
  maxItems?: number;
  labelAssistantMessages?: boolean;
  includeKinds?: readonly AgentTimelineItem["type"][];
  includeExternalToolInput?: boolean;
}

export interface ActivityEntry {
  text: string;
}

type TextAgentAttachment = Extract<AgentAttachment, { type: "text" }>;

function activityEntry(text: string): ActivityEntry {
  return { text };
}

function appendTextEntry(
  entries: ActivityEntry[],
  item: Extract<AgentTimelineItem, { type: "assistant_message" | "reasoning" }>,
  options?: ActivityCuratorOptions,
) {
  const text = item.text.trim();
  if (!text) return;
  let prefix = options?.labelAssistantMessages ? "[Assistant] " : "";
  if (item.type === "reasoning") prefix = "[Thought] ";
  entries.push(activityEntry(`${prefix}${text}`));
}

function formatToolInputJson(input: unknown): string | null {
  if (input === undefined) {
    return null;
  }
  try {
    const encoded = JSON.stringify(input);
    if (!encoded) {
      return null;
    }
    if (encoded.length <= MAX_TOOL_INPUT_CHARS) {
      return encoded;
    }
    return `${encoded.slice(0, MAX_TOOL_INPUT_CHARS)}...`;
  } catch {
    return null;
  }
}

function formatToolSummary(summary: string | undefined): string | null {
  if (typeof summary !== "string") {
    return null;
  }
  const normalized = summary.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return null;
  }
  if (normalized.length <= MAX_TOOL_SUMMARY_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_TOOL_SUMMARY_CHARS - 3)}...`;
}

function inputFromUnknownDetail(
  detail: Extract<AgentTimelineItem, { type: "tool_call" }>["detail"],
): unknown {
  return detail.type === "unknown" ? detail.input : undefined;
}

export function projectAgentActivityItems(
  items: readonly AgentTimelineItem[],
): AgentTimelineItem[] {
  const rows = items.map((item, index) => ({
    seq: index + 1,
    timestamp: "",
    item,
  }));
  return projectTimelineRows({ rows, mode: "projected" }).map((entry) => entry.item);
}

function shouldIncludeItem(item: AgentTimelineItem, options?: ActivityCuratorOptions): boolean {
  if (!options?.includeKinds) {
    return true;
  }
  return options.includeKinds.includes(item.type);
}

function formatToolCallEntry(
  item: Extract<AgentTimelineItem, { type: "tool_call" }>,
  options?: ActivityCuratorOptions,
): ActivityEntry {
  const inputJson = formatToolInputJson(inputFromUnknownDetail(item.detail));
  const display = buildToolCallDisplayModel({
    name: item.name,
    mcp: item.mcp,
    status: item.status,
    error: item.error,
    detail: item.detail,
    metadata: item.metadata,
  });
  const displayName = display.displayName;
  const summary = formatToolSummary(display.summary);
  if (
    (options?.includeExternalToolInput ?? true) &&
    (item.mcp !== undefined || isLikelyExternalToolName(item.name)) &&
    inputJson
  ) {
    return activityEntry(`[${displayName}] ${inputJson}`);
  }
  return activityEntry(summary ? `[${displayName}] ${summary}` : `[${displayName}]`);
}

function appendBody(entries: ActivityEntry[], text: string | undefined) {
  const body = text?.trim();
  if (body) entries.push(activityEntry(body));
}

function appendToolCallEntries(
  entries: ActivityEntry[],
  item: ToolCallTimelineItem,
  options?: ActivityCuratorOptions,
) {
  if (item.agentMessage?.event === "message") {
    const sender = item.agentMessage.sender;
    entries.push(activityEntry(`[Message received] ${sender.title ?? sender.id}`));
    appendBody(entries, item.agentMessage.text);
    return;
  }
  const legacy = item.agentMessage ? legacyAgentNotificationToolCall(item.agentMessage) : null;
  const call = legacy ? { ...item, ...legacy } : item;
  entries.push(formatToolCallEntry(call, options));
  // A prompt the daemon delivered is read in full, like a person's prompt.
  if (isTimelineTurnTrigger(call) && call.detail.type === "plain_text")
    appendBody(entries, call.detail.text);
}

export function curateProjectedActivityEntries(
  items: readonly AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  if (items.length === 0) {
    return [];
  }

  const maxItems = options?.maxItems ?? DEFAULT_MAX_ITEMS;
  const recentItems = maxItems > 0 && items.length > maxItems ? items.slice(-maxItems) : items;

  const entries: ActivityEntry[] = [];

  for (const item of recentItems) {
    if (!shouldIncludeItem(item, options)) {
      continue;
    }

    switch (item.type) {
      case "user_message":
        entries.push(activityEntry(`[User] ${item.text.trim()}`));
        break;
      case "assistant_message":
      case "reasoning":
        appendTextEntry(entries, item, options);
        break;
      case "tool_call":
        appendToolCallEntries(entries, item, options);
        break;
      case "todo":
        entries.push(activityEntry("[Tasks]"));
        for (const entry of item.items) {
          const checkbox = entry.completed ? "[x]" : "[ ]";
          const text = `- ${checkbox} ${entry.text}`;
          entries.push(activityEntry(text));
        }
        break;
      case "error":
        entries.push(activityEntry(`[Error] ${item.message}`));
        break;
      case "compaction":
        // A compaction opens a marker when it starts and closes it when it ends: only the closing
        // marker is printed, so one compaction reads as one marker. A marker that closed without
        // compacting says which way it ended instead of claiming the session was compacted.
        if (item.status === "completed") entries.push(activityEntry(compactionActivityText(item)));
        break;
      case "provider_switch":
        entries.push(
          activityEntry(`[Switched provider: ${item.fromProvider} -> ${item.toProvider}]`),
        );
        break;
    }
  }

  return entries;
}

function compactionActivityText(item: Extract<AgentTimelineItem, { type: "compaction" }>): string {
  if (item.outcome === "canceled") return "[Compaction canceled]";
  if (item.outcome === "failed") return "[Compaction failed]";
  return "[Compacted]";
}

function curateAgentActivityEntries(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): ActivityEntry[] {
  const collapsed = projectAgentActivityItems(timeline);
  return curateProjectedActivityEntries(collapsed, options);
}

/**
 * Convert normalized agent timeline items into a concise text summary.
 */
export function curateAgentActivity(
  timeline: AgentTimelineItem[],
  options?: ActivityCuratorOptions,
): string {
  const entries = curateAgentActivityEntries(timeline, options);
  return entries.length > 0
    ? entries.map((entry) => entry.text).join("\n")
    : "No activity to display.";
}

export function summarizeAgentActivity(timeline: AgentTimelineItem[], limit?: number) {
  const selection = selectItemsByProjectedLimit({
    items: timeline,
    direction: "tail",
    limit: limit ?? 0,
  });
  const { totalProjected, shownProjected } = selection;
  const noun = totalProjected === 1 ? "activity" : "activities";
  const countHeader =
    limit && shownProjected < totalProjected
      ? `Showing ${shownProjected} of ${totalProjected} ${noun} (limited to ${limit})`
      : `Showing all ${totalProjected} ${noun}`;
  return {
    updateCount: timeline.length,
    content: `${countHeader}\n\n${curateAgentActivity(selection.items)}`,
  };
}

interface ForkCursorBoundary {
  timelineEpoch: string;
  cursor: { epoch: string; seq: number };
}

/**
 * Character budget for the text-attachment fork, and for the provider-switch handoff built on the
 * same curation. The attachment is re-sent as the first user message of a brand-new session, so an
 * unbounded blob both re-inflates history the source session had already compacted away and blows
 * past the target model's context. 60k characters is roughly 15k tokens — a fraction of any current
 * context window, and small enough that the fork does not start out already compacting.
 *
 * A caller that knows better passes `maxChars` to `buildAgentForkContextAttachment`.
 */
export const MAX_FORK_CONTEXT_CHARS = 60_000;

/** Body marker standing where entries were dropped. */
const FORK_CONTEXT_OMISSION_MARKER = "[… earlier history omitted to fit the context budget …]";
/** Body marker closing an entry that was cut short. */
const FORK_CONTEXT_ENTRY_TRUNCATION_MARKER = "[… message truncated to fit the context budget …]";
/**
 * Header notes. They point at the inline markers rather than repeating them,
 * so a reader can tell an omission from a truncation and each marker is
 * emitted in exactly one place.
 */
const FORK_CONTEXT_OMITTED_NOTE =
  "Some earlier history was omitted to fit the context budget; the gap is marked inline.";
const FORK_CONTEXT_ENTRY_TRUNCATED_NOTE =
  "Long messages were cut short to fit the context budget; each cut is marked inline.";
/**
 * Header notes for a source session that had already been compacted.
 *
 * The selection starts strictly after the last completed compaction, so the
 * turns before it are NOT in the body. Which of these two the header carries is
 * the difference between "the provider's summary of that history is below" and
 * "that history is gone" — never imply the first when only the second is true.
 */
const FORK_CONTEXT_COMPACTION_SUMMARIZED_NOTE =
  "The source session was compacted: its earlier turns are not replayed here, " +
  "and are represented by the provider's own compaction summary below.";
const FORK_CONTEXT_COMPACTION_DROPPED_NOTE =
  "The source session was compacted: its earlier turns are not replayed here, " +
  "and no compaction summary was available, so that history is not included at all.";
/** Label opening the compaction summary block in the body. */
const FORK_CONTEXT_SUMMARY_HEADING = "[Compaction summary of the earlier conversation]";
/** Label opening the replayed turns when a compaction summary precedes them. */
const FORK_CONTEXT_SINCE_COMPACTION_HEADING = "[Conversation since the compaction]";

/**
 * Project the timeline and select the rows at or before the fork boundary.
 *
 * Works in projected space: stored rows may themselves be projected items that
 * cover a range of source seqs, so a cursor names a projected row's `seqEnd`.
 * `boundarySelected` is false when no boundary was requested (fork the whole
 * session), in which case `rows` is the full projection.
 */
function selectRowsUpToForkBoundary(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
}): { rows: TimelineProjectionEntry[]; boundarySelected: boolean } {
  const projectedRows = projectTimelineRows({ rows: input.rows, mode: "projected" });
  const boundaryCursor = input.cursorBoundary?.cursor ?? null;
  const boundaryMessageId = input.boundaryMessageId?.trim() || null;
  if (!boundaryCursor && !boundaryMessageId) {
    return { rows: projectedRows, boundarySelected: false };
  }
  if (
    input.cursorBoundary &&
    input.cursorBoundary.cursor.epoch !== input.cursorBoundary.timelineEpoch
  ) {
    throw new Error("Selected timeline position is no longer available.");
  }
  const boundaryIndex = boundaryCursor
    ? projectedRows.findIndex((row) => row.seqEnd === boundaryCursor.seq)
    : projectedRows.findLastIndex(
        (row) => row.item.type === "assistant_message" && row.item.messageId === boundaryMessageId,
      );
  if (boundaryIndex < 0) {
    throw new Error(
      boundaryCursor
        ? "Selected timeline position is no longer available."
        : "Selected assistant message is no longer available.",
    );
  }
  const boundarySeq = projectedRows[boundaryIndex].seqEnd;
  // Only tool calls and plugin cards fold later updates into an earlier row, and a fork doesn't
  // copy plugin cards. So the only row that spans the checkpoint and still reaches the fork is a
  // tool call.
  const rows = projectedRows.flatMap((row) => {
    if (row.seqEnd <= boundarySeq) return [row];
    if (row.seqStart > boundarySeq || row.item.type !== "tool_call") return [];
    return [{ ...row, item: toolCallAtCheckpoint(row.item) }];
  });
  return { rows, boundarySelected: true };
}

/**
 * A tool call that started before the checkpoint and changed after it, such as background work
 * that outlives a reply. The projection keeps only its latest payload, so the fork copies it as
 * still running.
 */
function toolCallAtCheckpoint(item: ToolCallTimelineItem): ToolCallTimelineItem {
  return { ...item, status: "running", error: null };
}

/**
 * Resolve the provider-visible message id a fork boundary points at.
 *
 * The native fork needs a single message id to hand the provider, but a cursor
 * can land on any row (a tool call, a todo update). Walk backwards from the
 * boundary to the nearest row that actually carries a message id — that is the
 * last message the provider knows about at or before the selected position.
 * Returns `null` when no boundary was requested (fork the whole session).
 */
export function resolveForkBoundaryMessageId(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
}): string | null {
  const selected = selectRowsUpToForkBoundary(input);
  if (!selected.boundarySelected) {
    return null;
  }
  const messageId = findLastMessageId(selected.rows);
  if (!messageId) {
    throw new Error("Selected timeline position has no provider message to fork from.");
  }
  return messageId;
}

/** The provider message id of the last message row in `rows`. */
function findLastMessageId(rows: readonly TimelineProjectionEntry[]): string | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const item = rows[index]?.item;
    if (
      item &&
      (item.type === "assistant_message" || item.type === "user_message") &&
      typeof item.messageId === "string" &&
      item.messageId.length > 0
    ) {
      return item.messageId;
    }
  }
  return null;
}

/**
 * Index of the last completed compaction in `rows`, or -1.
 *
 * Everything before it is history the provider has already summarized away;
 * replaying it into a fork is exactly the re-inflation this attachment path
 * used to cause.
 */
function findLastCompletedCompactionIndex(rows: readonly TimelineProjectionEntry[]): number {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const item = rows[index]?.item;
    // A canceled or failed compaction summarized nothing away; it is not a boundary.
    if (item?.type === "compaction" && item.status === "completed" && !item.outcome) {
      return index;
    }
  }
  return -1;
}

function selectForkContextRows(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
}): {
  items: AgentTimelineItem[];
  boundaryCursor: { epoch: string; seq: number } | null;
  boundaryMessageId: string | null;
  startedAtCompaction: boolean;
} {
  const selected = selectRowsUpToForkBoundary(input);
  const compactionIndex = findLastCompletedCompactionIndex(selected.rows);
  const projected = selected.rows.slice(compactionIndex + 1);

  return {
    items: projected.map((entry) => entry.item),
    boundaryCursor: input.cursorBoundary?.cursor ?? null,
    boundaryMessageId: input.boundaryMessageId?.trim() || null,
    startedAtCompaction: compactionIndex >= 0,
  };
}

/**
 * Trim rendered entries to `maxChars`.
 *
 * Three things this has to get right, each of which it previously did not:
 *
 * - the cap is a cap. An entry that does not fit is truncated with a marker,
 *   never kept whole, so no single oversized message can blow past `maxChars`;
 * - the opening user message survives, because losing the original task
 *   statement reliably makes a fork useless;
 * - the newest entry survives, because on a bounded fork that is the message
 *   the user picked as the boundary. Dropping it silently forks at a point the
 *   user did not choose.
 *
 * What was dropped or cut is marked inline, and the caller turns the two flags
 * into a header that says which of the two actually happened.
 */
function applyForkContextBudget(
  entries: readonly ActivityEntry[],
  maxChars: number,
): { entries: ActivityEntry[]; omitted: boolean; truncatedEntries: boolean } {
  const joinedLength = entries.reduce((total, entry) => total + entry.text.length + 1, 0);
  if (maxChars <= 0 || joinedLength <= maxChars) {
    return { entries: [...entries], omitted: false, truncatedEntries: false };
  }

  const first = entries[0];
  const head = first && first.text.startsWith("[User] ") ? first : null;
  const lastIndex = entries.length - 1;
  const last = entries[lastIndex] && entries[lastIndex] !== head ? entries[lastIndex]! : null;
  const middleStart = head ? 1 : 0;
  const middleEnd = last ? lastIndex - 1 : lastIndex;
  const middleCount = middleEnd - middleStart + 1;
  // The gap marker is part of the body, so it has to be paid for out of the
  // same budget it announces.
  const markerCost = middleCount > 0 ? FORK_CONTEXT_OMISSION_MARKER.length + 1 : 0;

  const pinned = fitPinnedEntries(head, last, Math.max(0, maxChars - markerCost));
  const middle = collectForkContextTail(entries, {
    from: middleEnd,
    to: middleStart,
    budget: Math.max(0, maxChars - markerCost - pinned.used),
  });
  const omitted = middle.length < middleCount;

  return {
    entries: [
      ...(pinned.head ? [pinned.head] : []),
      ...(omitted ? [activityEntry(FORK_CONTEXT_OMISSION_MARKER)] : []),
      ...middle,
      ...(pinned.last ? [pinned.last] : []),
    ],
    omitted,
    truncatedEntries: pinned.truncatedEntries,
  };
}

/**
 * Fit the two pinned entries — the opening task and the newest/selected message
 * — into `budget`, truncating rather than dropping either. When both are too
 * big they split the budget; when only one is, it may use whatever the other
 * left behind.
 */
function fitPinnedEntries(
  head: ActivityEntry | null,
  last: ActivityEntry | null,
  budget: number,
): {
  head: ActivityEntry | null;
  last: ActivityEntry | null;
  used: number;
  truncatedEntries: boolean;
} {
  const headCost = head ? head.text.length + 1 : 0;
  const lastCost = last ? last.text.length + 1 : 0;
  if (headCost + lastCost <= budget) {
    return { head, last, used: headCost + lastCost, truncatedEntries: false };
  }
  const share = (mine: number, other: number): number => {
    const half = Math.floor(budget / 2);
    return mine <= half ? mine : Math.max(half, budget - other);
  };
  const headCap = head && last ? share(headCost, lastCost) : budget;
  const lastCap = head && last ? share(lastCost, headCost) : budget;
  const fittedHead = fitEntry(head, headCap);
  const fittedLast = fitEntry(last, lastCap);
  return {
    head: fittedHead.entry,
    last: fittedLast.entry,
    used: fittedHead.cost + fittedLast.cost,
    truncatedEntries: fittedHead.truncated || fittedLast.truncated,
  };
}

/** Fit one entry into `cost` characters (text plus its newline), or drop it. */
function fitEntry(
  entry: ActivityEntry | null,
  cost: number,
): { entry: ActivityEntry | null; cost: number; truncated: boolean } {
  if (!entry) {
    return { entry: null, cost: 0, truncated: false };
  }
  if (entry.text.length + 1 <= cost) {
    return { entry, cost: entry.text.length + 1, truncated: false };
  }
  const cap = cost - 1;
  const marker = `\n${FORK_CONTEXT_ENTRY_TRUNCATION_MARKER}\n`;
  if (cap <= marker.length) {
    // Not even the marker fits: the budget is too small for this entry to say
    // anything, so drop it rather than emit a stub that breaks the cap.
    return { entry: null, cost: 0, truncated: true };
  }
  // Keep both ends, as upstream does: the start states what the entry is about and the end of a
  // long reply is usually its conclusion.
  const available = cap - marker.length;
  const headLength = Math.ceil(available / 2);
  const tailLength = available - headLength;
  const tail = tailLength > 0 ? entry.text.slice(-tailLength) : "";
  return {
    entry: activityEntry(`${entry.text.slice(0, headLength)}${marker}${tail}`),
    cost: cap + 1,
    truncated: true,
  };
}

/**
 * Collect entries backwards from the newest, keeping the run contiguous: the
 * first entry that does not fit ends the walk, and everything before it is
 * announced by the gap marker.
 */
function collectForkContextTail(
  entries: readonly ActivityEntry[],
  window: { from: number; to: number; budget: number },
): ActivityEntry[] {
  const tail: ActivityEntry[] = [];
  let used = 0;
  for (let index = window.from; index >= window.to; index -= 1) {
    const entry = entries[index];
    if (!entry) {
      continue;
    }
    const cost = entry.text.length + 1;
    if (used + cost > window.budget) {
      break;
    }
    used += cost;
    tail.unshift(entry);
  }
  return tail;
}

/**
 * Fit the compaction summary into its share of the budget.
 *
 * It gets at most half, so a long summary cannot squeeze out the turns that
 * came after it, and it is truncated rather than dropped: half a summary still
 * carries the task, none of it carries nothing.
 */
function fitCompactionSummary(summary: string | null | undefined, maxChars: number): string | null {
  const text = summary?.trim();
  if (!text) {
    return null;
  }
  const cap = Math.floor(maxChars / 2) - FORK_CONTEXT_SUMMARY_HEADING.length - 1;
  if (cap <= FORK_CONTEXT_ENTRY_TRUNCATION_MARKER.length) {
    return null;
  }
  const fitted =
    text.length <= cap
      ? text
      : `${text.slice(0, cap - FORK_CONTEXT_ENTRY_TRUNCATION_MARKER.length)}${FORK_CONTEXT_ENTRY_TRUNCATION_MARKER}`;
  return `${FORK_CONTEXT_SUMMARY_HEADING}\n${fitted}`;
}

/**
 * Assemble the attachment body.
 *
 * "No chat history to display." is only correct when there is genuinely nothing
 * to say. A compacted session whose newest row IS the compaction has no
 * replayable turns but does have the summary, and answering with the empty
 * placeholder there is what made a fork of it useless.
 */
function buildForkContextBody(entries: readonly ActivityEntry[], summary: string | null): string {
  const turns = entries.map((entry) => entry.text).join("\n");
  if (!summary) {
    return turns || "No chat history to display.";
  }
  if (!turns) {
    return summary;
  }
  return `${summary}\n\n${FORK_CONTEXT_SINCE_COMPACTION_HEADING}\n${turns}`;
}

function trimContextMetadata(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, MAX_FORK_METADATA_CHARS) : null;
}

function buildForkContextText(input: {
  body: string;
  agentTitle?: string | null;
  cwd?: string | null;
  startedAtCompaction: boolean;
  hasCompactionSummary: boolean;
  omitted: boolean;
  truncatedEntries: boolean;
}): string {
  const header = ["Chat history from a previous Paseo agent."];
  const agentTitle = trimContextMetadata(input.agentTitle);
  const cwd = trimContextMetadata(input.cwd);
  if (agentTitle) {
    header.push(`Source agent: ${agentTitle}`);
  }
  if (cwd) {
    header.push(`Source directory: ${cwd}`);
  }
  if (input.startedAtCompaction) {
    header.push(
      input.hasCompactionSummary
        ? FORK_CONTEXT_COMPACTION_SUMMARIZED_NOTE
        : FORK_CONTEXT_COMPACTION_DROPPED_NOTE,
    );
  }
  if (input.omitted) {
    header.push(FORK_CONTEXT_OMITTED_NOTE);
  }
  if (input.truncatedEntries) {
    header.push(FORK_CONTEXT_ENTRY_TRUNCATED_NOTE);
  }
  return `<chat-history-summary>\n${header.join("\n")}\n\n${input.body}\n</chat-history-summary>`;
}

/**
 * Fetch the provider's compaction summary for a fork attachment, or `null`.
 *
 * The boundary is threaded into the read. Without it a fork bounded at a reply
 * between compaction A and a later compaction B inherited B's summary — content
 * from AFTER the fork point, describing turns the fork does not contain.
 *
 * Two failure modes, both of which must degrade to "the earlier history was
 * dropped" rather than to a failed fork or an invented summary:
 *
 * - the source timeline shows no completed compaction AT OR BEFORE the fork
 *   boundary, so nothing was skipped and reading the provider transcript would
 *   be pointless work;
 * - the read throws (no transcript, an unsupported provider, an I/O error).
 *   The attachment is still worth having, so the error is logged and the header
 *   says the pre-compaction history is gone.
 */
export async function loadForkCompactionSummary(input: {
  agentId: string;
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
  read: (agentId: string, options: { untilMessageId: string | null }) => Promise<string | null>;
  logger?: Logger | null;
}): Promise<string | null> {
  const selected = selectRowsUpToForkBoundary(input);
  // The same question `selectForkContextRows` asks, so the two cannot disagree
  // about which compaction the selection started after.
  if (findLastCompletedCompactionIndex(selected.rows) < 0) {
    return null;
  }
  const untilMessageId = selected.boundarySelected ? findLastMessageId(selected.rows) : null;
  if (selected.boundarySelected && !untilMessageId) {
    // A boundary was requested but nothing at or before it names a provider
    // message, so the read cannot be bounded. Reading unbounded is exactly the
    // leak this bound exists to prevent, so answer "no summary" instead.
    return null;
  }
  try {
    return await input.read(input.agentId, { untilMessageId });
  } catch (error) {
    input.logger?.warn(
      { err: error, agentId: input.agentId },
      "agent.fork_context.compaction_summary_unavailable",
    );
    return null;
  }
}

export function buildAgentForkContextAttachment(input: {
  rows: readonly AgentTimelineRow[];
  cursorBoundary?: ForkCursorBoundary | null;
  boundaryMessageId?: string | null;
  agentTitle?: string | null;
  cwd?: string | null;
  /**
   * The provider's own summary for the last completed compaction AT OR BEFORE
   * the fork boundary, when it has one. The selection below starts after that
   * compaction, so this is the only thing carrying the history it replaced;
   * without it the attachment silently drops that context, and a session whose
   * newest row IS the compaction produces an empty body.
   */
  compactionSummary?: string | null;
  maxChars?: number;
}): {
  attachment: TextAgentAttachment;
  itemCount: number;
  boundaryCursor: { epoch: string; seq: number } | null;
  boundaryMessageId: string | null;
} {
  const selected = selectForkContextRows({
    rows: input.rows,
    cursorBoundary: input.cursorBoundary,
    boundaryMessageId: input.boundaryMessageId,
  });
  const curated = curateProjectedActivityEntries(selected.items, {
    maxItems: 0,
    labelAssistantMessages: true,
    includeKinds: FORK_CONTEXT_KINDS,
    includeExternalToolInput: false,
  });
  const maxChars = input.maxChars ?? MAX_FORK_CONTEXT_CHARS;
  // The summary is only meaningful when the selection actually started at the
  // compaction it belongs to; otherwise its history is already in the body.
  const summary = selected.startedAtCompaction
    ? fitCompactionSummary(input.compactionSummary, maxChars)
    : null;
  const budgeted = applyForkContextBudget(
    curated,
    Math.max(0, maxChars - (summary ? summary.length + 2 : 0)),
  );
  const body = buildForkContextBody(budgeted.entries, summary);
  return {
    attachment: {
      type: "text",
      mimeType: "text/plain",
      contextKind: "chat_history",
      title: "Chat history",
      text: buildForkContextText({
        body,
        agentTitle: input.agentTitle,
        cwd: input.cwd,
        startedAtCompaction: selected.startedAtCompaction,
        hasCompactionSummary: summary !== null,
        omitted: budgeted.omitted,
        truncatedEntries: budgeted.truncatedEntries,
      }),
    },
    itemCount: selected.items.length,
    boundaryCursor: selected.boundaryCursor,
    boundaryMessageId: selected.boundaryMessageId,
  };
}
