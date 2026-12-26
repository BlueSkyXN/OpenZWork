import type {
  EnterpriseProvider,
  EnterpriseResourceItem,
  EnterpriseSkill,
} from "@zcode/shared/enterprise-protocol";

export interface EnterpriseBinding {
  readonly connectionId: string;
  /** 同一连接内仅连续授权的模型服务沿用该标识。旧快照按原绑定读取。 */
  readonly providerCredentialIds?: Readonly<Record<string, string>>;
  readonly id: string;
  readonly url: string;
}

export interface EnterpriseResources extends EnterpriseBinding {
  readonly name: string;
  readonly revision: string;
  readonly generation: string;
  readonly providers: EnterpriseProvider[];
  readonly skills: EnterpriseSkill[];
  readonly features: EnterpriseResourceItem<"features">[];
  readonly installedSkills: string[];
  readonly enabledAgentIds: string[];
  readonly enabledCommandIds: string[];
  readonly agents: EnterpriseResourceItem<"agents">[];
  readonly commands: EnterpriseResourceItem<"commands">[];
  readonly enabledMcpIds: string[];
  readonly mcp: EnterpriseResourceItem<"mcp">[];
}
