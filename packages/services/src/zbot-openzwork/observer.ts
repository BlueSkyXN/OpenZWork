import type { AppTrustedContext } from "@zcode/session-control/contracts";
import type { AppControlService } from "#src/app-control/contract.js";
import type { ZbotCommandEvent, ZbotCommandTarget } from "#src/zbot-openzwork/service.js";

export interface ZbotCommandObserver {
  /** 提交前把关；拒绝时抛出，命令不执行。新建和分叉没有 target。 */
  admitCommand(context: AppTrustedContext, target?: ZbotCommandTarget): Promise<void>;
  recordCommand(event: ZbotCommandEvent): Promise<void>;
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
  const notify = async (event: ZbotCommandEvent) => {
    try {
      await observer()?.recordCommand(event);
    } catch (error) {
      onError(error);
    }
  };
  const observed: AppControlService["control"] = Object.create(control);
  observed.createSession = async (context, input) => {
    await observer()?.admitCommand(context);
    const result = await control.createSession(context, input);
    await notify({ context, kind: "create", prompt: input.prompt, result });
    return result;
  };
  observed.forkSession = async (context, input) => {
    await observer()?.admitCommand(context);
    return control.forkSession(context, input);
  };
  observed.sendToSession = async (context, input) => {
    await observer()?.admitCommand(context, targetOf(input));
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
