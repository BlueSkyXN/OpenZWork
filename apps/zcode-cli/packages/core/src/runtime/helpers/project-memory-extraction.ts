// Modified for the private fork, 2026-09-21: remove product/telemetry wiring in this file.
import { selectActiveConversationBranch, type TraceContext } from "../deps.js";
import {
  buildMemoryExtractionPrompt,
  createMemoryExtractionScheduler,
  personalMemoryText,
  type MemoryExtractionScheduler,
  type MemoryExtractionSnapshot,
} from "../../memory/extraction.js";
import { runMemoryAgentLoop } from "../../memory/memory-agent-loop.js";
import { scanMemoryManifest } from "../../memory/recall/index.js";
import type { AgentRuntimeInternal } from "../internal.js";
import {
  captureProjectMemoryAgentContext,
  createProjectMemoryAgentToolRunner,
  projectMemoryAgentEntries,
  renderProjectMemoryAgentRequest,
  type ProjectMemoryAgentContext,
} from "./project-memory-agent.js";
import { resolveEnabledProjectMemoryRoot } from "./project-memory.js";
import { createRuntimeUserEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";

const EXTRACTION_MAX_TURNS = 5;
const EXTRACTION_DRAIN_TIMEOUT_MS = 60_000;

// OW-P091：仅跳过当轮调度不够，下一次提取还会继承原历史。转述及其答复、
// 工具结果均留在主对话；带引文的本人消息只把原文交给记忆模型。
function extractionEntries(
  entries: readonly RuntimeMessageEntry[],
  messages: MemoryExtractionSnapshot["durableMessages"],
): readonly RuntimeMessageEntry[] {
  // OW-P091：摘要已丢失逐句来源。只在提取副本中排除混入外来材料的压缩边界。
  const mixedSummaries = new Set<string>();
  if (entries.some((entry) => entry.metadata?.compactBoundary)) {
    let mixed = false;
    for (const message of messages) {
      if (message.info.role !== "user") continue;
      if (personalMemoryText(message) !== undefined) mixed = true;
      if (!mixed) continue;
      for (const part of message.parts) {
        if (part.type === "compaction" && part.compactBoundary)
          mixedSummaries.add(part.compactBoundary.boundaryId);
      }
    }
  }
  if (!mixedSummaries.size && !entries.some((entry) => entry.metadata?.memoryInputText !== undefined)) {
    return entries;
  }
  const result: RuntimeMessageEntry[] = [];
  let excludeReply = false;
  for (const entry of entries) {
    const boundary = entry.metadata?.compactBoundary;
    if (boundary && mixedSummaries.has(boundary.boundaryId)) continue;
    if (entry.metadata?.source === "real_user") {
      const text = entry.metadata.memoryInputText;
      excludeReply = text !== undefined;
      if (text) result.push(createRuntimeUserEntry(text));
    }
    if (
      !excludeReply ||
      entry.metadata?.source === "context_prefix" ||
      (entry.kind !== "attachment" && entry.message.role === "system")
    ) {
      result.push(entry);
    }
  }
  return result;
}

interface ProjectMemoryExtractionSnapshot
  extends MemoryExtractionSnapshot, ProjectMemoryAgentContext {}

export type ProjectMemoryExtractionScheduler =
  MemoryExtractionScheduler<ProjectMemoryExtractionSnapshot>;

export function isProjectMemoryEnabled(this: AgentRuntimeInternal): boolean {
  return resolveEnabledProjectMemoryRoot(this.config, this.workspaceRoot) !== undefined;
}

export function scheduleProjectMemoryExtraction(
  runtime: AgentRuntimeInternal,
  input: { model: ProjectMemoryAgentContext["model"]; traceContext: TraceContext },
): void {
  if (runtime.shuttingDown) return;
  // 原因：headless 只关闭自动 Extraction，必须在读取快照或访问文件前返回，避免后台副作用。
  if (runtime.config.memory?.extractionEnabled === false) return;
  // Bash cd 只改变执行 cwd，project Memory 身份必须继续使用会话 workspace root。
  const memoryRoot = resolveEnabledProjectMemoryRoot(runtime.config, runtime.workspaceRoot);
  if (!memoryRoot) return;
  // 原因：这里曾按 remote workspace 跳过提取，把“本进程只是瘦客户端”和“工作区在远端”混为一谈。
  // remote CLI 运行在远端机器上，本身就是执行 agent loop 的一侧，所以和本地一样提取。
  if (!runtime.sessionStore || !runtime.fileSystemPort) return;

  const snapshotBase = captureProjectMemoryAgentContext(runtime, {
    memoryRoot,
    model: input.model,
    operation: "project_memory_extract",
    traceContext: input.traceContext,
  });
  const snapshotBoundaryMessageId = runtime.latestConversationMessageId;
  if (!snapshotBoundaryMessageId) return;
  const firstTurn = runtime.memoryExtractionScheduler ? undefined : input.traceContext.turnId;
  const durableMessages = runtime.sessionStore.messages({ sessionID: runtime.sessionId });
  const session = runtime.sessionStore.getSession(runtime.sessionId);
  const snapshot = Promise.all([durableMessages, session]).then(
    ([messages, scheduledSession]): ProjectMemoryExtractionSnapshot => {
      const activeMessages = selectActiveConversationBranch(messages, {
        branchCutAfterMessageId: scheduledSession?.revert?.branchCutAfterMessageID,
        rewindCreatedMessageId: scheduledSession?.revert?.createdMessageID,
        rewindKeptMessageIds: scheduledSession?.revert?.keptMessageIDs,
        rewindTargetMessageId: scheduledSession?.revert?.targetMessageID,
      });
      const boundaryIndex = activeMessages.findIndex(
        (message) => message.info.id === snapshotBoundaryMessageId,
      );
      if (boundaryIndex < 0) {
        throw new Error("Extraction boundary is missing from the scheduled active branch");
      }
      const durableMessages = activeMessages.slice(0, boundaryIndex + 1);
      // 冷恢复没有进程内游标。首次仅收到代发时，从本轮开始判定，不能靠上一会话的本人发言触发。
      const start = firstTurn
        ? durableMessages.findIndex(({ info }) =>
            info.role === "user" && info.anchor?.turnId === firstTurn && info.anchor.origin === "realUser",
          )
        : -1;
      const onlyCurrentTurn = start > 0 && personalMemoryText(durableMessages[start]!) !== undefined;
      return {
        ...snapshotBase,
        providerEntries: extractionEntries(snapshotBase.providerEntries, durableMessages),
        boundaryMessageId: snapshotBoundaryMessageId,
        durableMessages: onlyCurrentTurn ? durableMessages.slice(start) : durableMessages,
      };
    },
  );

  runtime.memoryExtractionScheduler ??= createMemoryExtractionScheduler((extraction) =>
    executeProjectMemoryExtraction(runtime, extraction),
    () => { for (const notify of runtime.workChanged) notify(); },
  );
  runtime.memoryExtractionScheduler.schedule(snapshot);
}

export async function drainMemoryExtractions(
  this: AgentRuntimeInternal,
  timeoutMs: number | null = EXTRACTION_DRAIN_TIMEOUT_MS,
): Promise<void> {
  const scheduler = this.memoryExtractionScheduler;
  if (!scheduler) return;
  // Runtime 关闭与 benchmark 等待真实收尾；对外关闭期限由 App 管理，不在这里提前放行。
  if (timeoutMs === null) {
    await scheduler.drain();
    return;
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scheduler.drain(),
      new Promise<void>((_resolve, reject) => {
        // 到期只是停止等待；不能向 session 生命周期谎报资源已经释放。
        timeout = setTimeout(
          () => reject(new Error("Memory extraction drain timed out")),
          timeoutMs,
        );
        timeout.unref?.();
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

async function executeProjectMemoryExtraction(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal: AbortSignal;
    messageCount: number;
    snapshot: ProjectMemoryExtractionSnapshot;
  },
) {

  return (async () => {
    try {
      const manifest = await scanMemoryManifest({
        fileSystem: runtime.fileSystemPort!,
        rootDir: input.snapshot.memoryRoot,
        signal: input.abortSignal,
      });
      if (input.abortSignal.aborted) {
        return "aborted" as const;
      }
      const prompt = buildMemoryExtractionPrompt({
        manifest,
        messageCount: input.messageCount,
      });
      await runMemoryAgentLoop({
        abortSignal: input.abortSignal,
        bashShellSelection: input.snapshot.bashShellSelection,
        entries: projectMemoryAgentEntries(input.snapshot, prompt),
        executeToolCalls: createProjectMemoryAgentToolRunner(runtime, input.snapshot),
        maxTurns: EXTRACTION_MAX_TURNS,
        registry: runtime.registry,
        renderRequest: (entries) => renderProjectMemoryAgentRequest(input.snapshot, entries),
        model: input.snapshot.model,
        ...(input.snapshot.reasoningLevel ? { reasoningLevel: input.snapshot.reasoningLevel } : {}), // OpenZWork(OZ-F016)
        rootDir: input.snapshot.memoryRoot,
        workingDirectory: input.snapshot.workingDirectory,
        workspaceRoot: input.snapshot.workspaceRoot,
      });
      return "success" as const;
    } catch (error) {
      if (input.abortSignal.aborted || isAbortError(error)) {
        return "aborted" as const;
      }
      return "error" as const;
    }
  })();
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
