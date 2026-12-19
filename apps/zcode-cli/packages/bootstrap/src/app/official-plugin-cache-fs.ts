import { access, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, sep } from "node:path";

const DEFAULT_RETRY_DURATION_MS = 1_500;
const RETRY_DELAYS_MS = [25, 50, 100] as const;
const RETRY_ATTEMPTS_FIELD = "zcodeOfficialPluginCacheAttempts";
const TRANSIENT_ERROR_CODES = new Set(["EACCES", "EBUSY", "EEXIST", "ENOTEMPTY", "EPERM"]);

export interface OfficialPluginCacheRetryBudget {
  signal?: AbortSignal;
  deadlineAt: number;
  now: () => number;
  sleep: (delayMs: number) => void | Promise<void>;
}

export function createOfficialPluginCacheRetryBudget(input?: {
  signal?: AbortSignal;
  durationMs?: number;
  now?: () => number;
  sleep?: (delayMs: number) => void | Promise<void>;
}): OfficialPluginCacheRetryBudget {
  const now = input?.now ?? Date.now;
  return {
    signal: input?.signal,
    deadlineAt: now() + (input?.durationMs ?? DEFAULT_RETRY_DURATION_MS),
    now,
    sleep: input?.sleep ?? ((ms) => delay(ms, undefined, { signal: input?.signal })),
  };
}

export function isTransientOfficialPluginCacheFsError(
  error: unknown,
): error is NodeJS.ErrnoException {
  return (
    typeof error === "object" &&
    error !== null &&
    TRANSIENT_ERROR_CODES.has(String((error as NodeJS.ErrnoException).code))
  );
}

export function getOfficialPluginCacheRetryAttempts(error: unknown): number {
  if (typeof error !== "object" || error === null) return 1;
  const attempts = (error as Record<string, unknown>)[RETRY_ATTEMPTS_FIELD];
  return typeof attempts === "number" && Number.isFinite(attempts) ? attempts : 1;
}

export async function retryOfficialPluginCacheFs<T>(
  operation: () => T | Promise<T>,
  options?: {
    budget?: OfficialPluginCacheRetryBudget;
  },
): Promise<T> {
  const budget = options?.budget ?? createOfficialPluginCacheRetryBudget();
  let attempts = 0;
  while (true) {
    budget.signal?.throwIfAborted();
    attempts += 1;
    try {
      return await operation();
    } catch (error) {
      setRetryAttempts(error, attempts);
      const delayMs = RETRY_DELAYS_MS[attempts - 1];
      if (
        !isTransientOfficialPluginCacheFsError(error) ||
        delayMs === undefined ||
        budget.now() + delayMs > budget.deadlineAt
      ) {
        throw error;
      }
      await budget.sleep(delayMs);
    }
  }
}

export async function removeOfficialPluginCacheDirectory(
  path: string,
  budget = createOfficialPluginCacheRetryBudget(),
): Promise<void> {
  await retryOfficialPluginCacheFs(
    async () => {
      await rm(path, {
        force: true,
        maxRetries: 3,
        recursive: true,
        retryDelay: 25,
      });
    },
    { budget },
  );
}

export async function renameOfficialPluginCachePath(
  fromPath: string,
  toPath: string,
  budget: OfficialPluginCacheRetryBudget,
): Promise<void> {
  await retryOfficialPluginCacheFs(async () => await rename(fromPath, toPath), { budget });
}

export async function writeTextFileAtomicallyWithRetry(
  filePath: string,
  contents: string,
  budget: OfficialPluginCacheRetryBudget,
): Promise<void> {
  const temporaryPath = join(
    dirname(filePath),
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    await retryOfficialPluginCacheFs(async () => await writeFile(temporaryPath, contents), {
      budget,
    });
    await renameOfficialPluginCachePath(temporaryPath, filePath, budget);
  } catch (error) {
    try {
      await rm(temporaryPath, { force: true });
    } catch {
      // 清理临时文件失败不能覆盖真正的写入错误；下次启动会使用新的唯一临时文件。
    }
    throw error;
  }
}

function setRetryAttempts(error: unknown, attempts: number): void {
  if (typeof error !== "object" || error === null) return;
  try {
    Object.defineProperty(error, RETRY_ATTEMPTS_FIELD, {
      configurable: true,
      value: attempts,
      writable: true,
    });
  } catch {
    // 某些第三方错误对象可能被冻结；此时日志退回 attempts=1，不改变原始异常。
  }
}

