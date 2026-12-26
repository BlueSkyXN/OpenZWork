import type { IOtelExportService } from "./contract.js";

export async function stopExport(service: IOtelExportService) {
  const { revision, config } = await service.getState();
  return service.save({ revision, config: { ...config, enabled: false } });
}
