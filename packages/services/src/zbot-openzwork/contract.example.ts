import type { IZbotService } from "./contract.js";

/** 界面打开 Zbot：有核心会话时打开它，否则在专属项目中新建对话。 */
export async function openZbot(service: IZbotService): Promise<string> {
  const core = await service.openCore();
  return core.session?.sessionId ?? `draft:${core.projectId}`;
}
