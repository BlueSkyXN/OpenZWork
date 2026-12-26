import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { OPENZWORK_DATA_DIR_NAME } from "../productIdentity.js";
import { z } from "zod";
import {
  ENTERPRISE_URL_MAX_LENGTH,
  enterpriseProviderSchema,
  enterpriseResourceSchemas,
  type EnterpriseProvider,
  type EnterpriseSkill,
} from "@zcode/shared/enterprise-protocol";
import type { EnterpriseBinding, EnterpriseResources } from "./contract.js";
export type * from "./contract.js";
export { watchSnapshot } from "./watch.js";

export const providerCredentialIdsSchema = z
  .record(enterpriseProviderSchema.shape.id, z.uuid())
  .optional();

// 入口或分类地址超限的历史快照只供同步服务退出或换源。旧的精简快照可省略分类地址。
const publishedAddress = z.string().min(1).max(ENTERPRISE_URL_MAX_LENGTH);
const catalog = z.object({ url: publishedAddress.optional() });
const currentSchema = z.object({
  providerCredentialIds: providerCredentialIdsSchema,
  connectionId: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1),
  revision: z.string().min(1),
  generation: z.string().min(1),
  url: publishedAddress,
  installedSkills: z.array(z.string()).default([]),
  enabledAgentIds: z.array(z.string()).default([]),
  enabledCommandIds: z.array(z.string()).default([]),
  enabledMcpIds: z.array(z.string()).default([]),
  resources: z
    .object({
      providers: catalog
        .extend({ items: enterpriseResourceSchemas.providers.shape.items })
        .optional(),
      skills: catalog.extend({ items: enterpriseResourceSchemas.skills.shape.items }).optional(),
      agents: catalog.extend({ items: enterpriseResourceSchemas.agents.shape.items }).optional(),
      commands: catalog
        .extend({ items: enterpriseResourceSchemas.commands.shape.items })
        .optional(),
      mcp: catalog.extend({ items: enterpriseResourceSchemas.mcp.shape.items }).optional(),
      features: catalog
        .extend({ items: enterpriseResourceSchemas.features.shape.items })
        .optional(),
    })
    .catchall(catalog),
});

/** 只从同一用户配置根发现企业快照。自定义配置不可隐式读回进程用户的目录。 */
export function resolveEnterpriseConfigRoot(input: {
  userConfigPath?: string;
  homeDirectory?: string;
  env?: Record<string, string | undefined>;
}): string | undefined {
  const systemHome = homedir();
  const home = resolve(input.homeDirectory || systemHome);
  if (input.userConfigPath !== undefined) {
    const file = input.userConfigPath.startsWith("~/")
      ? resolve(home, input.userConfigPath.slice(2))
      : resolve(input.userConfigPath);
    const root = dirname(dirname(file));
    if (basename(root) !== OPENZWORK_DATA_DIR_NAME || file !== join(root, "cli", "config.json"))
      return undefined;
    // 明确指向另一个 home 的配置始终与该 home 配对，不能继承当前桌面进程的环境覆盖。
    if (root !== join(systemHome, OPENZWORK_DATA_DIR_NAME)) return join(root, "v2");
  }
  const override = (input.env ?? process.env).ZCODE_DATA_BASE_DIR?.trim();
  const base = home !== systemHome ? home : override || home;
  return resolve(base, OPENZWORK_DATA_DIR_NAME, "v2");
}

export function enterpriseCurrentPath(root: string): string {
  return join(root, "enterprise", "current.json");
}

export async function readEnterpriseResources(
  root: string,
): Promise<EnterpriseResources | undefined> {
  try {
    const { resources, ...identity } = currentSchema.parse(
      JSON.parse(await readFile(enterpriseCurrentPath(root), "utf8")),
    );
    return {
      ...identity,
      providers: resources.providers?.items ?? [],
      skills: resources.skills?.items ?? [],
      features: resources.features?.items ?? [],
      mcp: resources.mcp?.items ?? [],
      agents: resources.agents?.items ?? [],
      commands: resources.commands?.items ?? [],
    };
  } catch {
    // 没有已提交的有效快照时，不允许目录残留或旧连接继续生效。
    return undefined;
  }
}

