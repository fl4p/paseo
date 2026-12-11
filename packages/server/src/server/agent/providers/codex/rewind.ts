import type {
  CodexThreadForkParams,
  CodexThreadForkResponse,
  CodexThreadRevertParams,
  CodexThreadRevertResponse,
  CodexThreadRollbackParams,
  CodexThreadRollbackResponse,
} from "./app-server-transport.js";
import {
  parseCodexThreadForkResponse,
  parseCodexThreadRevertResponse,
  parseCodexThreadRollbackResponse,
} from "./app-server-transport.js";
import { readCodexThreadHistoryMode, type CodexThreadHistoryMode } from "./thread-history.js";
import type { ConversationRewindCut } from "../../agent-sdk-types.js";

export interface CodexRewindClient {
  forkThread?(params: CodexThreadForkParams): Promise<CodexThreadForkResponse>;
  rollbackThread?(params: CodexThreadRollbackParams): Promise<CodexThreadRollbackResponse>;
  revertThread?(params: CodexThreadRevertParams): Promise<CodexThreadRevertResponse>;
  request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
}

export interface CodexUserMessageTurn {
  messageId: string;
  /** The native turn the message started or joined; null when Codex did not say. */
  turnId: string | null;
}

export interface CodexUserMessageTurnIndex {
  resolve(messageId: string): { index: number; turnId: string | null } | null;
  count(): number;
  /** The thread's user messages, in order. A steered message shares its native turn's id. */
  list(): readonly CodexUserMessageTurn[];
}

/**
 * What the provider kept, given the first user message the rewind removed. Codex removes whole
 * native turns, so a steered target takes the earlier messages of its turn with it.
 */
function rewindCut(
  messages: readonly CodexUserMessageTurn[],
  targetIndex: number,
  firstRemoved: number,
): ConversationRewindCut {
  if (firstRemoved === targetIndex) return { kind: "at_target" };
  return { kind: "after", retainedMessageId: messages[firstRemoved - 1]?.messageId ?? null };
}

/** The index of the first message in the native turn of `messages[index]`. */
function turnStart(messages: readonly CodexUserMessageTurn[], index: number): number {
  const turnId = messages[index]?.turnId ?? null;
  if (turnId === null) return index;
  let start = index;
  while (start > 0 && messages[start - 1]!.turnId === turnId) start -= 1;
  return start;
}

/** The index of the first message a rollback of the last `numTurns` native turns removes. */
function rollbackStart(messages: readonly CodexUserMessageTurn[], numTurns: number): number {
  let start = messages.length;
  for (let turns = 0; turns < numTurns && start > 0; turns += 1) {
    start = turnStart(messages, start - 1);
  }
  return start;
}

export interface CodexRewindResult {
  /** The thread holding the pre-rewind conversation, recoverable with `codex resume <id>`. */
  backupThreadId: string;
  /** What the rewind kept, reported to the timeline. */
  cut: ConversationRewindCut;
}

type CodexInPlaceRewind =
  | { method: "thread/revert"; params: CodexThreadRevertParams }
  | { method: "thread/rollback"; params: CodexThreadRollbackParams };

async function forkCodexThread(
  client: CodexRewindClient,
  params: CodexThreadForkParams,
): Promise<CodexThreadForkResponse> {
  if (client.forkThread) {
    return client.forkThread(params);
  }
  return parseCodexThreadForkResponse(await client.request("thread/fork", params));
}

async function rollbackCodexThread(
  client: CodexRewindClient,
  params: CodexThreadRollbackParams,
): Promise<CodexThreadRollbackResponse> {
  if (client.rollbackThread) {
    return client.rollbackThread(params);
  }
  return parseCodexThreadRollbackResponse(await client.request("thread/rollback", params));
}

async function revertCodexThread(
  client: CodexRewindClient,
  params: CodexThreadRevertParams,
): Promise<CodexThreadRevertResponse> {
  if (client.revertThread) {
    return client.revertThread(params);
  }
  return parseCodexThreadRevertResponse(await client.request("thread/revert", params));
}

// Paginated threads reject thread/rollback; thread/revert is their in-place equivalent and needs
// the native id of the first dropped turn.
function planInPlaceRewind(input: {
  historyMode: CodexThreadHistoryMode;
  threadId: string;
  messageId: string;
  turnId: string | null;
  numTurns: number;
}): CodexInPlaceRewind {
  if (input.historyMode === "legacy") {
    return {
      method: "thread/rollback",
      params: { threadId: input.threadId, numTurns: input.numTurns },
    };
  }
  if (!input.turnId) {
    throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
  }
  return {
    method: "thread/revert",
    params: { threadId: input.threadId, beforeTurnId: input.turnId },
  };
}

