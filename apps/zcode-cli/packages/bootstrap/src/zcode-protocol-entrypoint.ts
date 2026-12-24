import { createNodePluginAdapter } from "@zcode/adapters/plugins";
import { createOfficialPluginPreparation } from "./app/bundled-plugins.js";
import { resolveZCodePlugins } from "./plugins.js";
import { createMcpTransportFetch } from "@zcode/adapters";
import { createSharedZCodeCredentialStore } from "@zcode/adapters/auth";
import { createCredentialCipherBridge } from "@zcode/shared/credential-security";
import {credentialCipherReplySchema, zcodeProtocolMethods, zcodeProtocolNotifications} from "@zcode/shared";
import { createConfig, resolvePath } from "@zcode/adapters/config";
import { dataDirectory } from "@zcode/shared/data-directory";
import type {
  McpElicitationPort,
  McpNotificationPort,
  McpPort,
  McpToolCatalogPort,
  ModelSelection,
} from "@zcode/contracts";

import { createNodeModelSelectionFacade } from "@zcode/provider-node";
import { completeNewModelSelection } from "@zcode/provider";
import type { EffectiveModelSelectionResolver } from "@zcode/shared/model-selection";
import { createNodeLoggerFactory } from "@zcode/adapters/logging";
import {
  createSkillCatalogSourceRegistry,
  type SkillCatalogSourceRegistry,
} from "@zcode/adapters/skills/catalog";
import {
  createInMemoryMcpToolCatalog,
  createMcpAdapterConnectionPool,
  createMcpConfigSourceRegistry,
  createMcpTelemetryTracker,
  type McpConfigSourceRegistry,
  type McpConnectionPool,
  type McpTelemetryTracker,
} from "@zcode/adapters/mcp";
import { createNodeSessionDataFiles, type SqliteSessionStore } from "@zcode/adapters/storage";

import { traceContextToLogContext, createRootTraceContext } from "@zcode/contracts";

