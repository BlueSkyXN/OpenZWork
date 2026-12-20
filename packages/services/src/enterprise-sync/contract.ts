import { ServiceChannels } from "@zcode/shared";
import type {
  EnterpriseContribution,
  EnterpriseReceipt,
  EnterpriseResourceItem,
  EnterpriseResourceKind,
} from "@zcode/shared/enterprise-protocol";
import { createServiceDescriptor } from "#src/descriptors.js";

export interface EnterpriseConnectionInput {
  url: string;
  /** 只在建立连接时写入。重新连接时省略表示使用匿名访问。 */
  token?: string;
  reportEnabled?: boolean;
}

export interface EnterpriseSyncState {
  enabled: boolean;
  url?: string;
  hasToken: boolean;
  reportEnabled: boolean;
  lastAttemptAt?: string;
  lastSuccessAt?: string;
  lastError?: string;
  reportError?: string;
  categoryErrors: Partial<Record<EnterpriseResourceKind, string>>;
  current?: {
    id: string;
    name: string;
    revision: string;
    syncInterval: number;
    canReport: boolean;
    canContribute: boolean;
    installedSkills: string[];
    resources: {
      [K in EnterpriseResourceKind]?: { revision: string; items: EnterpriseResourceItem<K>[] };
    };
  };
}

/** 每次命令返回持久化后的状态。令牌与凭据键只留在 Host。 */
export interface IEnterpriseSyncService {
  getState(): Promise<EnterpriseSyncState>;
  connect(input: EnterpriseConnectionInput): Promise<EnterpriseSyncState>;
  sync(): Promise<EnterpriseSyncState>;
  disconnect(): Promise<EnterpriseSyncState>;
  setReporting(enabled: boolean): Promise<EnterpriseSyncState>;
  install(kind: "skills", id: string): Promise<EnterpriseSyncState>;
  contribute(input: EnterpriseContribution): Promise<EnterpriseReceipt>;
}

export const IEnterpriseSyncService = createServiceDescriptor<IEnterpriseSyncService>(
  ServiceChannels.EnterpriseSync,
);
