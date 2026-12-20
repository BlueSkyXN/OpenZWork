import type { EnterpriseSyncState, IEnterpriseSyncService } from "@zcode/services";

export type EnterpriseSettingsProps = { service: IEnterpriseSyncService };
export type Directory = NonNullable<EnterpriseSyncState["current"]>["resources"];
export type Message = (id: string, values?: Record<string, string | number>) => string;
