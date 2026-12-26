import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ZCODE_VERSION } from "@zcode/shared";
import {
  enterpriseResourceKinds,
  enterpriseResourceSchemas,
  enterpriseManifestSchema,
  type EnterpriseManifest,
  type EnterpriseResourceItem,
  type EnterpriseResourceKind,
  type EnterpriseSkill,
  type EnterpriseReport,
} from "@zcode/shared/enterprise-protocol";
import {
  assertEnterpriseSkillDependencies,
  isEnterpriseSkillInstalled,
  providerCredentialIdsSchema,
} from "@zcode/shared/enterprise-node";
import {
  address,
  EnterpriseError,
  oversizedStoredAddress,
  parse,
  safeError,
  sameOriginEndpoint,
  type Transport,
} from "./transport.js";
import type { EnterpriseSyncState } from "./contract.js";

const category = z.enum(enterpriseResourceKinds);
const stateSchema = z.strictObject({
  id: enterpriseManifestSchema.shape.id,
  name: enterpriseManifestSchema.shape.name,
  revision: enterpriseManifestSchema.shape.revision,
  url: z.string(),
  connectionId: z.uuid(),
  providerCredentialIds: providerCredentialIdsSchema,
  generation: z.uuid(),
  lastSuccessfulSync: z.uuid().optional(),
  syncInterval: z.int().min(60).max(86400),
  hasToken: z.boolean(),
  reportEnabled: z.boolean(),
  report: z.string().optional(),
  contribute: z.string().optional(),
  resources: z.partialRecord(
    category,
    z.strictObject({ url: z.string(), revision: z.string(), items: z.array(z.unknown()) }),
  ),
  installedSkills: z.array(z.string()),
  enabledMcpIds: z.array(z.string()).default([]),
  enabledAgentIds: z.array(z.string()).default([]),
  enabledCommandIds: z.array(z.string()).default([]),
  lastAttemptAt: z.iso.datetime(),
  lastSuccessAt: z.iso.datetime().optional(),
  lastError: z.string().optional(),
  reportError: z.string().optional(),
  categoryErrors: z.partialRecord(category, z.string()),
});
type Resources = {
  [K in EnterpriseResourceKind]?: {
    revision: string;
    url: string;
    items: EnterpriseResourceItem<K>[];
  };
};
export type Snapshot = Omit<z.infer<typeof stateSchema>, "resources"> & {
  resources: Resources;
  /** 仅在读旧文件时设置，禁止调度或重新发布。 */
  recoveryOnly?: true;
};
export type PrepareSkill = (input: {
  root: string;
  skill: EnterpriseSkill;
  bytes: Uint8Array;
}) => Promise<void>;

export async function readSnapshot(path: string): Promise<Snapshot | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new EnterpriseError("storage");
  }
  const data = parse(stateSchema, JSON.parse(raw));
  let recoveryOnly = oversizedStoredAddress(data.url);
  for (const kind of enterpriseResourceKinds) {
    const resource = data.resources[kind];
    if (!resource) continue;
    if (oversizedStoredAddress(resource.url, data.url)) recoveryOnly = true;
    const result = enterpriseResourceSchemas[kind].safeParse({
      schemaVersion: 1,
      items: resource.items,
    });
    if (result.success) continue;
    // 旧版只对这两个字段展开链接后再落盘。任何其他字段或校验错误都不能借此跳过。
    const field =
      kind === "updates" ? "downloadUrl" : kind === "marketplaces" ? "source" : undefined;
    if (
      !field ||
      !result.error.issues.every((issue) => {
        const [items, index, key] = issue.path;
        if (
          issue.code !== "too_big" ||
          issue.path.length !== 3 ||
          items !== "items" ||
          typeof index !== "number" ||
          key !== field
        )
          return false;
        const item = resource.items[index] as Record<string, unknown>;
        const link = item[field];
        return typeof link === "string" && oversizedStoredAddress(link, resource.url);
      })
    )
      throw new EnterpriseError("storage");
    delete data.resources[kind];
    data.categoryErrors[kind] = "enterprise.url";
    data.lastError = "enterprise.partial";
  }
  if (recoveryOnly) {
    // 保留退出清理所需的 Provider 身份，不暴露可操作的资源和端点。
    return {
      ...(data as Snapshot),
      recoveryOnly: true,
      reportEnabled: false,
      report: undefined,
      contribute: undefined,
      lastError: "enterprise.url",
    };
  }
  return data as Snapshot;
}

