import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { isProtectedDataPath, resolvePhysicalDataPath } from "@zcode/shared/node";

export interface ServerLayout {
  readonly dataBaseDir: string;
  readonly serverRoot: string;
  readonly releasesDir: string;
  readonly runDir: string;
  readonly currentFile: string;
  readonly pendingFile: string;
  readonly downgradeMarkerFile: string;
  readonly installFile: string;
  readonly componentsCacheDir: string;
  readonly stableBinDir: string;
  readonly statusFile: string;
  readonly ingressTokenFile: string;
  readonly lockFile: string;
  readonly controlEndpoint: string;
  readonly serviceDir: string;
  readonly uninstalledFile: string;
  readonly updateTransactionFile: string;
  readonly updateLockFile: string;
  /** Supervisor 写出第一份状态前失败时的诊断摘要；不参与任何状态判断（R2 §7.1）。 */
  readonly supervisorStartupFailureFile: string;
  /** 与同机 Desktop 共用的凭据文件 `<dataBaseDir>/.openzwork/v2/credentials.json`。 */
  readonly sharedCredentialsFile: string;
  /** Server 自有凭据文件；所在目录存在即表示已改用自有库（ZCT-2120452663971209216）。 */
  readonly serverCredentialsFile: string;
}

export function getDefaultServerDataRoot(): string {
  const configured = process.env.ZCODE_DATA_BASE_DIR?.trim();
  return join(configured || homedir(), OPENZWORK_DATA_DIR_NAME, "server");
}

export function resolveServerLayout(serverRoot = getDefaultServerDataRoot()): ServerLayout {
  const root = resolve(serverRoot);
  const runDir = join(root, "run");
  const dataBaseDir = inferDataBaseDir(root);
  return {
    dataBaseDir,
    serverRoot: root,
    releasesDir: join(root, "releases"),
    runDir,
    currentFile: join(root, "current.json"),
    pendingFile: join(root, "pending.json"),
    downgradeMarkerFile: join(root, "downgrade.json"),
    installFile: join(root, "install.json"),
    componentsCacheDir: join(root, "cache", "components"),
    stableBinDir: join(root, "bin"),
    statusFile: join(runDir, "status.json"),
    ingressTokenFile: join(runDir, "ingress-token"),
    lockFile: join(runDir, "server.lock"),
    controlEndpoint:
      process.platform === "win32"
        ? `\\\\.\\pipe\\zcode-server-${stablePathId(root)}`
        : join(runDir, "control.sock"),
    serviceDir: join(root, "service"),
    uninstalledFile: join(root, "uninstalled.json"),
    updateTransactionFile: join(root, "update-transaction.json"),
    updateLockFile: join(runDir, "update.lock"),
    supervisorStartupFailureFile: join(runDir, "supervisor-startup-failure.json"),
    sharedCredentialsFile: join(dataBaseDir, OPENZWORK_DATA_DIR_NAME, "v2", "credentials.json"),
    serverCredentialsFile: join(root, "credentials", "credentials.json"),
  };
}

export async function resolveCanonicalServerRoot(
  serverRoot = getDefaultServerDataRoot(),
): Promise<string> {
  // OpenZWork(OZ-C001)：两款产品沿用相同的安装标记和端点协议。必须先排除
  // 原版服务根与控制目录的双向链接，再创建锁、读取标记或发控制命令。
  const requested = assertServerDataRoot(serverRoot);
  const root = await resolvePhysicalDataPath(requested);
  // POSIX 的 control.sock 可以单独链接，即使两个 run 目录各自独立。
  const entries = process.platform === "win32" ? ["run"] : ["run", "run/control.sock"];
  const targets = await Promise.all(entries.map((entry) => resolvePhysicalDataPath(join(root, entry))));
  const bases = new Set([homedir(), process.env.ZCODE_DATA_BASE_DIR?.trim() || homedir()]);
  for (const base of bases) {
    const original = resolve(base, ".zcode");
    const server = join(original, "server");
    const protectedPaths = await Promise.all(
      [original, server, ...entries.map((entry) => join(server, entry))].map(resolvePhysicalDataPath),
    );
    const conflicts = await Promise.all(protectedPaths.flatMap((path) =>
      [root, ...targets].map((target) => isProtectedDataPath(path, target))));
    if (await isProtectedDataPath(original, requested) || conflicts.some(Boolean)) {
      throw new Error("Choose a separate OpenZWork Server directory outside the ZCode data directory.");
    }
  }
  return root;
}

export async function resolveCanonicalServerLayout(
  serverRoot = getDefaultServerDataRoot(),
): Promise<ServerLayout> {
  return resolveServerLayout(await resolveCanonicalServerRoot(serverRoot));
}

function inferDataBaseDir(serverRoot: string): string {
  const parent = dirname(serverRoot);
  if (basename(serverRoot) === "server" && basename(parent) === OPENZWORK_DATA_DIR_NAME) {
    return dirname(parent);
  }
  // 非标准的显式 server root 仍保持隔离，不向其父目录扩散 Agent/SQLite 数据。
  return serverRoot;
}

export function stablePathId(pathValue: string): string {
  // Path is only used as a local endpoint name.  A short deterministic id avoids leaking
  // the full home path into a named pipe or service descriptor.
  let hash = 2166136261;
  for (const char of resolve(pathValue)) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const root = normalize(resolve(rootPath));
  const candidate = normalize(resolve(candidatePath));
  const diff = relative(root, candidate);
  return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(".." + sep);
}

export interface UninstallTargetValidation {
  ok: boolean;
  reason?: "outside-server-root" | "home-directory" | "non-absolute";
  canonicalPath?: string;
}

export function validateUninstallTarget(
  serverRoot: string,
  target: string,
): UninstallTargetValidation {
  if (!isAbsolute(target)) {
    return { ok: false, reason: "non-absolute" };
  }
  const root = resolve(serverRoot);
  const canonicalPath = resolve(target);
  if (canonicalPath === resolve(homedir()) || canonicalPath === dirname(resolve(homedir()))) {
    return { ok: false, reason: "home-directory" };
  }
  if (!isPathWithin(root, canonicalPath)) {
    return { ok: false, reason: "outside-server-root", canonicalPath };
  }
  return { ok: true, canonicalPath };
}

export async function canonicalExistingPath(pathValue: string): Promise<string> {
  return await realpath(pathValue);
}

export function assertServerDataRoot(serverRoot: string): string {
  const resolved = resolve(serverRoot);
  if (!isAbsolute(resolved) || resolved === dirname(resolved)) {
    throw new Error("Invalid server data root");
  }
  return resolved;
}

export function serverDataRootFromBase(baseDir: string): string {
  // Bugfix（2026-11-07）：同一模块内 getDefaultServerDataRoot 用 OPENZWORK_DATA_DIR_NAME，
  // 本函数却派生 .zcode/server，凡传 baseDir 的调用都会落回官方 ZCode 命名空间。
  return join(resolve(baseDir), OPENZWORK_DATA_DIR_NAME, "server");
}