/** 元数据用于成功准备的再验证；缺失或不可读时必须重新准备，不能复用历史成功。 */
export async function readOfficialPluginFileFacts(
  paths: readonly string[],
): Promise<string | undefined> {
  try {
    const facts = [];
    for (const path of paths) {
      const info = await stat(path, { bigint: true });
      facts.push([
        path,
        String(info.dev),
        String(info.ino),
        String(info.size),
        String(info.mtimeNs),
        String(info.ctimeNs),
        String(info.mode),
      ]);
    }
    return JSON.stringify(facts);
  } catch {
    return undefined;
  }
}

export async function collectOfficialPluginSourceFiles(
  rootPath: string,
  allowedTopLevelPaths: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Array<{ mode: number; path: string; sourcePath: string }>> {
  const files = [];
  for await (const sourcePath of walkFiles(rootPath, allowedTopLevelPaths, 0, signal)) {
    const relativePath = sourcePath
      .slice(rootPath.length + 1)
      .split(sep)
      .join("/");
    if (!shouldIncludePluginFile(relativePath, allowedTopLevelPaths)) continue;
    signal?.throwIfAborted();
    const { mode } = await stat(sourcePath);
    signal?.throwIfAborted();
    files.push({ mode, path: relativePath, sourcePath });
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

async function* walkFiles(
  directory: string,
  allowedTopLevelPaths: ReadonlySet<string>,
  depth = 0,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  signal?.throwIfAborted();
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (shouldSkipDirectory(entry.name, depth, allowedTopLevelPaths)) continue;
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath, allowedTopLevelPaths, depth + 1, signal);
      continue;
    }
    if (entry.isFile()) yield fullPath;
  }
}

function shouldSkipDirectory(
  name: string,
  depth: number,
  allowedTopLevelPaths: ReadonlySet<string>,
): boolean {
  if (name === ".turbo" || name === "coverage" || name === ".venv" || name === "__pycache__") {
    return true;
  }
  return name === "node_modules" && !(depth === 0 && allowedTopLevelPaths.has(name));
}

function shouldIncludePluginFile(
  relativePath: string,
  allowedTopLevelPaths: ReadonlySet<string>,
): boolean {
  const segments = relativePath.split("/");
  if (segments.includes(".DS_Store") || segments.some((segment) => segment.endsWith(".pyc"))) {
    return false;
  }
  const [topLevel] = relativePath.split("/");
  return topLevel !== undefined && allowedTopLevelPaths.has(topLevel);
}

