import { withDataDirectoryUse } from "@zcode/shared/data-directory";
import { hostname } from "node:os";
import {
  createLegacyServerCredentialCipher,
  resolveServerCredentialFile,
  ZCODE_CREDENTIALS_FILE_ENV,
} from "@zcode/shared/credential-security";
import {
  createServerHostServices,
  disposeServiceResourcesAndWait,
  materializeZCodeBuiltinProviderConfig,
  getAppConfigDir,
  getZCodeDataRootDir,
  getCredentialsFilePath,
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV,
  createTopicResourcePeers,
} from "@zcode/services/node";
import { IZCodeAgentService } from "@zcode/services";
import { ZCODE_APP_VERSION_ENV, ZCODE_VERSION, type SourceServerRunningTask } from "@zcode/shared";
import { createCoreHttpServer } from "./http.js";
import { createIngressToken } from "./ingressToken.js";
import { installParentDisconnectHandler } from "./parentDisconnect.js";
import { resolveCoreServerId } from "./serverIdentity.js";
import { createTaskActivityTracker } from "./taskActivityTracker.js";
import {
  CORE_HEARTBEAT_INTERVAL_MS,
  SERVER_CREDENTIAL_FORMAT,
  SERVER_CREDENTIAL_FORMAT_ENV,
} from "../contracts.js";
import { resolveServerLayout } from "../runtime/paths.js";

declare const __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__: string | undefined;

function send(message: unknown): Promise<void> {
  if (typeof process.send !== "function" || process.connected === false) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      process.send?.(message, () => resolve());
    } catch {
      // 父进程断连后的最后一条生命周期消息不应阻塞资源释放。
      resolve();
    }
  });
}

export async function runServerCore(generation: number): Promise<void> {
  // OZ-C009：Core 是独立的 Host 写者，停服回执发出前先关闭业务资源并释放租约。
  const reason = await withDataDirectoryUse(getZCodeDataRootDir(), () => serveCore(generation));
  await send({ type: "shutdown-ack" });
  await send({ type: "exit", reason });
  try {
    process.disconnect?.();
  } catch {
    // 父进程已断连时 disconnect 可能报告 IPC_CHANNEL_CLOSED；不影响资源已释放后的退出。
  }
  // 仅设置 exitCode 无法关闭 Agent/SQLite 等仍持有的事件循环；Supervisor 的有界停止
  // 会因此等待到超时。资源释放完成后显式退出，确保 stop/restart/uninstall 真正收口。
  process.exit(0);
}

