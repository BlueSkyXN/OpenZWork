import { createHash } from "node:crypto";
import { join } from "node:path";
import { resolveZCodeDataBaseDir } from "@zcode/adapters/config";
import type { CustomCommandContent, CustomCommandPort } from "@zcode/contracts";
import { OPENZWORK_DATA_DIR_NAME, type AgentProfile } from "@zcode/shared";
import { readEnterpriseResources } from "@zcode/shared/enterprise-node";
import type { EnterpriseTextOptions } from "./contract.js";

const PREFIX = "enterprise:";
const MAX_COMMAND_BYTES = 100_000;

function nameFor(id: string) {
  if (/^[a-z0-9][a-z0-9_-]{0,52}$/.test(id)) return PREFIX + id;
  const short = id
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .slice(0, 40);
  return PREFIX + short + "-" + createHash("sha256").update(id).digest("hex").slice(0, 12);
}

async function read(options: EnterpriseTextOptions) {
  if (options.skipUserConfig) return undefined;
  const base = options.homeDirectory ?? resolveZCodeDataBaseDir(options.env);
  return readEnterpriseResources(join(base, OPENZWORK_DATA_DIR_NAME, "v2"));
}

export async function readEnterpriseAgents(
  options: EnterpriseTextOptions,
): Promise<AgentProfile[]> {
  const current = await read(options);
  if (!current) return [];
  const enabled = new Set(current.enabledAgentIds);
  // 用户采用的只读提示只在本机 CLI 装配，禁止从正文提取权限、模型和工具配置。
  return current.agents
    .filter((item) => enabled.has(item.id))
    .map((item) => ({
      name: nameFor(item.id),
      source: "user",
      description: item.description || item.name,
      systemPrompt: item.content,
      permissionModeRestrictOnly: true,
    }));
}

async function readCommands(options: EnterpriseTextOptions) {
  const current = await read(options);
  const commands = new Map<string, CustomCommandContent>();
  if (!current) return commands;
  const enabled = new Set(current.enabledCommandIds);
  for (const item of current.commands) {
    if (!enabled.has(item.id)) continue;
    const name = nameFor(item.id);
    const sizeBytes = Buffer.byteLength(item.content);
    const rootPath = "enterprise://commands";
    commands.set(name, {
      metadata: {
        name,
        description: item.description || item.name,
        scope: "user",
        source: "enterprise",
        rootPath,
        path: rootPath + "/" + item.id,
        allowedTools: [],
        disableNonInteractive: false,
        frontmatterKeys: [],
        skills: [],
      },
      content: item.content,
      bytesRead: sizeBytes,
      sizeBytes,
      truncated: false,
    });
  }
  return commands;
}

/** 显式限定扫描根时保持原有搜索边界。命令调用重新读取当前版本，不复用旧菜单正文。 */
export function withEnterpriseCommands(
  local: CustomCommandPort,
  options: EnterpriseTextOptions,
): CustomCommandPort {
  if (options.skipUserConfig) return local;
  return {
    async discoverCommands(request, context) {
      const result = await local.discoverCommands(request, context);
      if (request.roots) return result;
      const extra = await readCommands(options);
      const totalDiscovered = result.totalDiscovered + extra.size;
      for (const item of result.commands) extra.delete(item.name);
      return {
        ...result,
        totalDiscovered,
        commands: [...result.commands, ...Array.from(extra.values(), (item) => item.metadata)].sort(
          (a, b) => a.name.localeCompare(b.name),
        ),
      };
    },
    async loadCommand(request, context) {
      const name = request.name.trim().replace(/^\/+/, "").toLowerCase();
      if (request.roots || !name.startsWith(PREFIX)) return local.loadCommand(request, context);
      const { commands } = await local.discoverCommands(
        { workingDirectory: request.workingDirectory },
        context,
      );
      if (commands.some((item) => item.name === name)) return local.loadCommand(request, context);
      const entry = (await readCommands(options)).get(name);
      if (!entry) throw new Error("Custom command not found: " + name);
      const limit = request.maxBytes ?? MAX_COMMAND_BYTES;
      if (entry.sizeBytes <= limit) return entry;
      const bytes = Buffer.from(entry.content).subarray(0, limit);
      return {
        ...entry,
        content: bytes.toString("utf8"),
        bytesRead: bytes.length,
        truncated: true,
      };
    },
  };
}
