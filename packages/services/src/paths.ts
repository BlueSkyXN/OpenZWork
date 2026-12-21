/* path 规则集中维护：旧 task 快照与 provider 配置路径仍在这里收口。 */
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { homedir } from "node:os";
import { isManagedWorktreeBucket, resolveManagedWorktreeRoot } from "@zcode/shared/managed-worktree";
import { readAssignedCredentialsFile } from "@zcode/shared/credential-security";
import {
  DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
  DATA_DIRECTORY_MANAGED_WORKTREES,
  OPENZWORK_DATA_DIR_NAME,
  ZCODE_AGENT_RUNTIME,
} from "@zcode/shared";
import {
  BUSINESS_DATA_ENTRIES,
  RELOCATABLE_TRUST_FILES,
  resolveEnvironmentStorageRoot,
  DATA_ROOT_RELOCATED_MARKER,
  dataDirectory,
  relocateDataPath,
  type DataRelocationPlan,
} from "@zcode/shared/data-directory";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { relocateHostStorage } from "./project-storage/relocation/index.js";

let _dataBaseDir: string | null = null;
export const ZCODE_WINDOWS_APP_INSTALL_DIR_ENV = "ZCODE_WINDOWS_APP_INSTALL_DIR";
const envDataBaseDir = process.env.ZCODE_DATA_BASE_DIR?.trim() || null;
const defaultDataBaseDir = process.env.HOME?.trim() || homedir();

export interface DataBaseDirTargetValidationOptions {
  platform?: NodeJS.Platform | string;
  env?: Record<string, string | undefined>;
  appInstallDir?: string | null;
}

export type DataBaseDirTargetValidationResult =
  | { ok: true }
  | {
      ok: false;
      code: typeof DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE;
      forbiddenDir: string;
    };

/** Set the base directory for app data (replaces homedir() prefix). */
export function setDataBaseDir(dir: string | null): void {
  _dataBaseDir = dir?.trim() || null;
}

/** Get the current base directory. Priority: setDataBaseDir() > env ZCODE_DATA_BASE_DIR > homedir(). */
export function getDataBaseDir(): string {
  if (_dataBaseDir) return _dataBaseDir;
  if (envDataBaseDir) return envDataBaseDir;
  // 服务实例会启动后台刷新任务；若每次调用都动态读取 HOME，
  // 测试或宿主切换环境变量后，旧实例可能把数据写到新实例目录。
  return defaultDataBaseDir;
}

export function getStorageRootOverride(): string | undefined {
  return _dataBaseDir ? getZCodeDataRootDir() : resolveEnvironmentStorageRoot(process.env);
}

/** {dataBaseDir}/.openzwork */
export function getZCodeDataRootDir(): string {
  return join(getDataBaseDir(), OPENZWORK_DATA_DIR_NAME);
}

/** 非项目对话共享的真实工作目录；默认 ~/.openzwork/workspace/default。 */
export function getConversationWorkspaceDir(): string {
  return join(getZCodeDataRootDir(), "workspace", "default");
}

/** {dataBaseDir}/.openzwork/v2 */
export function getAppConfigDir(): string {
  return join(getZCodeDataRootDir(), "v2");
}

/**
 * 本进程读写的凭据文件，所有凭据读写方的唯一解析入口。
 * 进程装配的 ZCODE_CREDENTIALS_FILE 优先（只有使用自有凭据库的 Source Server Core 设置，
 * 其 Agent 继承）；否则为 {appConfigDir}/credentials.json。调用时读取，不在模块加载时缓存。
 */
export function getCredentialsFilePath(): string {
  return readAssignedCredentialsFile(process.env) ?? join(getAppConfigDir(), "credentials.json");
}

/**
 * Agent 侧用户级默认指令（个性化）文件的 home 解析。
 * 必须与 CLI adapter（apps/zcode-cli/packages/adapters/src/context/index.ts 的
 * resolveUserHomeDir）保持完全一致：只认 HOME/USERPROFILE。不能改用
 * ZCODE_DATA_BASE_DIR（CLI 读该文件时忽略它）或 ZCODE_DESKTOP_HOME_DIR
 * （agent 子进程不认），否则 App 写的文件和 Agent 读的文件会分叉。
 */
export function resolveAgentUserInstructionsHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  return envHome && envHome.length > 0 ? envHome : homedir();
}