export function publicState(snapshot?: Snapshot): EnterpriseSyncState {
  const runtime = { osPlatform: process.platform, osArch: process.arch, appVersion: ZCODE_VERSION };
  if (!snapshot)
    return {
      ...runtime,
      enabled: false,
      hasToken: false,
      reportEnabled: false,
      categoryErrors: {},
    };
  const {
    url,
    hasToken,
    reportEnabled,
    lastAttemptAt,
    lastSuccessAt,
    lastError,
    reportError,
    categoryErrors,
    id,
    name,
    revision,
    syncInterval,
    installedSkills,
  } = snapshot;
  const resources = Object.fromEntries(
    Object.entries(snapshot.recoveryOnly ? {} : snapshot.resources).map(
      ([key, { items, revision }]) => [key, { items, revision }],
    ),
  );
  return {
    ...runtime,
    enabled: true,
    url,
    hasToken,
    reportEnabled,
    lastAttemptAt,
    lastSuccessAt,
    lastError,
    reportError,
    categoryErrors,
    current: {
      connectionId: snapshot.connectionId,
      generation: snapshot.generation,
      id,
      name,
      revision,
      syncInterval,
      installedSkills,
      enabledMcpIds: snapshot.enabledMcpIds,
      enabledAgentIds: snapshot.enabledAgentIds,
      enabledCommandIds: snapshot.enabledCommandIds,
      resources,
      canReport: !!snapshot.report,
      canContribute: !!snapshot.contribute,
    },
  };
}

export async function prepareSkills(
  root: string,
  transport: Transport,
  prepare: PrepareSkill,
  catalog: NonNullable<Resources["skills"]>,
  active: string[],
  prior?: Snapshot,
) {
  try {
    assertEnterpriseSkillDependencies(catalog.items, active);
  } catch {
    throw new EnterpriseError("dependency");
  }
  for (const skill of catalog.items) {
    if (!active.includes(skill.id)) continue;
    if (
      prior?.installedSkills.includes(skill.id) &&
      prior.resources.skills?.items.some(
        (old) =>
          old.id === skill.id && old.sha256 === skill.sha256 && old.version === skill.version,
      ) &&
      (await isEnterpriseSkillInstalled(root, skill))
    )
      continue;
    const bytes = await transport.download(address(skill.downloadUrl, catalog.url));
    try {
      await prepare({ root, skill, bytes });
    } catch {
      throw new EnterpriseError("skill");
    }
  }
}

export function sameText(
  item: EnterpriseResourceItem<"commands">,
  expected: Pick<EnterpriseResourceItem<"commands">, "name" | "description" | "content">,
) {
  return (
    item.name === expected.name &&
    item.description === expected.description &&
    item.content === expected.content
  );
}

// 一次连接会声明多类目录。一次性并发请求会让小型静态服务器重置连接，
// 因此三条下载链共享同一迭代器，某一类下载较慢时其他链仍可继续。
async function loadCategories(load: (kind: EnterpriseResourceKind) => Promise<void>) {
  const pending = enterpriseResourceKinds.values();
  async function worker() {
    for (const kind of pending) await load(kind);
  }
  await Promise.all([worker(), worker(), worker()]);
}

// 删除旧凭据可能在发布后失败。只继承上一次仍然有效的绑定，撤下再恢复必须使用新身份。
function providerCredentialIds(resources: Resources, previous?: Snapshot) {
  const prior = new Map(previous?.resources.providers?.items.map((item) => [item.id, item]));
  const ids: [string, string][] = [];
  for (const item of resources.providers?.items ?? []) {
    if (item.enabled === false || item.credentialMode === "none") continue;
    const old = prior.get(item.id);
    if (
      old &&
      old.enabled !== false &&
      old.credentialMode !== "none" &&
      old.api.type === item.api.type &&
      old.api.baseUrl === item.api.baseUrl
    ) {
      const id = previous?.providerCredentialIds?.[item.id];
      if (typeof id === "string") ids.push([item.id, id]);
    } else {
      ids.push([item.id, randomUUID()]);
    }
  }
  return Object.fromEntries(ids);
}

