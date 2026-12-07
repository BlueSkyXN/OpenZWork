import { createServiceDescriptor } from "#src/descriptors.js";
import type { ZbotChatModelSetting, ZbotSessionRef } from "#src/zbot-openzwork/contract.js";

export interface ZbotCompanion {
  id: string;
  name: string;
  role: string;
  status: "creating" | "ready" | "removing";
  directories: string[];
  session?: ZbotSessionRef;
}
export interface ZbotCompanionCreate {
  requestId: string;
  name: string;
  role: string;
  directories: string[];
  chat: ZbotChatModelSetting;
}
export interface IZbotCompanionService {
  list(): Promise<{ companions: ZbotCompanion[]; directories: string[] }>;
  create(input: ZbotCompanionCreate): Promise<ZbotCompanion>;
  resume(id: string): Promise<ZbotCompanion | undefined>;
  remove(input: { id: string; deleteWorkspace: boolean }): Promise<void>;
}
export const IZbotCompanionService =
  createServiceDescriptor<IZbotCompanionService>("zbotCompanions");