export async function revertCodexConversation(input: {
  client: CodexRewindClient;
  threadId: string | null;
  messageId: string;
  cwd?: string | null;
  model?: string | null;
  serviceTier?: string | null;
  config?: Record<string, unknown> | null;
  developerInstructions?: string;
  userMessageTurns: CodexUserMessageTurnIndex;
  /** False on Codex 0.156+, which removed thread/rollback. */
  threadRollbackAvailable: boolean;
  /**
   * Only called when the rewind cannot happen in place (a legacy thread on a Codex without
   * thread/rollback) and the agent has to move onto a fork instead.
   */
  setThreadId: (threadId: string) => void | Promise<void>;
}): Promise<CodexRewindResult> {
  const threadId = input.threadId;
  if (!threadId) {
    throw new Error("Codex thread is not ready for rewind");
  }

  const targetTurn = input.userMessageTurns.resolve(input.messageId);
  if (targetTurn === null) {
    throw new Error(`Codex could not find user message ${input.messageId} in the current thread`);
  }

  const messages = input.userMessageTurns.list();
  const currentUserTurnCount = input.userMessageTurns.count();
  const numTurns = currentUserTurnCount - targetTurn.index;
  if (numTurns < 0) {
    throw new Error(`Codex user message ${input.messageId} is outside the current thread`);
  }

  // Codex does not carry the parent thread's config into a fork; without it the
  // forked thread falls back to the default model provider.
  const forkParams: CodexThreadForkParams = {
    threadId,
    cwd: input.cwd ?? null,
    model: input.model ?? null,
    serviceTier: input.serviceTier ?? null,
    ...(input.config ? { config: input.config } : {}),
    ...(input.developerInstructions ? { developerInstructions: input.developerInstructions } : {}),
    // Paseo re-reads the rewound thread through paged history, not the fork reply.
    excludeTurns: true,
    persistExtendedHistory: true,
  };

  const historyMode = await readCodexThreadHistoryMode(input.client, threadId);
  if (historyMode === "legacy" && !input.threadRollbackAvailable) {
    // A legacy thread on Codex 0.156+ can be rewound neither with thread/rollback (removed) nor
    // with thread/revert (paginated only), so fork before the target turn and move onto the
    // fork. This loses the prompt cache for the kept prefix; the untouched original thread is
    // the recovery copy.
    if (!targetTurn.turnId) {
      throw new Error(`Codex could not find the turn containing user message ${input.messageId}`);
    }
    const forked = await forkCodexThread(input.client, {
      ...forkParams,
      beforeTurnId: targetTurn.turnId,
    });
    await input.setThreadId(forked.thread.id);
    return {
      backupThreadId: threadId,
      cut: rewindCut(messages, targetTurn.index, turnStart(messages, targetTurn.index)),
    };
  }

  const rewind = planInPlaceRewind({
    historyMode,
    threadId,
    messageId: input.messageId,
    turnId: targetTurn.turnId,
    numTurns,
  });

  // Codex sends the thread's session id as the OpenAI prompt_cache_key, and a fork gets a new
  // session id. Rewinding the thread itself keeps the key, so the next turn reuses the cached
  // prefix instead of starting cold. The untouched fork is the recovery copy of the pre-rewind
  // conversation: `codex resume <backupThreadId>`.
  const backup = await forkCodexThread(input.client, forkParams);
  const backupThreadId = backup.thread.id;
  // thread/fork subscribes this connection to the new thread; Paseo never drives the backup.
  await input.client.request("thread/unsubscribe", { threadId: backupThreadId });

  // Codex rewind is chat-only by design. File edits from rewound turns stay
  // on disk; a future file primitive would be a separate capability.
  if (rewind.method === "thread/revert") {
    await revertCodexThread(input.client, rewind.params);
    return {
      backupThreadId,
      cut: rewindCut(messages, targetTurn.index, turnStart(messages, targetTurn.index)),
    };
  }
  await rollbackCodexThread(input.client, rewind.params);
  return {
    backupThreadId,
    cut: rewindCut(messages, targetTurn.index, rollbackStart(messages, numTurns)),
  };
}
