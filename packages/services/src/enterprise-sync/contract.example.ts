import type { IEnterpriseSyncService } from "./contract.js";

export async function listEnterpriseSkills(service: IEnterpriseSyncService) {
  return (await service.getState()).current?.resources.skills?.items ?? [];
}
