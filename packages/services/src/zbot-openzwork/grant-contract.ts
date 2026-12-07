import { createServiceDescriptor } from "#src/descriptors.js";

export type ZbotGrantKind = "project" | "assistant";
export interface ZbotGrantTarget {
  kind: ZbotGrantKind;
  id: string;
  name: string;
}
export interface ZbotGrantOverview {
  sourceSessionId: string | null;
  targets: ZbotGrantTarget[];
  grants: Array<{ id: string; target: ZbotGrantTarget; expiresAt: number | null }>;
}
/** 授权改动只在本机桌面 MessagePort 上提供。 */
export interface IZbotGrantService {
  list(): Promise<ZbotGrantOverview>;
  allow(input: {
    sourceSessionId: string;
    kind: ZbotGrantKind;
    targetId: string;
    expiresAt: number | null;
  }): Promise<ZbotGrantOverview>;
  revoke(input: { sourceSessionId: string; id: string }): Promise<ZbotGrantOverview>;
}
export const IZbotGrantService = createServiceDescriptor<IZbotGrantService>("zbotDispatchSettings");
