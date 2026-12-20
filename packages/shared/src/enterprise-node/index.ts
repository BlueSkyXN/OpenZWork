import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  enterpriseResourceSchemas,
  type EnterpriseProvider,
  type EnterpriseSkill,
} from "@zcode/shared/enterprise-protocol";
import type { EnterpriseBinding, EnterpriseResources } from "./contract.js";
export type * from "./contract.js";

const currentSchema = z.object({
  connectionId: z.string().min(1),
  id: z.string().min(1),
  name: z.string().min(1),
  revision: z.string().min(1),
  generation: z.string().min(1),
  url: z.string().min(1),
  installedSkills: z.array(z.string()).default([]),
  enabledAgentIds: z.array(z.string()).default([]),
  enabledCommandIds: z.array(z.string()).default([]),
  enabledMcpIds: z.array(z.string()).default([]),
  resources: z.object({
    providers: z.object({ items: enterpriseResourceSchemas.providers.shape.items }).optional(),
    skills: z.object({ items: enterpriseResourceSchemas.skills.shape.items }).optional(),
    agents: z.object({ items: enterpriseResourceSchemas.agents.shape.items }).optional(),
    commands: z.object({ items: enterpriseResourceSchemas.commands.shape.items }).optional(),
    mcp: z.object({ items: enterpriseResourceSchemas.mcp.shape.items }).optional(),
    features: z.object({ items: enterpriseResourceSchemas.features.shape.items }).optional(),
  }),
});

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
  const scope = JSON.stringify([
    binding.connectionId,
    binding.id,
    binding.url,
    provider.id,
    provider.api.type,
    provider.api.baseUrl,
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

export function assertEnterpriseSkillDependencies(
  skills: readonly EnterpriseSkill[],
  installedSkills: readonly string[],
): void {
  const active = new Set(installedSkills);
  const catalog = new Map(
    skills
      .filter((item) => item.enabled !== false && active.has(item.id))
      .map((item) => [item.id, item]),
  );
  const checked = new Set<string>();
  const checking = new Set<string>();
  function visit(id: string) {
    if (checked.has(id)) return;
    const skill = catalog.get(id);
    if (!skill || checking.has(id)) throw new Error("企业技能依赖缺失、停用或存在循环");
    checking.add(id);
    for (const dependency of skill.dependencies ?? []) visit(dependency);
    checking.delete(id);
    checked.add(id);
  }
  for (const id of active) visit(id);
}

export async function readEnterpriseSkillRoots(
  root: string,
): Promise<{ path: string; namespace: string; id: string; version: string }[]> {
  const current = await readEnterpriseResources(root);
  if (!current?.installedSkills.length) return [];
  const installed = new Set(current.installedSkills);
  const roots: { path: string; namespace: string; id: string; version: string }[] = [];
  try {
    assertEnterpriseSkillDependencies(current.skills, current.installedSkills);
    for (const skill of current.skills) {
      if (!installed.has(skill.id)) continue;
      const path = enterpriseSkillDirectory(root, skill);
      if (!(await lstat(path)).isDirectory() || !(await lstat(join(path, "SKILL.md"))).isFile())
        return [];
      roots.push({
        path,
        namespace: "enterprise-" + skill.id,
        id: skill.id,
        version: skill.version,
      });
    }
  } catch {
    // 磁盘缺项时无法证明依赖完整，保留所有个人和项目技能。
    return [];
  }
  return roots;
}
