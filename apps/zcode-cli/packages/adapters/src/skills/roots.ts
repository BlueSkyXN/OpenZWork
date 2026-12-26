import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { SkillRoot, SkillSource } from "@zcode/contracts";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { isUserHomeDirectory } from "@zcode/shared/node";

// OpenZWork(OZ-F017): 企业安装缓存不属于个人根，只有当前快照所指的版本参与发现。
import { readEnterpriseSkillRoots, resolveEnterpriseConfigRoot } from "@zcode/shared/enterprise-node";

const GIT_MARKER = ".git";
const HOME_PREFIX = "~/";
const PRIORITY_STEP = 10;
const SKILLS_DIR = "skills";
const ZCODE_DIR = ".zcode"; // 项目级（workspace 内）目录名，与官方版共享（D-03）
const USER_DATA_DIR_NAME = OPENZWORK_DATA_DIR_NAME; // 用户级（home）数据根
const AGENTS_DIR = ".agents";

export interface SkillRootResolutionOptions {
  homeDirectory?: string;
  additionalDirectories?: readonly string[];
  extraRoots?: string[];
  extraResolvedRoots?: SkillRoot[];
  includeZcodeSkills?: boolean;
  /** OpenZWork(OZ-F017)：实时目录传入已解析的配置根，null 表示显式隔离。 */
  enterpriseConfigRoot?: string | null;
}

export async function resolveDefaultSkillRoots(
  workingDirectory: string,
  options: SkillRootResolutionOptions = {},
  // OpenZWork(OZ-F017)：计算可用依赖前按适配器原有的真实路径规则检查本机开关。
  isDisabled?: (path: string) => Promise<boolean>,
): Promise<SkillRoot[]> {
  const resolvedWorkingDirectory = resolve(workingDirectory);
  const roots: SkillRoot[] = [];
  const includeZcode = options.includeZcodeSkills ?? true;
  const home = options.homeDirectory ?? homedir();
  let priority = 0;
  const nextPriority = () => {
    priority += PRIORITY_STEP;
    return priority;
  };

  for (const extraRoot of options.extraRoots ?? []) {
    roots.push(
      root(
        resolveConfiguredRoot(extraRoot, resolvedWorkingDirectory),
        "project",
        "zcode",
        nextPriority(),
      ),
    );
  }

  if (includeZcode) {
    roots.push(...skillRootsForBase(home, "user", nextPriority));
  }

  const projectDirectories = await resolveProjectSkillDirectories(resolvedWorkingDirectory);
  for (const directory of projectDirectories) {
    // HOME 不属于项目兼容范围，否则 cwd=HOME 或 HOME worktree 会隐式读取官方用户技能。
    if (await isUserHomeDirectory(directory, home)) continue;
    if (includeZcode) {
      roots.push(...skillRootsForBase(directory, "project", nextPriority));
    }
  }

  for (const directory of new Set(
    (options.additionalDirectories ?? []).map((path) => resolve(path)),
  )) {
    if (directory === resolvedWorkingDirectory) continue;
    roots.push(
      ...skillRootsForBase(directory, "project", nextPriority).map((item) => ({
        ...item,
        namespace: basename(directory),
      })),
    );
  }

  roots.push(...(options.extraResolvedRoots ?? []));
  const enterpriseRoot = options.enterpriseConfigRoot === undefined
    ? resolveEnterpriseConfigRoot({ homeDirectory: options.homeDirectory })
    : options.enterpriseConfigRoot;
  if (includeZcode && enterpriseRoot) {
    for (const entry of await readEnterpriseSkillRoots(enterpriseRoot, { isDisabled })) {
      roots.push({ ...root(entry.path, "user", "zcode", nextPriority()), namespace: entry.namespace });
    }
  }

  return roots;
}

async function resolveProjectSkillDirectories(workingDirectory: string): Promise<string[]> {
  const worktreeRoot = await findWorktreeRoot(workingDirectory);
  if (!worktreeRoot) return [workingDirectory];

  const directories: string[] = [];
  let current = workingDirectory;
  while (true) {
    directories.push(current);
    if (current === worktreeRoot || current === dirname(current)) break;
    current = dirname(current);
  }
  return directories;
}

/** 从工作目录向上找最近的 `.git`；项目 skill 根只扫到这一层。 */
export async function findWorktreeRoot(workingDirectory: string): Promise<string | null> {
  let current = workingDirectory;
  while (true) {
    if (await pathExists(join(current, GIT_MARKER))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function skillRootsForBase(
  baseDirectory: string,
  scope: SkillRoot["scope"],
  nextPriority: () => number,
): SkillRoot[] {
  // 合并而不是 fallback：用户可能同时安装原生 `.zcode` skill 和兼容 `.agents` skill。
  // 同一级别仍保持原生目录优先（用户级为 .openzwork，项目级为 .zcode），后续同名按 root 顺序解析。
  return [
    root(join(baseDirectory, scope === "user" ? USER_DATA_DIR_NAME : ZCODE_DIR, SKILLS_DIR), scope, "zcode", nextPriority()),
    root(join(baseDirectory, AGENTS_DIR, SKILLS_DIR), scope, "agents", nextPriority()),
  ];
}

function root(
  path: string,
  scope: SkillRoot["scope"],
  source: SkillSource,
  priority: number,
): SkillRoot {
  return {
    path: resolve(path),
    scope,
    source,
    priority,
  };
}

function resolveConfiguredRoot(path: string, workingDirectory: string): string {
  const expanded = path.startsWith(HOME_PREFIX)
    ? join(homedir(), path.slice(HOME_PREFIX.length))
    : path;
  return isAbsolute(expanded) ? expanded : resolve(workingDirectory, expanded);
}
