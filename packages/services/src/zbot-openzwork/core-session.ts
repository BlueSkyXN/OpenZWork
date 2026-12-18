import type { ModelSelectionView } from "@zcode/provider";
import type { ServiceLogger } from "#src/logger/serviceLogger.js";
import type { ZbotCore, ZbotStartInput, ZbotStartResult } from "./contract.js";
import type { ZbotAssistantRow, ZbotStore } from "./store.js";
import type { ZbotTrackerPorts } from "./tracking.js";
import { effectiveChatModel, sameSelection } from "./models.js";
import { toRef } from "./session-refs.js";

export interface ZbotWorkspacePort {
  /** 建立专属工作区与助理标记，并在缺少时写入岗位模板；返回规范化后的目录。 */
  prepare(
    path: string,
    templateRoot: string | undefined,
    assistantId: string,
    sessionId?: string,
  ): Promise<string>;
  /** SOUL.md 不存在时写入初始内容，已有时保留。 */
  ensureSoul(
    workspacePath: string,
    initial: string,
    profile?: ZbotAssistantRow["profile"],
  ): Promise<void>;
  /** SOUL.md 不存在时返回空字符串。 */
  readSoul(workspacePath: string): Promise<string>;
  /** 整份原子替换，Hook 始终读到完整文件。 */
  writeSoul(workspacePath: string, content: string): Promise<void>;
}

export interface ZbotProjectPort {
  /** 按目录查找或新建项目，返回项目 ID。项目库是唯一事实源。 */
  ensure(workspacePath: string, name: string, dedicated?: boolean): Promise<string>;
}

/** 普通首发与首次请教共用工作区、模型和名册绑定。仅文字请求还需拿到本次命令 ID。 */
export async function startCoreTurn(
  input: ZbotStartInput,
  textOnly: boolean,
  ports: {
    store: ZbotStore;
    deps: {
      models: { getView(): Promise<ModelSelectionView> };
      logger: Pick<ServiceLogger, "info">;
    };
    client: ZbotTrackerPorts["client"];
    ensure(): Promise<ZbotCore>;
    current(): void;
    now(): number;
    changed(): void;
  },
): Promise<ZbotStartResult & { commandId?: string }> {
  const { store, deps, client, now } = ports;
  const core = await ports.ensure();
  if (core.session) return { creation: "existing", session: core.session };
  const { handle, context } = await client(true);
  // 自定义对话模型直接用于创建，第一轮就按所选模型与档位执行；继承时由 AppControl 取桌面默认模型。
  const view = await deps.models.getView();
  ports.current();
  const chat = effectiveChatModel(store.getAssistant("core")!.models, view);
  const custom = chat && !sameSelection(chat, view.preferredSelection) ? chat : undefined;
  const result = await handle.service.control.createSession(context, {
    project: { kind: "app", projectId: core.projectId, sourceServerId: handle.sourceServerId },
    prompt: input.prompt,
    requestId: input.requestId,
    mode: "build",
    ...(textOnly ? { textOnly: true as const } : {}),
    ...(custom
      ? {
          model: `${custom.providerId}/${custom.modelId}`,
          ...(custom.options?.reasoningLevel
            ? { reasoningLevel: custom.options.reasoningLevel }
            : {}),
        }
      : {}),
  });
  ports.current();
  if (result.creation !== "created" || !result.session)
    return {
      creation: result.creation === "rejected" ? "rejected" : "unknown",
      ...(result.reason ? { reason: result.reason } : {}),
    };
  const session = toRef(result.session, handle.sourceServerId);
  const adopted = store.adoptSession("core", session, now());
  if (chat && adopted.session?.sessionId === session.sessionId)
    store.setChatApplied("core", session.sessionId, chat);
  deps.logger.info(undefined, `zbot core session created session=${session.sessionId}`);
  ports.changed();
  if (textOnly && adopted.session?.sessionId !== session.sessionId) return { creation: "unknown" };
  return {
    creation: "created",
    session: adopted.session ?? session,
    ...(textOnly && result.operation ? { commandId: result.operation.commandId } : {}),
  };
}