export function enterpriseProviderCredentialKey(
  binding: EnterpriseBinding,
  provider: EnterpriseProvider,
): string {
  const credentialId = binding.providerCredentialIds?.[provider.id];
  const scope = JSON.stringify([
    binding.connectionId,
    binding.id,
    binding.url,
    provider.id,
    provider.api.type,
    provider.api.baseUrl,
    // 旧快照按原数组计算。合法 ID 也可能是 constructor 等原型属性。
    ...(typeof credentialId === "string" ? [credentialId] : []),
  ]);
  return (
    "openzwork:host-private:enterprise:provider:" + createHash("sha256").update(scope).digest("hex")
  );
}

export function enterpriseSkillDirectory(root: string, skill: EnterpriseSkill): string {
  // ID 包含大小写和 Windows 设备名的可能性，路径组件只使用固定长度的十六进制摘要。
  const key = createHash("sha256").update(skill.id).digest("hex").slice(0, 24);
  return join(root, "enterprise", "skills", key, skill.sha256.toLowerCase());
}

// 目录损坏只阻断自身与依赖链。按依赖拓扑加入可用集合，缺失和环都不会被误判为可用。
function resolvableSkillIds(
  skills: readonly EnterpriseSkill[],
  installed: ReadonlySet<string>,
): Set<string> {
  const waiting = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const ready: string[] = [];
  for (const skill of skills) {
    if (skill.enabled === false || !installed.has(skill.id)) continue;
    const dependencies = skill.dependencies ?? [];
    waiting.set(skill.id, dependencies.length);
    if (!dependencies.length) ready.push(skill.id);
    for (const id of dependencies) {
      const list = dependents.get(id) ?? [];
      list.push(skill.id);
      dependents.set(id, list);
    }
  }
  for (const id of ready) {
    for (const child of dependents.get(id) ?? []) {
      const pending = waiting.get(child)! - 1;
      waiting.set(child, pending);
      if (!pending) ready.push(child);
    }
  }
  return new Set(ready);
}

export function assertEnterpriseSkillDependencies(
  skills: readonly EnterpriseSkill[],
  installedSkills: readonly string[],
): void {
  const active = new Set(installedSkills);
  if (resolvableSkillIds(skills, active).size !== active.size)
    throw new Error("企业技能依赖缺失、停用或存在循环");
}

export async function isEnterpriseSkillInstalled(
  root: string,
  skill: EnterpriseSkill,
): Promise<boolean> {
  const path = enterpriseSkillDirectory(root, skill);
  try {
    return (await lstat(path)).isDirectory() && (await lstat(join(path, "SKILL.md"))).isFile();
  } catch {
    return false;
  }
}

export async function readEnterpriseSkillRoots(
  root: string,
  options: {
    isDisabled?: (path: string) => Promise<boolean>;
    includeDisabled?: boolean;
  } = {},
): Promise<
  { path: string; namespace: string; id: string; version: string; dependencyBlocked?: true }[]
> {
  const current = await readEnterpriseResources(root);
  if (!current?.installedSkills.length) return [];
  const installed = new Set(current.installedSkills);
  for (const item of current.skills) {
    if (installed.has(item.id) && !(await isEnterpriseSkillInstalled(root, item)))
      installed.delete(item.id);
  }
  // 本机开关属于当前安装路径。以前在依赖解析之后才剔除关闭项，直接和间接依赖仍能加载。
  const disabled = new Set<string>();
  if (options.isDisabled) {
    for (const item of current.skills) {
      if (
        installed.has(item.id) &&
        (await options.isDisabled(join(enterpriseSkillDirectory(root, item), "SKILL.md")))
      )
        disabled.add(item.id);
    }
  }
  const enabled = new Set(installed);
  for (const id of disabled) enabled.delete(id);
  const active = resolvableSkillIds(current.skills, enabled);
  // 设置保留可管理项及原开关。管理员停用、缺失目录及其依赖沿用原有可见范围。
  const visible =
    options.includeDisabled && disabled.size
      ? resolvableSkillIds(current.skills, installed)
      : active;
  return current.skills
    .filter((item) => visible.has(item.id))
    .map((skill) => ({
      path: enterpriseSkillDirectory(root, skill),
      namespace: "enterprise-" + skill.id,
      ...(!active.has(skill.id) && !disabled.has(skill.id)
        ? { dependencyBlocked: true as const }
        : {}),
      id: skill.id,
      version: skill.version,
    }));
}