export async function loadSnapshot(input: {
  root: string;
  url: string;
  connectionId: string;
  transport: Transport;
  hasToken: boolean;
  reportEnabled: boolean;
  prepare: PrepareSkill;
  previous?: Snapshot;
}) {
  const { root, url, connectionId, transport, hasToken, reportEnabled, previous } = input;
  const manifest: EnterpriseManifest = parse(enterpriseManifestSchema, await transport.json(url));
  if (previous && previous.id !== manifest.id) throw new EnterpriseError("source-changed");
  const categoryErrors: Snapshot["categoryErrors"] = {};
  const resources: Resources = {};
  let installedSkills: string[] = [];
  await loadCategories(async (kind) => {
    const ref = manifest.resources[kind];
    if (!ref) return;
    const old = previous?.resources[kind];
    try {
      const documentUrl = address(ref.url, url);
      if (old && old.revision === ref.revision && old.url === documentUrl) {
        Object.assign(resources, { [kind]: old });
        if (kind === "skills" && previous?.resources.skills) {
          // 版本标识只描述目录，已激活的本地缓存可能在两次同步之间被移除。
          installedSkills = previous.installedSkills;
          await prepareSkills(
            root,
            transport,
            input.prepare,
            previous.resources.skills,
            installedSkills,
            previous,
          );
        }
        return;
      }
      const document = enterpriseResourceSchemas[kind].safeParse(await transport.json(documentUrl));
      if (!document.success) throw new EnterpriseError("invalid");
      const items = document.data.items;
      const entry = { url: documentUrl, revision: ref.revision, items };
      if (kind === "skills") {
        const catalog = entry as NonNullable<Resources["skills"]>;
        const next = catalog.items
          .filter(
            (item) =>
              item.enabled !== false &&
              (item.installMode === "auto" || previous?.installedSkills.includes(item.id)),
          )
          .map((item) => item.id);
        await prepareSkills(root, transport, input.prepare, catalog, next, previous);
        installedSkills = next;
      }
      if (kind === "updates" || kind === "marketplaces") {
        for (const item of items) {
          if ("downloadUrl" in item) item.downloadUrl = address(item.downloadUrl, documentUrl);
          if ("source" in item) item.source = address(item.source, documentUrl);
        }
      }
      Object.assign(resources, { [kind]: entry });
    } catch (error) {
      categoryErrors[kind] = safeError(error).message;
      if (old) Object.assign(resources, { [kind]: old });
      if (kind === "skills") installedSkills = previous?.installedSkills ?? [];
    }
  });
  const now = new Date().toISOString();
  const partial = Object.keys(categoryErrors).length > 0;
  const enabledMcpIds = (resources.mcp?.items ?? [])
    .filter(
      (item) =>
        item.type !== "stdio" &&
        item.enabled !== false &&
        previous?.enabledMcpIds.includes(item.id) &&
        previous.resources.mcp?.items.some(
          (old) =>
            old.type !== "stdio" &&
            old.type === item.type &&
            old.id === item.id &&
            old.url === item.url,
        ),
    )
    .map((item) => item.id);
  function retainedText(kind: "agents" | "commands", active: string[] = []) {
    const updated = new Map(resources[kind]?.items.map((item) => [item.id, item]));
    return active.filter((id) => {
      const item = updated.get(id);
      const old = previous?.resources[kind]?.items.find((entry) => entry.id === id);
      return item && old && sameText(item, old);
    });
  }
  const generation = randomUUID();
  const snapshot: Snapshot = {
    providerCredentialIds: providerCredentialIds(resources, previous),
    enabledAgentIds: retainedText("agents", previous?.enabledAgentIds),
    enabledCommandIds: retainedText("commands", previous?.enabledCommandIds),
    enabledMcpIds,
    id: manifest.id,
    name: manifest.name,
    revision: manifest.revision,
    url,
    connectionId,
    generation,
    lastSuccessfulSync: partial ? previous?.lastSuccessfulSync : generation,
    syncInterval: Math.min(86400, Math.max(60, manifest.syncInterval ?? 3600)),
    hasToken,
    reportEnabled,
    report: sameOriginEndpoint(manifest.endpoints?.report, url),
    contribute: sameOriginEndpoint(manifest.endpoints?.contribute, url),
    resources,
    installedSkills,
    lastAttemptAt: now,
    lastSuccessAt: partial ? previous?.lastSuccessAt : now,
    lastError: partial ? "enterprise.partial" : undefined,
    categoryErrors,
  };
  return snapshot;
}

export function reportResults(snapshot: Snapshot, previous?: Snapshot) {
  const results: EnterpriseReport["results"] = [];
  for (const category of enterpriseResourceKinds) {
    const failure = snapshot.categoryErrors[category];
    if (failure) {
      results.push({ category, id: category, status: "failed", reason: failure });
      continue;
    }
    const present = new Set<string>();
    for (const item of snapshot.resources[category]?.items ?? []) {
      present.add(item.id);
      const status =
        category !== "features" && "enabled" in item && item.enabled === false
          ? "removed"
          : category === "skills"
            ? snapshot.installedSkills.includes(item.id)
              ? "applied"
              : "pending"
            : (category === "mcp" && snapshot.enabledMcpIds.includes(item.id)) ||
                (category === "agents" && snapshot.enabledAgentIds.includes(item.id)) ||
                (category === "commands" && snapshot.enabledCommandIds.includes(item.id))
              ? "applied"
              : "available";
      results.push({
        category,
        id: item.id,
        status,
        version: "version" in item ? item.version : undefined,
      });
    }
    for (const old of previous?.resources[category]?.items ?? []) {
      if (!present.has(old.id)) results.push({ category, id: old.id, status: "removed" });
    }
  }
  return results;
}