export async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** 读取 definition 声明的构建身份文件；旧构建没有该文件时按“无构建身份”比较，不阻断 seed。 */
export async function readOfficialPluginBuildIdentity(
  rootPath: string,
  definition: { buildIdentityPath?: string },
  signal: AbortSignal,
): Promise<string | undefined> {
  const relativePath = definition.buildIdentityPath;
  if (!relativePath) return undefined;
  try {
    return await readFile(join(rootPath, ...relativePath.split("/")), { encoding: "utf8", signal });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

// OpenZWork(OZ-C001)：只适配随包分发和写入缓存的副本。校验脚本属于上游技能，原文件保持不变。
const creatorAssets = [
  "skills/plugin-creator/SKILL.md",
  "skills/plugin-creator/scripts/create-basic-plugin.mjs",
  "skills/plugin-creator/scripts/scaffold-files.mjs",
  "skills/plugin-creator/scripts/validate-plugin.mjs",
];

const restoreDir = "skills/restore-legacy-sessions/scripts/";
const metadata = [".zcode-plugin/plugin.json", "README.md"];
const pluginAssets = new Map([
  ["plugin-creator", creatorAssets],
  ["android-emulator", metadata],
  ["ios-simulator", metadata],
  ["restore-legacy-sessions", metadata],
]);

export function applyPluginAssetRevisions(
  plugins: readonly { definition: { name: string }; buildIdentity?: string }[],
): void {
  for (const plugin of plugins) {
    const name = plugin.definition.name;
    if (!pluginAssets.has(name)) continue;
    // OpenZWork(OZ-C001)：同版本也要更新旧恢复入口和模拟器的错误命令。
    const revision = name === "restore-legacy-sessions" ? ":openzwork-isolation-3" : ":openzwork-cli-2";
    plugin.buildIdentity = (plugin.buildIdentity ?? "") + revision;
  }
}

// OpenZWork(OZ-C001)：保留原版快照来源与插件归属，只适配已核对的目标产品说明。
const descriptions = new Map([
  ["restore-legacy-sessions", ["Select and restore legacy ACP-era ZCode sessions into the new ZCode task and session store.",
    "Select and restore legacy ACP-era ZCode sessions into the OpenZWork task and session store."]],
  ["android-emulator", ["Provides Android development workflows and emulator automation for ZCode.",
    "Provides Android development workflows and emulator automation for OpenZWork."]],
  ["ios-simulator", ["Provides iOS development workflows and simulator automation for ZCode.",
    "Provides iOS development workflows and simulator automation for OpenZWork."]],
]);

export function projectOpenZWorkPluginAsset(plugin: string, path: string, bytes: Buffer): Buffer {
  if (!pluginAssets.get(plugin)?.includes(path)) return bytes;
  const text = bytes.toString("utf8");
  if (path === ".zcode-plugin/plugin.json") {
    const manifest = JSON.parse(text);
    const pair = descriptions.get(plugin);
    if (!pair || manifest.name !== plugin || manifest.description !== pair[0]) return bytes;
    return Buffer.from(JSON.stringify({ ...manifest, description: pair[1] }, null, 2) + "\n");
  }
  if (path === "README.md") {
    const command = "openzwork plugins enable " + plugin + "@zcode-plugins-official";
    if (plugin === "restore-legacy-sessions") {
      return Buffer.from(text
        .replace("\nzcode plugins enable restore-legacy-sessions", "\n" + command)
        .replace("inside a ZCode session", "inside an OpenZWork session")
        .replace("`glm` ZCode Agent history", "`glm` OpenZWork Agent history"));
    }
    // 当前 CLI 没有 --plugin-dir，随包插件按完整市场 ID 启用。
    return Buffer.from(text
      .replace("ZCode plugin for model-driven", "OpenZWork plugin for model-driven")
      .replace("The package root is the plugin root:", "Enable the bundled plugin in OpenZWork:")
      .replace("\nzcode --plugin-dir /absolute/path/to/" + plugin + "-plugin", "\n" + command)
      .replace("When enabled, ZCode loads:", "When enabled, OpenZWork loads:")
      .replace("## ZCode CLI Usage", "## OpenZWork CLI Usage")
      .replace("ZCode bundles this package", "OpenZWork bundles this package")
      .replace("At startup ZCode copies", "At startup OpenZWork copies")
      .replace("through ZCode's", "through OpenZWork's")
      .replace("ZCode normalizes that name", "OpenZWork normalizes that name")
      .replace("ZCode maps", "OpenZWork maps"));
  }
  if (!path.endsWith("/validate-plugin.mjs"))
    return Buffer.from(text.replaceAll("zcode plugins validate", "openzwork plugins validate"));

  // Windows 短路径或保留 current 链接时，模块 URL 与磁盘长路径可能不同，脚本会空跑。
  // 优先采用 Node 的入口判定；旧版 Node 统一解析两侧的真实路径，导入模块时不执行命令。
  const projected = text
    .replace('import { pathToFileURL }', 'import { fileURLToPath }')
    .replace('validatePlugin(path, cli = "zcode") {', `validatePlugin(path, cli) {
  if (cli === undefined) {
    if (import.meta.url.endsWith("/packages/plugin-creator-plugin/skills/plugin-creator/scripts/validate-plugin.mjs")) {
      cli = fileURLToPath(new URL("../../../../../zcode.cjs", import.meta.url));
    } else if (isAbsolute(process.env.OPENZWORK_CLI_ENTRY ?? "")) {
      cli = process.env.OPENZWORK_CLI_ENTRY;
    } else if (process.platform !== "win32") {
      cli = "openzwork";
    } else throw new Error("Pass --cli with the OpenZWork bin/zcode.mjs entrypoint.");
  }`)
    .replace(
      "process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href",
      "import.meta.main ?? (process.argv[1] && await realpath(fileURLToPath(import.meta.url)) === await realpath(process.argv[1]).catch(() => undefined))",
    )
    .replace("zcode.exe or the CLI JavaScript entrypoint", "the OpenZWork bin/zcode.mjs entrypoint")
    .replace("zcode-executable-or-js-entry", "openzwork-executable-or-js-entry")
    .replace("ZCode plugin validation failed", "OpenZWork plugin validation failed");
  if (!projected.includes("OPENZWORK_CLI_ENTRY") || !projected.includes("import.meta.main ??"))
    throw new Error("Review the updated plugin-creator validation entrypoint for OpenZWork.");
  return Buffer.from(projected);
}

export async function stageOpenZWorkPluginAssets(plugin: string, root: string): Promise<void> {
  if (plugin === "restore-legacy-sessions") await access(join(root, restoreDir, "restore-paths-openzwork.mjs"));
  for (const name of pluginAssets.get(plugin) ?? []) {
    const file = join(root, name);
    await writeFile(file, projectOpenZWorkPluginAsset(plugin, name, await readFile(file)));
  }
}