import type { PresentationSurface } from "@zcode/core";
import type { RunZCodeProtocolAgentOptions, ZCodeAppOptions } from "./app/types.js";
import { createZCodeApp } from "./app/create-app.js";
import {
  createNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./app/node-repl-browser-broker.js";
import {
  openProtocolStartupStorage,
  prepareProtocolStartupStorage,
} from "./zcode-protocol/storage-startup.js";
import { closeSessionStore, getSessionDbPath } from "./app/session-store.js";
import { resolveMcpNodeFallbackProvider } from "./app/mcp-node-fallback.js";
import { getCliStorageRoot, getPluginStorageRoot, getProjectMemoryRoot } from "./app/paths.js";
import { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
import { scheduleStartupLogRetentionCleanup } from "./log-retention.js";
import { StartupTimer, startupNow } from "./startup-logging.js";
import { installZCodeProtocolAiSdkWarningLogger } from "./zcode-protocol/ai-sdk-warning-logger.js";
// OpenZWork 净化：official-mcp-auth-port、official-command-endpoint 与 trusted-origin registry
// 均属官方鉴权域（官方标识常量与官方端点域），不接入。

import { ZCodeProtocolAgentServer } from "./zcode-protocol/server.js";
import { ZCodeProtocolNdjsonConnection } from "./zcode-protocol/transport.js";
import { cleanupProtocolRuntime } from "./zcode-protocol/runtime-cleanup.js";
import { createProcessOtelObserver } from "./otel-export/index.js"; // OpenZWork(OZ-F018)
// OpenZWork（v3.18.1 同步）：恢复上游 sampler 节拍链。WP-05 删除遥测时把 60s 采样
// 节拍一并删除，server.rebalanceResidentSessions / pruneSessionEventStores /
// pruneDetachedChildPublishers 因此无任何调用方（清理逻辑从未运行）。sampler 本体为
// 本地内存诊断与节拍驱动，无遥测上传；见 docs/openzwork/upstream/v3.18.1-integration.md。
import { startProtocolResourceSampler } from "./zcode-protocol/resource-sampler.js";
import type { ZCodeProcessResourceSampler } from "./process-resource-sampler.js";
import { acquireProtocolStartupResource } from "./zcode-protocol/startup-resource.js";

function applyProtocolPresentationSurface(
  options: Omit<ZCodeAppOptions, "providerRegistry">,
  presentationSurface: PresentationSurface,
): Omit<ZCodeAppOptions, "providerRegistry"> {
  return {
    ...options,
    runtimeConfig: {
      ...options.runtimeConfig,
      presentationSurface,
    },
  };
}

/**
 * 进程级 Registry 已就绪后，它就是当前 Environment 的模型事实源。
 *
 * 旧 workspace snapshot 不再参与 Provider 和 Model 执行。
 */
function applyProtocolProviderRegistry(
  options: Omit<ZCodeAppOptions, "providerRegistry">,
  providerRegistry: ZCodeAppOptions["providerRegistry"],
  configuredDefaultModelSelection?: ModelSelection,
): ZCodeAppOptions {
  return {
    ...options,
    providerRegistry,
    ...(configuredDefaultModelSelection ? { configuredDefaultModelSelection } : {}),
  };
}

/**
 * 给 Agent 的模型解析能力，只读同进程已应用的 Registry 快照。
 *
 * 缺档位默认不补（用户已保存的显式选择缺档位要报出来）。调用方声明
 * `completeMissingReasoningLevel` 时（系统替用户选的模型，如内置子智能体默认换 Flash），
 * 用 `completeNewModelSelection` 补档位，与用户在界面上主动选这个模型时拿到的档位相同，
 * 然后重新解析，保证补出来的档位仍经过同一套校验。
 */
export function createProtocolEffectiveModelSelectionResolver(
  modelSelectionFacade: Pick<ReturnType<typeof createNodeModelSelectionFacade>, "getView">,
): EffectiveModelSelectionResolver {
  const resolve = (selection: ModelSelection) =>
    modelSelectionFacade.getView(undefined, undefined, { selection });
  return (selection, options) => {
    let view = resolve(selection);
    if (
      options?.completeMissingReasoningLevel &&
      view.selectionIssue === "reasoning-level-missing" &&
      view.effectiveSelection
    ) {
      // 用解析后的 Provider 身份找档位表：账号套餐的 Provider 可能在解析时被换成当前生效的那个。
      const completed = completeNewModelSelection(view, view.effectiveSelection);
      if (completed) {
        view = resolve(completed);
      }
    }
    return {
      effectiveSelection: view.effectiveSelection ?? null,
      selectionIssue: view.selectionIssue,
    };
  };
}

export async function runZCodeProtocolAgent(
  options: RunZCodeProtocolAgentOptions = {},
): Promise<void> {
  if (options.prepareStorageOnly) {
    const config = createConfig({ env: options.env });
    const release = await dataDirectory.acquireUse(resolvePath(config.config.storage.dir));
    try {
      await prepareProtocolStartupStorage({
        dbPath: getSessionDbPath(config, options.cwd),
        input: options.input ?? process.stdin,
        output: options.output ?? process.stdout,
      });
    } finally {
      await release();
    }
    return;
  }
  const startupStartedAt = startupNow();
  const presentationSurface = options.presentationSurface ?? "terminal";
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const loggerFactory = createNodeLoggerFactory({ env: options.env });
  const traceContext = createRootTraceContext({
    attributes: {
      entrypoint: "zcode_protocol",
    },
  });
  const logger = loggerFactory.createLogger("zcode").child({
    ...traceContextToLogContext(traceContext),
    module: "bootstrap.zcode_protocol",
  });
  installZCodeProtocolAiSdkWarningLogger(logger);
  const startupTimer = new StartupTimer(
    logger,
    {
      ...traceContextToLogContext(traceContext),
      module: "bootstrap.zcode_protocol",
      startupKind: "zcode_protocol_agent",
    },
    startupStartedAt,
  );
  startupTimer.start("ZCode Protocol agent startup started", {
    context: { version: options.version },
    event: "zcode_protocol.startup.started",
    stage: "start",
  });

  // 修复原因：原先给 seed+discovery 共 3 秒预算，超时后整个进程到重启前都不加载插件。
  // Windows 实测冷启动 seed 官方插件约 3.0~3.1 秒，插件版本升级后的首次启动必然超时。
  // 先停用启动预算：seed 等锁仍由 15 秒共享锁预算兜住，超时按单插件降级回退旧缓存。
  const pluginPreparation = createOfficialPluginPreparation();
  let pluginDiscovery: ReturnType<typeof createNodePluginAdapter> | undefined;
  let pluginPrewarm: Promise<void> | undefined;
  let sessionStore: SqliteSessionStore | undefined;
  let releaseDataRoot: (() => Promise<void>) | undefined;
  let processResourceSampler: ZCodeProcessResourceSampler | undefined;
  let serverForCleanup: ZCodeProtocolAgentServer | undefined;
  let nodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let mcpConnectionPool: McpConnectionPool | undefined;
  let credentialCipherBridge: ReturnType<typeof createProtocolCredentialCipher> | undefined;
  let mcpPort: McpPort | undefined;
  let mcpToolCatalogPort: McpToolCatalogPort | undefined;
  let mcpConfigSourceRegistry: McpConfigSourceRegistry | undefined;
  let skillCatalogSourceRegistry: SkillCatalogSourceRegistry | undefined;
  let mcpTelemetryTracker: McpTelemetryTracker | undefined;
  let otel: ReturnType<typeof createProcessOtelObserver>; // OpenZWork(OZ-F018)
  let providerRegistryRuntime:
    | Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>
    | undefined;
  try {
    // 数据库准备先于账号、Registry 和遥测，不把远端材料等待混进迁移门禁。
    const configResult = createConfig({ env: options.env });
    releaseDataRoot = await dataDirectory.acquireUse(resolvePath(configResult.config.storage.dir));
    sessionStore = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: (store) => closeSessionStore(store),
      create: () =>
        openProtocolStartupStorage({
          dbPath: getSessionDbPath(configResult),
          output,
          onProgress: (progress) =>
            logger.info("SQLite startup state", {
              event: "zcode_protocol.startup.storage_state",
              ...progress,
            }),
        }),
    });
    pluginDiscovery = createNodePluginAdapter({
      storageRoot: getPluginStorageRoot(
        getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
      ),
    });
    pluginPrewarm = resolveZCodePlugins({
      pluginDiscovery,
      env: options.env,
      logger,
      workingDirectory: options.cwd,
      pluginPreparation,
    }).then(
      () => undefined,
      (error: unknown) => {
        if (!pluginPreparation.signal.aborted)
          logger.warn("Plugin startup preparation failed", {
            event: "zcode_protocol.plugins.prewarm.failed",
            errorType: error instanceof Error ? error.name : typeof error,
          });
      },
    );
    const runtimeEnv = options.env ?? process.env;
    options.lifecycle?.signal.throwIfAborted();
    providerRegistryRuntime = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      // OpenZWork(OZ-F017): 仅请求期间使用已就绪的 Host 解密桥，启动阶段不发 RPC。
      create: () => startProcessProviderRegistryRuntime(runtimeEnv, {
        loadEnterpriseCredentials: (keys) => mcpCredentialStore.loadMany(keys),
      }),
      disposeLate: (runtime) => runtime.dispose(),
    });
    options.lifecycle?.signal.throwIfAborted();
    logger.info("Worker Provider Registry 已就绪", {
      configRevision: providerRegistryRuntime.snapshot.sourceRevisions.config,
      event: "zcode_protocol.provider_registry.ready",
      module: "bootstrap.zcode_protocol",
      providerCount: providerRegistryRuntime.snapshot.registry.providers.length,
    });
    // tracker 仅保留进程注册表（listProcesses 归属 Resource Manager）；私有化分支不接线
    // 事件/采样出口，也不启动 5 分钟采样定时器。
    mcpTelemetryTracker =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpTelemetryTracker({
            idSalt: traceContext.traceId,
          });
    // OpenZWork 净化：providerEndpointRoutingPort（官方 endpoint-routing-edition 路由）、
    // 官方 MCP 身份头端口（spec §7.1/§7.2）：连接池构造早于 server，故用惰性 holder 回填。
    // server 就绪前该端口返回 official_auth_unavailable；HTTP tools/call 会匿名交给服务端
    // 返回结构化权限错误，stdio 则把 reason 下发给插件。连接与工具发现都不受影响。
    // 凭据加解密桥的宿主上下文：与官方 MCP 身份头无关，直接使用协议 server 的 requestClient。
    let cipherRequestContext: Pick<import("./zcode-protocol/server-types.js").ZCodeProtocolAgentServerContext, "requestClient"> | undefined;
    credentialCipherBridge = createProtocolCredentialCipher(() => cipherRequestContext);
    const mcpCredentialStore = createSharedZCodeCredentialStore({
      env: options.env,
      cipher: credentialCipherBridge.cipher,
    });
    // OpenZWork(OZ-F018): 所有会话共享一个有界导出器，按需通过现有 Host 解密桥读取令牌。
    otel = createProcessOtelObserver((key) => mcpCredentialStore.load(key), (reason) =>
      logger.warn("OpenTelemetry export skipped", { event: "otel.export.skipped", reason }));
    // MCP elicitation 归属到协议 server 的会话；pool 先于 server 创建，端口延迟绑定。
    let elicitationServer: {
      requestMcpElicitation: McpElicitationPort["requestElicitation"];
      handleMcpNotification: McpNotificationPort["onNotification"];
    } | null = null;

    mcpConnectionPool =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpAdapterConnectionPool({
            mcpOAuth: { credentialStore: mcpCredentialStore },
            elicitation: {
              requestElicitation: (request, elicitationOptions) =>
                elicitationServer
                  ? elicitationServer.requestMcpElicitation(request, elicitationOptions)
                  : Promise.resolve({ action: "decline" as const }),
            },
            // server 通知同样延迟绑定到协议 server。
            notifications: {
              onNotification: (notification) =>
                elicitationServer?.handleMcpNotification(notification),
            },
            clientVersion: options.version ?? "0.0.0",
            env: options.env,
            logger,
            network: {
              httpProxy: configResult.config.network.httpProxy,
              noProxy: configResult.config.network.noProxy,
              caCertFile: configResult.config.network.caCertFile,
            },
            nodeFallback: resolveMcpNodeFallbackProvider({
              cliStorageRoot: getCliStorageRoot(resolvePath(configResult.config.storage.dir)),
              logger,
            }),

            telemetry: mcpTelemetryTracker,
            workingDirectory: options.cwd,
          });
    mcpPort = mcpConnectionPool?.acquireLease({ leaseId: "protocol-settings" });
    mcpToolCatalogPort = mcpConnectionPool
      ? createInMemoryMcpToolCatalog({ platform: process.platform })
      : undefined;
    // 同一 CLI 进程内的会话共用 MCP 配置 watcher 与读盘结果；修复前每个会话各建一份。
    mcpConfigSourceRegistry = createMcpConfigSourceRegistry({ logger });
    // 同一 CLI 进程内同一 workspace 的会话共用 skill 目录 watcher 与读盘结果，规则与 MCP 配置源相同。
    skillCatalogSourceRegistry = createSkillCatalogSourceRegistry({ logger });
    const activeProviderRegistryRuntime = providerRegistryRuntime;
    const protocolCliStorageRoot = getCliStorageRoot(resolvePath(configResult.config.storage.dir));
    const modelSelectionFacade = createNodeModelSelectionFacade(
      activeProviderRegistryRuntime.runtime.registryService,
    );
    options.lifecycle?.signal.throwIfAborted();
    cipherRequestContext = undefined; // server 就绪后在下方回填
    const server = (serverForCleanup = new ZCodeProtocolAgentServer({
      createZCodeApp: (appOptions = {}) =>
        createZCodeApp({
          ...applyProtocolProviderRegistry(
            applyProtocolPresentationSurface(appOptions, presentationSurface),
            activeProviderRegistryRuntime.runtime.registryService,
            activeProviderRegistryRuntime.configuredDefaultModelSelection,
          ),
          // 只读同进程已应用快照；不为子任务另发 Host RPC，也不在 ModelFactory 偷换模型。
          resolveEffectiveModelSelection:
            createProtocolEffectiveModelSelectionResolver(modelSelectionFacade),
          otelObserver: otel, // OpenZWork(OZ-F018)
          env: {
            ...runtimeEnv,
            ...appOptions.env,
          },
          ...(nodeReplBrowserBroker ? { nodeReplBrowserBroker } : {}),
          ...(mcpConnectionPool
            ? {
                mcpPortFactory: () =>
                  mcpConnectionPool!.acquireLease({
                    leaseId: appOptions.sessionId,
                    sessionId: appOptions.sessionId,
                  }),
              }
            : {}),
          mcpToolCatalogPort,
          mcpConfigSourceRegistry,
          skillCatalogSourceRegistry,
          // 桌面交互入口：首个请求不等全部 MCP server，自动任务轮次仍由 runtime 改为等待。
          mcpStartupPolicy: "background",
          onToolExecResource: (params) =>
            connection.send({ method: zcodeProtocolNotifications.toolExecResource, params }),

        }),
      pluginPreparation,
      pluginDiscovery,
      cwd: options.cwd,
      env: options.env,
      loggerFactory,
      mcpPort,
      mcpTelemetry: mcpTelemetryTracker,
      sessionStore,
      sessionDataFiles: createNodeSessionDataFiles({
        cliStorageRoot: protocolCliStorageRoot,
        // 与会话运行时的记忆解析同一函数，删除的正是 CLI 读写的那个目录。
        memoryRoot: ({ workspacePath, workspaceIdentity }) =>
          getProjectMemoryRoot(protocolCliStorageRoot, workspacePath, workspaceIdentity),
      }),

      refreshProviderRegistry: async (reason) => {
        await activeProviderRegistryRuntime.runtime.registryService.refresh(reason);
      },
      version: options.version,
    }));
    if (configResult.config.features.mcp !== false) {
      nodeReplBrowserBroker = createNodeReplBrowserBroker({
        browserControlPort: server.browserControlPort,
        logger,
        platform: process.platform,
      });
      const broker = nodeReplBrowserBroker;
      await acquireProtocolStartupResource({
        signal: options.lifecycle?.signal,
        logger,
        create: () => broker.ready,
      });
    }
    const connection = new ZCodeProtocolNdjsonConnection({
      signal: options.lifecycle?.signal,
      clearPostResponseMessages: () => server.clearPostResponseMessages(),
      handleMessage: (message) => server.handleMessage(message),
      input,
      logger,
      onTransportClosed: (error) => server.disconnectClient(error),
      output,
      takePostResponseBatch: (requestId) => server.takePostResponseBatch(requestId),
    });
    // server 已就绪且连接建立，凭据 cipher 桥从此可向 Host 发单次加解密请求。
    cipherRequestContext = server.credentialCipherRequestContext;
    elicitationServer = server;
    server.setNotificationSink((notification) => connection.send(notification));
    connection.start();
    // OpenZWork（v3.18.1 同步）：本地内存诊断+会话清理节拍（上游原位恢复，无遥测上传）。
    processResourceSampler = startProtocolResourceSampler(
      server,
      (message) => connection.send(message),
      logger,
    );
    startupTimer.complete("ZCode Protocol agent startup completed", {
      event: "zcode_protocol.startup.completed",
      stage: "total",
    });
    scheduleStartupLogRetentionCleanup(loggerFactory, logger);
    await connection.waitForClose();
  } catch (error) {
    options.lifecycle?.requestShutdown(
      error instanceof Error ? error : new Error("Protocol runtime failed", { cause: error }),
    );
    startupTimer.fail("ZCode Protocol agent startup failed", error, {
      event: "zcode_protocol.startup.failed",
      stage: "total",
    });
    throw error;
  } finally {
    // SSE 端点）；该域已净化，端点未创建，直接进入通用清理。

    credentialCipherBridge?.dispose();
    options.lifecycle?.requestShutdown();
    await cleanupProtocolRuntime({
      logger,
      deadlineAt: options.lifecycle?.deadlineAt,
      server: serverForCleanup,
      otel, // OpenZWork(OZ-F018)
      pluginPreparation: {
        dispose: async () => {
          pluginDiscovery?.dispose();
          await pluginPreparation.dispose();
          await pluginPrewarm;
        },
      },
      processResourceSampler,
      nodeReplBrowserBroker,
      mcpPort,
      mcpConnectionPool,
      sessionStore,
      providerRegistryRuntime,
    });
    // 会话关闭步骤有时限，未关完的会话不会释放配置 view；在清理之后强制关闭，watcher 句柄不阻止进程退出。
    mcpConfigSourceRegistry?.close();
    skillCatalogSourceRegistry?.close();
    await releaseDataRoot?.();
    logger.info("ZCode Protocol agent shutdown completed", {
      ...traceContextToLogContext(traceContext),
      event: "zcode_protocol.shutdown.completed",
      module: "bootstrap.zcode_protocol",
      status: "completed",
    });
  }
}

