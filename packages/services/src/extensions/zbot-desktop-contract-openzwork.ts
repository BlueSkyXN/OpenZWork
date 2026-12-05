import { createServiceDescriptor } from "#src/descriptors.js";
import type { ZbotDispatchChange, ZbotDispatchSettings } from "@zcode/shared/extension-host";

/** 仅在桌面本机 base attachment 注册，扩展视图与远控端没有此频道。 */
export interface IZbotDesktopService {
  companions(
    command?: import("@zcode/shared/extension-host").ZbotCompanionCommand,
  ): Promise<import("@zcode/shared/extension-host").ZbotCompanions>;
  dispatchSettings(change?: ZbotDispatchChange): Promise<ZbotDispatchSettings>;
}
export const IZbotDesktopService = createServiceDescriptor<IZbotDesktopService>("zbot-desktop");