/**
 * `{home}/.openzwork/AGENTS.md`：用户自定义指令（个性化）的唯一事实源文件。
 * Bugfix（2026-11-07）：此前硬编码 `.zcode`，设置页读写的是官方 ZCode 的指令文件，
 * 而 Agent 侧（apps/zcode-cli context adapter）读取 `{home}/.openzwork/AGENTS.md`，
 * 导致保存后不生效且污染官方产品目录。修复后两端同根。
 */
export function getAgentUserInstructionsFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveAgentUserInstructionsHomeDir(env), OPENZWORK_DATA_DIR_NAME, "AGENTS.md");
}

function readEnvValue(env: Record<string, string | undefined>, key: string): string | undefined {
  const direct = env[key]?.trim();
  if (direct) {
    return direct;
  }

  const lowerKey = key.toLowerCase();
  for (const [candidateKey, value] of Object.entries(env)) {
    if (candidateKey.toLowerCase() !== lowerKey) {
      continue;
    }
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }

  return undefined;
}

function normalizeWindowsComparablePath(pathValue: string): string | null {
  const trimmed = pathValue.trim();
  if (!trimmed) {
    return null;
  }

  const normalized = win32.normalize(trimmed).replace(/[\\/]+$/, "");
  if (!normalized) {
    return null;
  }

  return win32
    .resolve(normalized)
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

function isWindowsPathEqualOrInside(pathValue: string, rootValue: string): boolean {
  const normalizedPath = normalizeWindowsComparablePath(pathValue);
  const normalizedRoot = normalizeWindowsComparablePath(rootValue);
  if (!normalizedPath || !normalizedRoot) {
    return false;
  }

  return normalizedPath === normalizedRoot || normalizedPath.startsWith(`${normalizedRoot}\\`);
}

function collectWindowsForbiddenAppInstallDirs(
  options: Required<Pick<DataBaseDirTargetValidationOptions, "env">> &
    Pick<DataBaseDirTargetValidationOptions, "appInstallDir">,
): string[] {
  const env = options.env;
  const programFiles = readEnvValue(env, "ProgramFiles");
  const programFilesX86 = readEnvValue(env, "ProgramFiles(x86)");
  const programW6432 = readEnvValue(env, "ProgramW6432");
  const localAppData = readEnvValue(env, "LOCALAPPDATA");
  const candidates = [
    options.appInstallDir,
    readEnvValue(env, ZCODE_WINDOWS_APP_INSTALL_DIR_ENV),
    ...[programFiles, programFilesX86, programW6432].flatMap((root) =>
      root ? ["OpenZWork", "OpenZWork Preview"].map((name) => win32.join(root, name)) : [],
    ),
    ...(localAppData
      ? ["OpenZWork", "OpenZWork Preview"].map((name) => win32.join(localAppData, "Programs", name))
      : []),
    programFiles ? win32.join(programFiles, "ZCode") : null,
    programFilesX86 ? win32.join(programFilesX86, "ZCode") : null,
    programW6432 ? win32.join(programW6432, "ZCode") : null,
    localAppData ? win32.join(localAppData, "Programs", "ZCode") : null,
  ];
  const seen = new Set<string>();
  const result: string[] = [];

  for (const candidate of candidates) {
    const normalized =
      typeof candidate === "string" ? normalizeWindowsComparablePath(candidate) : null;
    if (!candidate || !normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    result.push(candidate);
  }

  return result;
}

export function validateDataBaseDirTarget(
  targetBaseDir: string,
  options: DataBaseDirTargetValidationOptions = {},
): DataBaseDirTargetValidationResult {
  if ((options.platform ?? process.platform) !== "win32") {
    return { ok: true };
  }

  for (const forbiddenDir of collectWindowsForbiddenAppInstallDirs({
    env: options.env ?? process.env,
    appInstallDir: options.appInstallDir ?? null,
  })) {
    if (isWindowsPathEqualOrInside(targetBaseDir, forbiddenDir)) {
      return {
        ok: false,
        code: DATA_BASE_DIR_FORBIDDEN_WINDOWS_INSTALL_DIR_ERROR_CODE,
        forbiddenDir,
      };
    }
  }

  return { ok: true };
}

export function getExportLogStageDir(): string {
  return join(getZCodeDataRootDir(), "export-log-stage");
}

export function getExportLogDir(): string {
  return join(getZCodeDataRootDir(), "export-log");
}

export function getFeedbackRootDir(): string {
  return join(getZCodeDataRootDir(), "feedback");
}

export function getFeedbackLogArchiveDir(): string {
  return join(getFeedbackRootDir(), "logs");
}

export function getGitCheckpointIndexRootDir(): string {
  return join(getZCodeDataRootDir(), "git-checkpoint-index");
}

/** ~/.openzwork/v2/tasks-index.sqlite */
export function getTasksIndexDatabasePath(): string {
  return join(getAppConfigDir(), "tasks-index.sqlite");
}

/** workspace 级身份键：远程优先使用 workspaceIdentity，本地回退 workspacePath。 */
function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return workspaceIdentity?.trim() || workspacePath;
}

/** 与 ZCode session 持久化一致：使用 workspaceKey 的 SHA-256 前 12 位 */
export function getWorkspaceHash(workspacePath: string, workspaceIdentity?: string): string {
  return createHash("sha256")
    .update(getWorkspaceKey(workspacePath, workspaceIdentity))
    .digest("hex")
    .slice(0, 12);
}

/** ~/.openzwork/v2/sessions/{workspaceHash} */
function getTaskSessionDir(workspacePath: string, workspaceIdentity?: string): string {
  return join(getAppConfigDir(), "sessions", getWorkspaceHash(workspacePath, workspaceIdentity));
}

/** ~/.openzwork/v2/sessions/{workspaceHash}/{taskId}.json */
export function getLegacyTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.json`);
}

/** ~/.openzwork/v2/sessions/{workspaceHash}/{taskId}.deleted.json */
export function getLegacyDeletedTaskSessionSnapshotPath(
  workspacePath: string,
  taskId: string,
  workspaceIdentity?: string,
): string {
  return join(getTaskSessionDir(workspacePath, workspaceIdentity), `${taskId}.deleted.json`);
}

/**
 * GLM（唯一 agent provider）的配置目录；nativeConfigDir 已随 fork 净化为 .openzwork/cli。
 * Bugfix：GLM 配置改为直接读写 zcode-cli 的全局配置目录，不做 workspace 隔离，
 * 避免同机不同工作区配置漂移。
 */
export function getProviderWorkspaceConfigDir(): string {
  return ZCODE_AGENT_RUNTIME.nativeConfigDir
    ? join(getDataBaseDir(), ZCODE_AGENT_RUNTIME.nativeConfigDir)
    : join(getDataBaseDir(), ".openzwork", "cli");
}

const MIGRATION_CONTENTS = BUSINESS_DATA_ENTRIES;
const MIGRATION_MARKER = ".data-directory-migration.json";
// 只对产品拥有的会话/索引库做快照；工作区的同名文件和外部数据库属于用户文件。
const MIGRATION_DATABASE_PATTERN = /^(?:v2\/[^/]+\.sqlite|cli\/db\/db\.sqlite)$/;
const MIGRATION_SIDECAR_SUFFIX = /-(?:wal|shm|journal)$/;

// OZ-C009：快照清单和普通复制共用固定 HOME 的排除规则，避免将设置临时文件误认成库。
function isFixedHomeConfig(rel: string): boolean {
  return rel === "v2/setting.json" || rel.startsWith("v2/setting.json.") ||
    rel === "cli/config.json" || rel.startsWith("cli/config.json.");
}

function migrationError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

// OZ-C009：WAL、SHM 或回滚日志独自存在时无法确认主库完整，不能按从未建库处理。
// 只枚举应用的库目录，工作区里的同名文件仍由普通复制处理。
async function migrationDatabases(root: string, kind: "source" | "published"): Promise<Set<string>> {
  const databases = new Set<string>();
  for (const dir of ["v2", "cli", "cli/db"]) {
    const path = join(root, dir);
    const info = await migrationEntry(path);
    if (!info) continue;
    if (!info.isDirectory())
      throw migrationError("DATA_DIRECTORY_SOURCE_LINK", "Expected a real database directory");
    if (dir === "cli") continue;
    const entries = await readdir(path, { withFileTypes: true });
    const names = new Set(entries.map((entry) => entry.name));
    for (const entry of entries) {
      const main = entry.name.replace(MIGRATION_SIDECAR_SUFFIX, "");
      const rel = `${dir}/${main}`;
      if (isFixedHomeConfig(rel) || !MIGRATION_DATABASE_PATTERN.test(rel)) continue;
      const sidecar = main !== entry.name;
      const linkedSource = kind === "source" && !sidecar && entry.isSymbolicLink();
      if (sidecar && !names.has(main))
        throw migrationError("DATA_DIRECTORY_DATABASE_INVALID", `Restore the missing database ${rel} before retrying migration.`);
      if (!entry.isFile() && !linkedSource)
        throw migrationError("DATA_DIRECTORY_DATABASE_INVALID", "Expected an application database file");
      if (!sidecar) databases.add(rel);
    }
  }
  return databases;
}

async function migrationEntry(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
}

function verifyMigrationDatabase(destination: string, taskIndex: boolean) {
  const copiedDb = new DatabaseSync(destination, { readOnly: true });
  try {
    // quick_check 不验证二级索引条目，任务库不能带着缺项切换数据根。
    const check = copiedDb.prepare(taskIndex ? "PRAGMA integrity_check(1)" : "PRAGMA quick_check").all();
    // SQLite 可以将零字节文件视为新库并返回 ok，但 backup 生成的副本至少有一页。
    if (!copiedDb.prepare("PRAGMA main.page_count").get()?.page_count ||
        check.length !== 1 || Object.values(check[0] ?? {})[0] !== "ok") {
      throw migrationError(
        "DATA_DIRECTORY_DATABASE_INVALID",
        "Copied database failed integrity validation",
      );
    }
  } finally {
    copiedDb.close();
  }
}

async function directoryEntries(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function resolveMigrationSourceRoot(baseDir: string): Promise<string> {
  const root = join(await realpath(baseDir), OPENZWORK_DATA_DIR_NAME);
  try {
    return await realpath(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return root;
    throw error;
  }
}

// OZ-C009：受管工作树的 Git 登记属于原项目。保存计划和重启执行前都检查，列出需处理的目录。
async function checkManagedWorktreesBeforeMigration(baseDir: string): Promise<void> {
  const root = resolveManagedWorktreeRoot(baseDir);
  const occupied: string[] = [];
  for (const bucket of (await directoryEntries(root)).filter(isManagedWorktreeBucket).sort()) {
    const bucketPath = join(root, bucket);
    if (!(await lstat(bucketPath)).isDirectory()) continue;
    for (const name of (await directoryEntries(bucketPath)).sort()) {
      const path = join(bucketPath, name);
      if (!(await lstat(path)).isDirectory()) continue;
      try {
        if ((await lstat(join(path, ".git"))).isFile()) occupied.push(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  if (occupied.length) {
    throw Object.assign(migrationError(DATA_DIRECTORY_MANAGED_WORKTREES,
      "Resolve these managed Git worktrees before retrying the migration:\n" + occupied.join("\n")),
      { details: occupied });
  }
}

/** 校验实际路径，不能把目标放进源数据树或借符号链接覆盖原目录。 */
export async function validateDataDirectoryMigration(
  oldBaseDir: string,
  newBaseDir: string,
): Promise<void> {
  const source = await resolveMigrationSourceRoot(oldBaseDir);
  await checkManagedWorktreesBeforeMigration(oldBaseDir);
  const target = join(await realpath(newBaseDir), OPENZWORK_DATA_DIR_NAME);
  const isWithin = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
  };
  if (isWithin(source, target) || isWithin(target, source)) {
    throw migrationError(
      "DATA_DIRECTORY_OVERLAP",
      "Source and target data directories must be separate",
    );
  }
  try {
    const targetInfo = await lstat(target);
    if (
      targetInfo.isSymbolicLink() ||
      !targetInfo.isDirectory() ||
      (await directoryEntries(target)).length > 0
    ) {
      throw migrationError(
        "DATA_DIRECTORY_NOT_EMPTY",
        "Choose a folder without existing OpenZWork data",
      );
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** 在业务进程启动前复制完整存储快照；旧数据不动，目标非空时不做逐文件合并。 */
export async function copyDataDirectory(
  oldBaseDir: string,
  newBaseDir: string,
  migrationId: string = randomUUID(),
  options: {
    relocateAgent?: (plan: DataRelocationPlan) => Promise<void>;
    commit?: (plan: DataRelocationPlan) => Promise<void>;
  } = {},
): Promise<void> {
  const sourceRoot = await resolveMigrationSourceRoot(oldBaseDir);
  const targetBase = await realpath(newBaseDir);
  const targetRoot = join(targetBase, OPENZWORK_DATA_DIR_NAME);
  if (sourceRoot === targetRoot)
    throw migrationError(
      "DATA_DIRECTORY_OVERLAP",
      "Source and target data directories must be separate",
    );
  // OZ-C009：失败重试时目标可能已被换成指回源根的链接，不能对同一目录重复取锁。
  if ((await migrationEntry(targetRoot))?.isSymbolicLink())
    throw migrationError("DATA_DIRECTORY_NOT_EMPTY", "Expected a real target data directory");
  // 两根按稳定顺序锁定，避免 A→B 与 B→A 的并发准入互等。
  const roots = [sourceRoot, targetRoot].sort();
  await dataDirectory.exclusive(roots[0]!, () =>
    dataDirectory.exclusive(roots[1]!, () =>
      copyExclusiveDataDirectory(
        sourceRoot,
        targetBase,
        targetRoot,
        oldBaseDir,
        newBaseDir,
        migrationId,
        options,
      ),
    ),
  );
}

async function copyExclusiveDataDirectory(
  sourceRoot: string,
  targetBase: string,
  targetRoot: string,
  oldBaseDir: string,
  newBaseDir: string,
  migrationId: string,
  options: {
    relocateAgent?: (plan: DataRelocationPlan) => Promise<void>;
    commit?: (plan: DataRelocationPlan) => Promise<void>;
  },
): Promise<void> {
  const marker = { version: 2, id: migrationId, sourceRoot, targetRoot };
  const sourceMarker = join(sourceRoot, DATA_ROOT_RELOCATED_MARKER);
  const plan = (stageRoot: string): DataRelocationPlan => ({
    sourceRoot,
    targetRoot,
    stageRoot,
    sourceAliases: [join(oldBaseDir, OPENZWORK_DATA_DIR_NAME)],
  });
  // OZ-C009：中断后只有同一计划封存的源和已发布的目标能配对。取消后失去封存的
  // 原根可能已接收新写入，不能再用旧副本提交指针。
  const matchesMarker = async (path: string) => {
    const info = await migrationEntry(path);
    if (!info) return false;
    if (info.isFile()) {
      const value = JSON.parse(await readFile(path, "utf8"));
      if (value.version === marker.version && value.id === marker.id &&
          value.sourceRoot === sourceRoot && value.targetRoot === targetRoot) return true;
    }
    throw migrationError("DATA_DIRECTORY_RELOCATED", "The data directory belongs to another relocation plan");
  };
  const sealed = await matchesMarker(sourceMarker);
  if (await matchesMarker(join(targetRoot, MIGRATION_MARKER))) {
    if (!sealed) throw migrationError("DATA_DIRECTORY_RELOCATED", "The original snapshot is no longer sealed");
    // 完成标记只证明曾经发布成功。提交指针前复核数据库，不能重跑路径转换或覆盖副本。
    const original = await migrationDatabases(sourceRoot, "source");
    const published = await migrationDatabases(targetRoot, "published");
    if (original.size !== published.size || [...original].some((rel) => !published.has(rel)))
      throw migrationError("DATA_DIRECTORY_DATABASE_INVALID", "Published database list changed before retry");
    for (const rel of published)
      verifyMigrationDatabase(join(targetRoot, rel), rel === "v2/tasks-index.sqlite");
    await options.commit?.(plan(targetRoot));
    return;
  }
  await validateDataDirectoryMigration(oldBaseDir, newBaseDir);
  try {
    if (!(await lstat(sourceRoot)).isDirectory())
      throw new Error("Expected a source data directory");
  } catch (cause) {
    throw Object.assign(
      new Error(
        "The original data directory is unavailable. Restore access before retrying relocation.",
        { cause },
      ),
      { code: "DATA_DIRECTORY_SOURCE_UNAVAILABLE" },
    );
  }
  const stage = await mkdtemp(join(targetBase, ".openzwork-migration-"));
  let published = false;
  try {
    await mkdir(sourceRoot, { recursive: true });
    // 先封住源根重入；进程崩溃后只允许相同计划重试或显式取消。
    // 封存记录参与下次启动的重试判断，写到一半退出时不能留下不可解析的正式文件。
    await atomicWritePrivateTextFile(sourceMarker, JSON.stringify(marker));
    const databases = await migrationDatabases(sourceRoot, "source");
    for (const entry of MIGRATION_CONTENTS) {
      const source = join(sourceRoot, entry);
      try {
        await lstat(source);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      await cp(source, join(stage, entry), {
        recursive: true,
        force: false,
        errorOnExist: true,
        verbatimSymlinks: true,
        filter: async (path) => {
          const rel = relative(sourceRoot, path).split(sep).join("/");
          if (isFixedHomeConfig(rel)) return false;
          if (MIGRATION_DATABASE_PATTERN.test(rel.replace(MIGRATION_SIDECAR_SUFFIX, ""))) return false;
          const info = await lstat(path);
          // 历史 agent-config 共享链接由运行时重建；真实工作区链接必须保留或明确失败。
          if (info.isSymbolicLink()) {
            if (rel.startsWith("v2/agent-config/")) return false;
            // 转换器只写副本；这些目录若保留链接会把离线 SQL/快照改写指回源目录。
            if (
              [
                "v2",
                "v2/sessions",
                "cli",
                "cli/db",
                "cli/memories",
                "cli/memories/projects",
              ].includes(rel)
            )
              throw migrationError(
                "DATA_DIRECTORY_SOURCE_LINK",
                "Application database and index directories must be real directories before relocation",
              );
            return true;
          }
          return true;
        },
      });
    }
    for (const rel of databases) {
      const destination = join(stage, rel);
      await mkdir(dirname(destination), { recursive: true });
      // 普通 cp 会拆开 WAL 与主库；SQLite backup 读取同一个已提交快照。
      // OZ-C009：空任务库也能备份出带页头的文件，必须在备份前识别。
      const taskIndex = rel === "v2/tasks-index.sqlite";
      const sourceDb = new DatabaseSync(join(sourceRoot, rel), { readOnly: true });
      try {
        if (taskIndex && !sourceDb.prepare("PRAGMA main.page_count").get()?.page_count) {
          throw migrationError("DATA_DIRECTORY_DATABASE_INVALID", "Task storage has no database pages");
        }
        await backup(sourceDb, destination);
      } finally {
        sourceDb.close();
      }
      verifyMigrationDatabase(destination, taskIndex);
    }
    const relocation = plan(stage);
    await relocateHostStorage(relocation);
    const cliEntries = await directoryEntries(join(stage, "cli"));
    // 信任文件由 CLI 转换，但独立存放在 security 中，固定 HOME 配置不计入 CLI 业务数据。
    const securityEntries = await directoryEntries(join(stage, "security"));
    if (cliEntries.length || RELOCATABLE_TRUST_FILES.some((name) => securityEntries.includes(name))) {
      if (!options.relocateAgent)
        throw migrationError(
          "DATA_DIRECTORY_AGENT_REQUIRED",
          "The bundled CLI is required to migrate session references",
        );
      await options.relocateAgent(relocation);
    }
    await relocateCopiedLinks(stage, relocation);
    await writeFile(join(stage, MIGRATION_MARKER), JSON.stringify(marker), { mode: 0o600 });
    // rename 仅能替换空目录；目标被其他进程写入时失败，不覆盖其业务数据。
    try {
      await rmdir(targetRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await rename(stage, targetRoot);
    published = true;
    await options.commit?.(relocation);
  } finally {
    if (!published) await rm(sourceMarker, { force: true });
    await rm(stage, { recursive: true, force: true });
  }
}

async function relocateCopiedLinks(directory: string, plan: DataRelocationPlan): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await relocateCopiedLinks(path, plan);
    else if (entry.isSymbolicLink()) {
      const target = await readlink(path);
      const next = relocateDataPath(target, plan);
      if (target === next) continue;
      // OZ-C009：POSIX 重建链接无需访问目标。Windows 优先沿用目录类型，
      // 悬空或循环链接无法探测时仍保留链接，其他文件系统错误照常终止迁移。
      const type = process.platform === "win32" && await stat(path).then(
        (info) => info.isDirectory(),
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ELOOP") throw error;
          return false;
        },
      ) ? "dir" : "file";
      await unlink(path);
      await symlink(next, path, type);
    }
  }
}
