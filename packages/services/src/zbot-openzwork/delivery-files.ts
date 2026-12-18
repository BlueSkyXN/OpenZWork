import { lstat, opendir, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, relative, sep } from "node:path";
import {
  extractConversationPreviewFileReferences,
  isRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
} from "@zcode/shared";
import { companionWorkspaceId, ensureAssistantRoot } from "./companion-workspace.js";
import type { ZbotDeliveryFile, ZbotDeliveryFiles, ZbotSessionRef } from "./contract.js";
import { OVERVIEW_SETTLED } from "./overview-probe.js";
import type { ZbotStore } from "./store.js";

// 仅工作台展开时读取。专属目录也可能放着整个仓库，不能令一次刷新遍历无界目录树。
const MAX_ENTRIES_PER_ASSISTANT = 256;
const MAX_FOLDERS_PER_ASSISTANT = 24;
const MAX_REFERENCES = 100;
const MAX_FILES = 24;
const SUPPORTED_FILE = /\.(?:docx|xlsx|pptx|pdf|md|txt|csv|png|jpe?g|webp)$/iu;
const INTERNAL_ENTRY =
  /^(?:\.|~\$)|^(?:node_modules|memory|AGENTS\.md|CLAUDE\.md|SOUL\.md|MEMORY\.md|IDENTITY\.md|profile\.md)$/iu;

type Source = Pick<ZbotDeliveryFile, "source" | "title" | "session">;

function relativeDocument(root: string, path: string) {
  if (!isAbsolute(root) || !isAbsolute(path) || !SUPPORTED_FILE.test(path)) return;
  const name = relative(root, path);
  if (!name || isAbsolute(name) || name.split(sep).some((part) => INTERNAL_ENTRY.test(part)))
    return;
  return name;
}

async function inspect(source: Source, path: string): Promise<ZbotDeliveryFile | undefined> {
  const workspace = source.session.workspacePath;
  const name = relativeDocument(workspace, path);
  if (!name) return;
  // 回复中的链接不是读取授权。核对真实目录，拒绝跳出工作区的中间链接和文件别名。
  const root = await realpath(workspace);
  const actual = await realpath(path);
  if (relative(root, actual) !== name) return;
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1) return;
  return {
    ...source,
    path,
    relativePath: name.split(sep).join("/"),
    size: stat.size,
    modifiedAt: stat.mtimeMs,
  };
}

export async function collectDeliveryFiles(
  store: Pick<ZbotStore, "listAssistants" | "recentSettled">,
  assistantRoot: string,
  host: string,
  signal: AbortSignal,
): Promise<ZbotDeliveryFiles> {
  const files = new Map<string, ZbotDeliveryFile>();
  let partial = false;
  const eligible = (target: ZbotSessionRef) =>
    target.sourceServerId === host &&
    isAbsolute(target.workspacePath) &&
    !isRemoteWorkspaceIdentity(resolveWorkspaceKey(target));
  const unavailable = (error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") partial = true;
  };
  async function add(source: Source, path: string) {
    const key = JSON.stringify([resolveWorkspaceKey(source.session), path]);
    if (files.has(key)) return;
    try {
      const file = await inspect(source, path);
      if (file) files.set(key, file);
    } catch (error) {
      unavailable(error);
    }
  }

  // 专属目录从 Host 根与受管 ID 构造。额外授权项目、旧名册残留路径都不用于目录枚举。
  for (const a of store.listAssistants()) {
    if (!a.session || !eligible(a.session) || signal.aborted) continue;
    try {
      const id = a.kind === "core" ? "core" : companionWorkspaceId(a.id);
      const root = join(assistantRoot, id);
      if (normalize(a.workspacePath) !== root || normalize(a.session.workspacePath) !== root)
        continue;
      await ensureAssistantRoot(assistantRoot, false);
      const workspace = await realpath(root);
      const source: Source = {
        source: "assistant",
        title: id === "core" ? "Zbot" : a.profile.name || a.name,
        session: a.session,
      };
      const folders = [root];
      let entries = 0;
      for (const folder of folders) {
        if (signal.aborted) break;
        if (entries >= MAX_ENTRIES_PER_ASSISTANT) {
          partial = true;
          break;
        }
        try {
          if (
            !(await lstat(folder)).isDirectory() ||
            relative(workspace, await realpath(folder)) !== relative(root, folder)
          )
            continue;
          for await (const item of await opendir(folder)) {
            if (signal.aborted) break;
            if (++entries > MAX_ENTRIES_PER_ASSISTANT) {
              partial = true;
              break;
            }
            if (INTERNAL_ENTRY.test(item.name) || item.isSymbolicLink()) continue;
            const child = join(folder, item.name);
            if (item.isDirectory()) {
              if (folders.length < MAX_FOLDERS_PER_ASSISTANT) folders.push(child);
              else partial = true;
            } else if (item.isFile() && SUPPORTED_FILE.test(item.name)) await add(source, child);
          }
        } catch (error) {
          unavailable(error);
        }
      }
    } catch (error) {
      unavailable(error);
    }
  }

  // 普通项目只复核已完成命令答复里的引用，不扫描目录，不从用户提问中提取路径。
  let references = 0;
  for (const d of store.recentSettled(OVERVIEW_SETTLED)) {
    if (signal.aborted || references > MAX_REFERENCES) break;
    if (d.status !== "completed" || !d.preview || !eligible(d.target)) continue;
    const source: Source = {
      source: "delegation",
      title: d.title || basename(d.target.workspacePath),
      session: d.target,
    };
    for (const ref of extractConversationPreviewFileReferences(d.preview, d.target.workspacePath)) {
      if (signal.aborted) break;
      if (++references > MAX_REFERENCES) {
        partial = true;
        break;
      }
      await add(source, normalize(ref.path));
    }
  }
  return {
    files: [...files.values()]
      .sort((a, b) => b.modifiedAt - a.modifiedAt || a.path.localeCompare(b.path))
      .slice(0, MAX_FILES),
    partial,
  };
}
