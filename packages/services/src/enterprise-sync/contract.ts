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
  osPlatform: string;
  osArch: string;
  appVersion: string;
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
    readonly connectionId: string;
    generation: string;
    id: string;
    name: string;
    revision: string;
    syncInterval: number;
    canReport: boolean;
    canContribute: boolean;
    installedSkills: string[];
    enabledMcpIds: string[];
    enabledAgentIds: string[];
    enabledCommandIds: string[];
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
  disconnect(expectedConnectionId: string): Promise<EnterpriseSyncState>;
  setReporting(enabled: boolean, expectedConnectionId: string): Promise<EnterpriseSyncState>;
  install(kind: "skills", id: string, expectedGeneration: string): Promise<EnterpriseSyncState>;
  setMcpEnabled(
    id: string,
    enabled: boolean,
    expected: { connectionId: string; url: string; type: "http" | "sse"; source: string },
  ): Promise<EnterpriseSyncState>;
  setTextResourceEnabled(
    kind: "agents" | "commands",
    id: string,
    enabled: boolean,
    expected: {
      connectionId: string;
      name: string;
      content: string;
      description?: string;
      source: string;
    },
  ): Promise<EnterpriseSyncState>;
  contribute(input: EnterpriseContribution, expectedGeneration: string): Promise<EnterpriseReceipt>;
}

export const IEnterpriseSyncService = createServiceDescriptor<IEnterpriseSyncService>(
  ServiceChannels.EnterpriseSync,
);