async function serveCore(generation: number): Promise<string> {
  let finish!: (reason: string) => void;
  const stopped = new Promise<string>((resolve) => { finish = resolve; });
  // Bug 原因：Agent 的模型请求头从 ZCODE_APP_VERSION 读 App 版本，缺失时回退到 CLI 包版本
  // （0.17.0）。本地由 Desktop main 注入；远端 Core 由 SSH/WSL/Docker exec → Supervisor fork 拉起，
  // 整条链都没有这个 env，远端请求于是报 0.17.0（按客户端版本拦截的网关会拒绝）。升级时旧 Supervisor
  // 会拉起新 release 的 Core，所以只能由 Core 用自身编译期版本写入，Agent spawn 时继承。
  process.env[ZCODE_APP_VERSION_ENV] = ZCODE_VERSION;
  let shutdown: ((reason: string) => Promise<void>) | undefined;
  let parentDisconnected = false;
  let disposeParentDisconnectHandler = (): void => undefined;
  disposeParentDisconnectHandler = installParentDisconnectHandler(() => {
    if (shutdown) void shutdown("parent-disconnected");
    else parentDisconnected = true;
  });
  const layout = resolveServerLayout(process.env.ZCODE_SERVER_ROOT?.trim());
  // Bug 原因（ZCT-2120452663971209216）：共享库被同机 Desktop 固定为系统库后，Core 读不到其密钥。
  // 准备命令此时已创建 Server 自有库；Core 只读该事实，并在任何凭据读写方创建前写入或清除
  // 进程环境，Core 内的凭据服务、兼容 cipher 和拉起的 Agent 由此指向同一文件。
  const credentialsFile = await resolveServerCredentialFile({
    sharedFilePath: layout.sharedCredentialsFile,
    serverFilePath: layout.serverCredentialsFile,
  });
  if (credentialsFile === layout.serverCredentialsFile) {
    process.env[ZCODE_CREDENTIALS_FILE_ENV] = credentialsFile;
  } else {
    delete process.env[ZCODE_CREDENTIALS_FILE_ENV];
  }
  const topicResourcePeers = createTopicResourcePeers();
  const explicitZCodeBuiltinProviderConfigFilePath =
    process.env[ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV]?.trim();
  // Built-in Config 物化到所属 Environment 配置根（~/.openzwork/v2）而不是 release 自带的 runtime 目录：
  // release 目录是不可变的，同一 releaseId 重装时 assertExistingReleaseMatches 会重算整棵树的
  // 内容哈希，多出的物化文件会让校验失败。
  const zcodeBuiltinProviderConfigFilePath = explicitZCodeBuiltinProviderConfigFilePath
    ? explicitZCodeBuiltinProviderConfigFilePath
    : typeof __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__ === "string"
      ? await materializeZCodeBuiltinProviderConfig({
          environmentConfigRoot: getAppConfigDir(),
          content: __ZCODE_BUILTIN_PROVIDER_CONFIG_JSON__,
        })
      : undefined;
  if (!zcodeBuiltinProviderConfigFilePath) {
    throw new Error(
      `当前构建未嵌入 ZCode Built-in Provider Config，且未设置 ${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE_ENV}`,
    );
  }
  const sourceServerId = (await resolveCoreServerId()) ?? hostname() ?? "zcode-server";
  // 旧 Supervisor 会自行回滚，候选 Core 在 owner 换代前必须保持旧格式可读。
  const legacyUpdateOwner =
    process.env[SERVER_CREDENTIAL_FORMAT_ENV] !== String(SERVER_CREDENTIAL_FORMAT);
  const credentialCipherProvider = legacyUpdateOwner
    ? await createLegacyServerCredentialCipher({ filePath: getCredentialsFilePath() })
    : undefined;
  // 正在进行的受管 worktree 操作会被 Core 停止中断（docs/git/worktree.md §6.4）：与运行中的会话列在
  // 同一份清单里，远端更新、停止与重启前的确认因此会提示。服务先于 tracker 创建，回调晚绑定。
  let worktreeActivities: readonly SourceServerRunningTask[] = [];
  let onWorktreeActivity: () => void = () => {};
  const { services, workspaceIdentityMapper, migrationFailedPathCount } =
    await createServerHostServices({
      sourceServerId,
      zcodeBuiltinProviderConfigFilePath,
      providerProvisioningTargetEnabled: true,
      credentialCipherProvider,
      topicResourceRelayChannel: (request) => topicResourcePeers.getChannel(request),
      worktreeActivityReporter: {
        onDidChangeWorktreeActivities: (activities) => {
          worktreeActivities = activities.map(({ kind, path }) => ({ kind, path }));
          onWorktreeActivity();
        },
      },
    });
  let http: Awaited<ReturnType<typeof createCoreHttpServer>>;
  try {
    const ingressToken = await createIngressToken(layout);
    http = await createCoreHttpServer(services, {
      serverId: sourceServerId,
      ingressToken,
      migrationFailedPathCount,
      workspaceIdentityMapper,
      topicResourcePeers,
    });
  } catch (error) {
    disposeParentDisconnectHandler();
    await disposeServiceResourcesAndWait(services);
    throw error;
  }
  const taskActivityTracker = createTaskActivityTracker(services.getOptional(IZCodeAgentService));
  const readRunningTasks = (): SourceServerRunningTask[] => [
    ...taskActivityTracker.readRunningTasks(),
    ...worktreeActivities,
  ];
  // ready.version 的语义是 Core 版本；不能误发 Node runtime 版本常量
  // （22.16.0），否则消费方读取会拿到错误值。
  await send({
    type: "ready",
    host: http.host,
    port: http.port,
    version: ZCODE_VERSION,
    ...(process.env.ZCODE_SERVER_RELEASE_ID?.trim()
      ? { releaseId: process.env.ZCODE_SERVER_RELEASE_ID.trim() }
      : {}),
    generation,
  });
  let shutdownStarted = false;
  let lastRunningTaskCount = readRunningTasks().length;
  // 会话数量或 worktree 操作清单变化时发送（两处来源都只在变化时触发）。
  const publishActivity = () => {
    const runningTasks = readRunningTasks();
    lastRunningTaskCount = runningTasks.length;
    void send({ type: "task-activity", runningTasks, runningTaskCount: runningTasks.length });
  };
  onWorktreeActivity = publishActivity;
  const activitySubscription = taskActivityTracker.onDidChangeRunningTaskCount(publishActivity);
  let heartbeatInFlight: Promise<void> | undefined;
  const heartbeat = setInterval(() => {
    if (heartbeatInFlight) return;
    heartbeatInFlight = Promise.resolve(readRunningTasks())
      .then((runningTasks) => {
        const runningTaskCount = runningTasks.length;
        if (runningTaskCount !== lastRunningTaskCount) {
          lastRunningTaskCount = runningTaskCount;
          void send({ type: "task-activity", runningTasks, runningTaskCount });
        }
        void send({ type: "heartbeat", runningTasks, at: Date.now(), runningTaskCount });
      })
      .catch(() => {
        void send({
          type: "heartbeat",
          runningTasks: readRunningTasks(),
          at: Date.now(),
          runningTaskCount: lastRunningTaskCount,
        });
      })
      .finally(() => {
        heartbeatInFlight = undefined;
      });
  }, CORE_HEARTBEAT_INTERVAL_MS);
  shutdown = async (reason: string): Promise<void> => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    disposeParentDisconnectHandler();
    clearInterval(heartbeat);
    activitySubscription.dispose();
    taskActivityTracker.dispose();
    await http.close().catch(() => undefined);
    await disposeServiceResourcesAndWait(services).catch(() => undefined);
    finish(reason);
  };
  if (parentDisconnected || process.connected === false) void shutdown("parent-disconnected");
  process.on("message", (message: unknown) => {
    if (
      typeof message === "object" &&
      message !== null &&
      "command" in message &&
      message.command === "shutdown"
    ) {
      void shutdown("requested");
    }
  });
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
  return stopped;
}
