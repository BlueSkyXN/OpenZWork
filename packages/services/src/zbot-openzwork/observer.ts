import type { AppTrustedContext } from "@zcode/session-control/contracts";
import type { AppControlService } from "#src/app-control/contract.js";
import type { ZbotCommandEvent } from "#src/zbot-openzwork/service.js";

export interface ZbotCommandObserver {
  /** 提交前把关；拒绝时抛出，命令不执行。 */
  admitCommand(context: AppTrustedContext): Promise<void>;
  recordCommand(event: ZbotCommandEvent): Promise<void>;
}

/**
 * 在 AppControl 用例层为新建和续办把关，并观察回执交给 Zbot 服务记录委托。
 * 把关拒绝原样抛给调用方；记录失败只记日志，不改变调用方拿到的结果。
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
  observed.sendToSession = async (context, input) => {
    await observer()?.admitCommand(context);
    const result = await control.sendToSession(context, input);
    await notify({ context, kind: "send", prompt: input.prompt, result });
    return result;
  };
  return {
    control: observed,
    nativeDispatchPermit: service.nativeDispatchPermit,
    bind: (binding) => service.bind(binding),
    bindClient: (binding) => service.bindClient(binding),
  };
}
