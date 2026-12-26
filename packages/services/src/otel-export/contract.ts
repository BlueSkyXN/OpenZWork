import { ServiceChannels } from "@zcode/shared";
import type { OtelEdit, OtelResult, OtelState } from "@zcode/shared/otel-export";
import { createServiceDescriptor } from "#src/descriptors.js";

export interface IOtelExportService {
  getState(): Promise<OtelState>;
  /** 仅针对本机，基于读取到的版本原子提交；冲突需要重新读取。 */
  save(edit: OtelEdit): Promise<OtelState>;
  /** 使用草稿发送空请求，不改变已提交配置。 */
  testConnection(edit: OtelEdit): Promise<OtelResult[]>;
}

export const IOtelExportService = createServiceDescriptor<IOtelExportService>(
  ServiceChannels.OtelExport,
);
