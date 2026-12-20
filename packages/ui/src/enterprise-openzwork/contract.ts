import type { EnterpriseSyncState, IEnterpriseSyncService } from "@zcode/services";

export type EnterpriseSettingsProps = { service: IEnterpriseSyncService };
export type Directory = NonNullable<EnterpriseSyncState["current"]>["resources"];
export type Message = (id: string, values?: Record<string, string | number>) => string;

export type { EnterpriseSyncState, IEnterpriseSyncService };
export type Current = NonNullable<EnterpriseSyncState["current"]>;
export type Operation = (
  task: () => Promise<EnterpriseSyncState | void>,
  success?: string,
) => Promise<boolean>;
export interface ActionProps extends EnterpriseSettingsProps {
  run: Operation;
  busy: boolean;
}