function resolveProtocolRuntimeSurface(
  env: NodeJS.ProcessEnv,
): "desktop_local_host" | "remote_workspace_host" {
  // Bug 根因：入口曾无条件覆盖 Host 注入值，远程 SSH/WSL/容器 Trace 被归入本地 Desktop。
  return env.ZCODE_TELEMETRY_RUNTIME_SURFACE?.trim() === "remote_workspace_host"
    ? "remote_workspace_host"
    : "desktop_local_host";
}

/** 内置 CLI 的凭据加解密只委托已连接 Host，禁止失败后改为本机系统库读取。 */
function createProtocolCredentialCipher(
  resolveContext: () =>
    | Pick<import("./zcode-protocol/server-types.js").ZCodeProtocolAgentServerContext, "requestClient">
    | undefined,
) {
  const bridge = createCredentialCipherBridge((request) => {
    const context = resolveContext();
    if (!context) throw new Error("Credential cipher host is unavailable");
    void context
      .requestClient(
        zcodeProtocolMethods.interactionRequestCredentialCipher,
        request,
        credentialCipherReplySchema,
        {},
      )
      .then(
        (reply) => bridge.receive(reply),
        () =>
          bridge.receive({
            requestId: request.requestId,
            result: {
              ok: false,
              error: {
                code: "CREDENTIAL_SECURE_STORAGE_UNAVAILABLE",
                message: "Credential cipher host is unavailable",
              },
            },
          }),
      );
  });
  return bridge;
}
