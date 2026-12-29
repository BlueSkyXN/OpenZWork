import type { AppSessionRef, AppTrustedContext } from "@zcode/session-control/contracts";
import { resolveWorkspaceKey } from "@zcode/shared";
import type { AppControlService } from "#src/app-control/contract.js";
import type { ZbotSessionRef } from "./contract.js";
import {
  targetsOwnSession,
  type ZbotCommandEvent,
  type ZbotCommandTarget,
} from "./session-refs.js";
import type { ZbotStore } from "./store.js";

export interface ZbotCommandSource {
  id: string;
  session: ZbotSessionRef;
  generation: number;
}

/** 已有提交时的来源就只核对它，不再按可能已换绑的名册查找调用方。 */
export function commandSource(
  store: ZbotStore,
  root: AppSessionRef,
  hostId: string,
  captured?: ZbotCommandSource,
) {
  const assistant =
    captured ?? store.findAssistantBySession(root.sourceServerId ?? hostId, root.sessionId);
  if (
    assistant?.id !== "core" ||
    !assistant.session ||
    !targetsOwnSession(root, assistant.session, hostId) ||
    resolveWorkspaceKey(assistant.session) !== resolveWorkspaceKey(root)
  )
    return undefined;
  return { id: assistant.id, session: assistant.session };
}

export interface ZbotCommandObserver {
  /** 拒绝时抛出；null 表示本次不跟踪。只做准入检查的旧观察者仍可返回 void。 */
  admitCommand(
    context: AppTrustedContext,
    target?: ZbotCommandTarget,
  ): Promise<ZbotCommandSource | null | void>;
  recordCommand(event: ZbotCommandEvent, source?: ZbotCommandSource): Promise<void>;
}

/** 写命令的目标：会话引用或会话 ID 二选一（withSessionTarget）。 */
function targetOf(input: {
  session?: { sessionId: string; sourceServerId?: string };
  sessionId?: string;
}): ZbotCommandTarget | undefined {
  const sessionId = input.session?.sessionId ?? input.sessionId;
  if (!sessionId) return undefined;
  const sourceServerId = input.session?.sourceServerId;
  return sourceServerId ? { sessionId, sourceServerId } : { sessionId };
}

/**
 * 在 AppControl 用例层为会话写命令把关，并观察新建和续办的回执交给 Zbot 服务记录委托。
 * 只读命令和打开会话不把关。把关拒绝原样抛给调用方；记录失败只记日志，不改变调用方拿到的结果。
 */
export function observeZbotCommands(
  service: AppControlService,
  observer: () => ZbotCommandObserver | undefined,
  onError: (error: unknown) => void,
): AppControlService {
  const control = service.control;
  const observeDispatch = async (context: AppTrustedContext, target?: ZbotCommandTarget) => {
    // 提交和首个回执之间可能解绑。每次调用各自持有原观察者和来源，不能按回执时的名册倒推。
    const owner = observer();
    const source = await owner?.admitCommand(context, target);
    return async (event: ZbotCommandEvent) => {
      if (!owner || source === null) return;
      try {
        await owner.recordCommand(event, source ?? undefined);
      } catch (error) {
        onError(error);
      }
    };
  };
  const observed: AppControlService["control"] = Object.create(control);
  observed.createSession = async (context, input) => {
    const notify = await observeDispatch(context);
    const result = await control.createSession(context, input);
    await notify({ context, kind: "create", prompt: input.prompt, result });
    return result;
  };
  observed.forkSession = async (context, input) => {
    await observer()?.admitCommand(context);
    return control.forkSession(context, input);
  };
  observed.sendToSession = async (context, input) => {
    const notify = await observeDispatch(context, targetOf(input));
    const result = await control.sendToSession(context, input);
    await notify({ context, kind: "send", prompt: input.prompt, result });
    return result;
  };
  observed.interruptSession = async (context, input) => {
    await observer()?.admitCommand(context, targetOf(input));
    return control.interruptSession(context, input);
  };
  observed.renameSession = async (context, input) => {
    await observer()?.admitCommand(context, targetOf(input));
    return control.renameSession(context, input);
  };
  observed.setSessionArchived = async (context, input) => {
    await observer()?.admitCommand(context, targetOf(input));
    return control.setSessionArchived(context, input);
  };
  observed.setSessionPinned = async (context, input) => {
    await observer()?.admitCommand(context, targetOf(input));
    return control.setSessionPinned(context, input);
  };
  return {
    control: observed,
    nativeDispatchPermit: service.nativeDispatchPermit,
    bind: (binding) => service.bind(binding),
    bindClient: (binding) => service.bindClient(binding),
  };
}
