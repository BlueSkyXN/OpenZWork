import { IGenUiService } from "@zcode/services";
import { ProxyChannel, type IChannelClient } from "@zcode/rpc";
import {
  IFileService,
  IMediaPreviewService,
  IGitService,
  IGitCheckpointService,
  ISystemService,
  ITerminalService,
  ISettingService,
  ICredentialService,
  IBroadcastService,
  IZCodeTaskService,
  IZCodeAgentService,
  IZCodeSessionService,
  IProjectService,
  IManagedWorktreeInventoryService,
  IManagedWorktreeService,
  ITaskGroupService,
  IRemoteProjectService,
  IBotsService,
  IFileWatcherService,
  IModelSelectionService,
  IProviderSettingsService,
  IProviderProvisioningTargetService,
  ISourceServerWorkspaceService,
  ISourceServerManagementService,
  // OpenZWork(OZ-F014): 本机桌面 attachment 的配置包描述符。
  IConfigPackageService,
  IEnterpriseSyncService, // OpenZWork(OZ-F017)
  IOtelExportService, // OpenZWork(OZ-F018)
  // OpenZWork：data-sync 域保留（本机→远端设备推送）；usage-stats/coding-plan/client-config/
  // 客户端场景/云内容/营销触达/闲时任务/加速卡属官方净化域，不接入。
  IDeviceSyncStateService,
  IProviderProvisioningStatusService,
  IExtensionsService,
  IExtensionViewsService,
  IExtensionGrantsService,
  ISkillsService,
  ISkillSyncService,
  IUserConfigSyncService,
  IMcpSyncService,
  IPluginUiAppToolsService,
  IPluginUiSamplingService,
  IPluginUiBridgeService,
  IPluginSyncService,
  IPluginsService,
  IPluginManagementService,
  ISubagentsService,
  ICommandsService,
  IHooksService,
  IMemoryService,
  IOutputStyleService,
  ISettingsSyncService,
  IPromptAttachmentTransferService,
  IWindowControllerService,
  IAppUsageService,
  IZbotService,
  IZbotGrantService, // OpenZWork(OZ-F015)
  IZbotCompanionService, // OpenZWork(OZ-F015)
  IWindowProjectService,
  IWindowRemoteProjectService,
  IWindowProjectChangesService,
  type WindowProjectDirectoryServices,
  type IServiceAccessor,
} from "@zcode/services";

/**
 * RemoteServiceAccess — 通过 ChannelClient 自动创建类型安全的服务代理
 *
 * 新增服务只需在此添加一个 getter。
 */
export class RemoteServiceAccess implements IServiceAccessor {
  readonly windowProjectDirectory?: WindowProjectDirectoryServices;
  readonly fileService: IFileService;
  readonly mediaPreviewService: IMediaPreviewService;
  readonly gitService: IGitService;
  readonly gitCheckpointService: IGitCheckpointService;
  readonly systemService: ISystemService;
  readonly terminalService: ITerminalService;
  readonly settingService: ISettingService;
  readonly credentialService: ICredentialService;
  readonly broadcastService: IBroadcastService;
  readonly zcodeTaskService: IZCodeTaskService;
  readonly windowControllerService: IWindowControllerService;
  readonly zcodeAgentService: IZCodeAgentService;
  readonly zcodeSessionService: IZCodeSessionService;
  readonly taskGroupService: ITaskGroupService;
  readonly projectService: IProjectService;
  readonly managedWorktreeService?: IManagedWorktreeService;
  readonly managedWorktreeInventoryService?: IManagedWorktreeInventoryService;
  readonly remoteProjectService: IRemoteProjectService;
  readonly botsService: IBotsService;
  readonly fileWatcherService: IFileWatcherService;
  readonly providerSettingsService: IProviderSettingsService;
  readonly modelSelectionService: IModelSelectionService;
  /** Host-only target proxy；不属于 IServiceAccessor，避免向 Renderer 暴露 Secret 写入接口。 */
  readonly providerProvisioningTargetService!: IProviderProvisioningTargetService;
  readonly sourceServerWorkspaceService: ISourceServerWorkspaceService;
  readonly sourceServerManagementService?: ISourceServerManagementService;
  readonly configPackageService?: IConfigPackageService;
  readonly enterpriseSyncService?: IEnterpriseSyncService; // OpenZWork(OZ-F017)
  readonly otelExportService?: IOtelExportService; // OpenZWork(OZ-F018)
  // OpenZWork：数据同步页两个 Host-only 服务（同属 data-sync 保留域）；其余官方服务不接入。
  /** 仅 desktop base attachment 注册：数据同步页的设备同步状态。 */
  readonly deviceSyncStateService?: IDeviceSyncStateService;
  readonly providerProvisioningStatusService?: IProviderProvisioningStatusService;
  /** 仅 desktop base attachment 注册：扩展（docs/plugins/extension-host.md）。 */
  readonly extensionsService?: IExtensionsService;
  readonly extensionViewsService?: IExtensionViewsService;
  readonly extensionGrantsService?: IExtensionGrantsService;
  readonly skillsService: ISkillsService;
  readonly skillSyncService: ISkillSyncService;
  readonly mcpSyncService: IMcpSyncService;
  readonly genUiService: IGenUiService;
  readonly pluginUiBridgeService: IPluginUiBridgeService;
  readonly pluginUiSamplingService: IPluginUiSamplingService;
  readonly pluginUiAppToolsService: IPluginUiAppToolsService;
  readonly pluginSyncService: IPluginSyncService;
  readonly userConfigSyncService: IUserConfigSyncService;
  readonly pluginsService: IPluginsService;
  readonly pluginManagementService: IPluginManagementService;
  readonly subagentsService: ISubagentsService;
  readonly commandsService: ICommandsService;
  readonly hooksService: IHooksService;
  readonly memoryService: IMemoryService;
  readonly outputStyleService: IOutputStyleService;
  readonly settingsSyncService: ISettingsSyncService;
  readonly promptAttachmentTransferService: IPromptAttachmentTransferService;
  readonly appUsageService: IAppUsageService;
  readonly zbotService: IZbotService; // OpenZWork(OZ-F015)
  readonly zbotGrantService: IZbotGrantService; // OpenZWork(OZ-F015)
  readonly zbotCompanionService: IZbotCompanionService; // OpenZWork(OZ-F015)

  constructor(
    channelClient: IChannelClient,
    options: {
      sourceServerManagementService?: boolean;
      deviceSyncStateService?: boolean;
      otelManagement?: boolean; // OpenZWork(OZ-F018)
      extensionsService?: boolean;
      managedWorktreeService?: boolean;
      managedWorktreeInventoryService?: boolean;
      windowProjectDirectory?: boolean;
    } = {},
  ) {
    // 远端工作区的 project 必须保留 Source 语义；只有显式能力才创建完整窗口目录组。
    if (options.windowProjectDirectory) {
      this.windowProjectDirectory = {
        projectService: ProxyChannel.toService(
          channelClient.getChannel(IWindowProjectService.channelName),
        ),
        remoteProjectService: ProxyChannel.toService(
          channelClient.getChannel(IWindowRemoteProjectService.channelName),
        ),
        changesService: ProxyChannel.toService(
          channelClient.getChannel(IWindowProjectChangesService.channelName),
        ),
      };
    }
    this.fileService = ProxyChannel.toService<IFileService>(
      channelClient.getChannel(IFileService.channelName),
    );
    // Host 已注册 media-preview channel，但遗漏 renderer proxy 时，PreviewPane
    // 会静默回退到 8 MiB 的 file.readMediaPreview，导致大 MP4 无法打开。
    this.mediaPreviewService = ProxyChannel.toService<IMediaPreviewService>(
      channelClient.getChannel(IMediaPreviewService.channelName),
    );
    this.gitService = ProxyChannel.toService<IGitService>(
      channelClient.getChannel(IGitService.channelName),
    );
    this.gitCheckpointService = ProxyChannel.toService<IGitCheckpointService>(
      channelClient.getChannel(IGitCheckpointService.channelName),
    );
    this.systemService = ProxyChannel.toService<ISystemService>(
      channelClient.getChannel(ISystemService.channelName),
    );
    this.terminalService = ProxyChannel.toService<ITerminalService>(
      channelClient.getChannel(ITerminalService.channelName),
    );
    this.settingService = ProxyChannel.toService<ISettingService>(
      channelClient.getChannel(ISettingService.channelName),
    );
    this.credentialService = ProxyChannel.toService<ICredentialService>(
      channelClient.getChannel(ICredentialService.channelName),
    );
    this.broadcastService = ProxyChannel.toService<IBroadcastService>(
      channelClient.getChannel(IBroadcastService.channelName),
    );
    this.zcodeTaskService = ProxyChannel.toService<IZCodeTaskService>(
      channelClient.getChannel(IZCodeTaskService.channelName),
    );
    this.windowControllerService = ProxyChannel.toService<IWindowControllerService>(
      channelClient.getChannel(IWindowControllerService.channelName),
    );
    this.zcodeAgentService = ProxyChannel.toService<IZCodeAgentService>(
      channelClient.getChannel(IZCodeAgentService.channelName),
    );
    this.appUsageService = ProxyChannel.toService<IAppUsageService>(
      channelClient.getChannel(IAppUsageService.channelName),
    );
    this.zbotService = ProxyChannel.toService<IZbotService>(channelClient.getChannel(IZbotService.channelName)); // OpenZWork(OZ-F015)
    this.zbotGrantService = ProxyChannel.toService<IZbotGrantService>(channelClient.getChannel(IZbotGrantService.channelName)); // OpenZWork(OZ-F015)
    this.zbotCompanionService = ProxyChannel.toService<IZbotCompanionService>(channelClient.getChannel(IZbotCompanionService.channelName)); // OpenZWork(OZ-F015)
    this.remoteProjectService = ProxyChannel.toService<IRemoteProjectService>(
      channelClient.getChannel(IRemoteProjectService.channelName),
    );
    this.taskGroupService = ProxyChannel.toService<ITaskGroupService>(
      channelClient.getChannel(ITaskGroupService.channelName),
    );
    this.projectService = ProxyChannel.toService<IProjectService>(
      channelClient.getChannel(IProjectService.channelName),
    );
    // 代理对象不能证明远端注册了频道；只在桌面 base 明确提供能力时创建，避免远程/手机误订阅。
    this.managedWorktreeService = options.managedWorktreeService
      ? ProxyChannel.toService<IManagedWorktreeService>(
          channelClient.getChannel(IManagedWorktreeService.channelName),
        )
      : undefined;
    // 设备级管理（设置页 Worktrees）：本机 base 与声明了能力的远端 source-settings 才创建。
    this.managedWorktreeInventoryService = options.managedWorktreeInventoryService
      ? ProxyChannel.toService<IManagedWorktreeInventoryService>(
          channelClient.getChannel(IManagedWorktreeInventoryService.channelName),
        )
      : undefined;
    this.zcodeSessionService = ProxyChannel.toService<IZCodeSessionService>(
      channelClient.getChannel(IZCodeSessionService.channelName),
    );
    this.botsService = ProxyChannel.toService<IBotsService>(
      channelClient.getChannel(IBotsService.channelName),
    );
    this.fileWatcherService = ProxyChannel.toService<IFileWatcherService>(
      channelClient.getChannel(IFileWatcherService.channelName),
    );
    this.providerSettingsService = ProxyChannel.toService<IProviderSettingsService>(
      channelClient.getChannel(IProviderSettingsService.channelName),
    );
    this.modelSelectionService = ProxyChannel.toService<IModelSelectionService>(
      channelClient.getChannel(IModelSelectionService.channelName),
    );
    Object.defineProperty(this, "providerProvisioningTargetService", {
      value: ProxyChannel.toService<IProviderProvisioningTargetService>(
        channelClient.getChannel(IProviderProvisioningTargetService.channelName),
      ),
      enumerable: false,
    });
    this.sourceServerWorkspaceService = ProxyChannel.toService<ISourceServerWorkspaceService>(
      channelClient.getChannel(ISourceServerWorkspaceService.channelName),
    );
    // Bug 原因：ProxyChannel 是惰性的，无论服务端是否注册 channel 都能构造出“看似存在”
    // 的对象，optional 合同因此在首次调用时才失败。scope 创建时必须显式声明能力。
    this.sourceServerManagementService = options.sourceServerManagementService
      ? ProxyChannel.toService<ISourceServerManagementService>(
          channelClient.getChannel(ISourceServerManagementService.channelName),
        )
      : undefined;
    // OpenZWork(OZ-F017): 本机管理入口与设备同步使用同一连接范围。
    this.enterpriseSyncService = options.deviceSyncStateService
      ? ProxyChannel.toService<IEnterpriseSyncService>(channelClient.getChannel(IEnterpriseSyncService.channelName))
      : undefined;
    // OpenZWork(OZ-F018): 桌面基础连接与普通 Web 提供；远控和远程项目不创建空代理。
    this.otelExportService = options.deviceSyncStateService || options.otelManagement
      ? ProxyChannel.toService<IOtelExportService>(channelClient.getChannel(IOtelExportService.channelName))
      : undefined;
    // OpenZWork(OZ-F014): 只有本机 base 连接持有此代理。
    this.configPackageService = options.deviceSyncStateService
      ? ProxyChannel.toService<IConfigPackageService>(
          channelClient.getChannel(IConfigPackageService.channelName),
        )
      : undefined;
    // OpenZWork：数据同步页服务与设备同步状态共用开关（只在桌面 base 连接打开）。
    this.deviceSyncStateService = options.deviceSyncStateService
      ? ProxyChannel.toService<IDeviceSyncStateService>(
          channelClient.getChannel(IDeviceSyncStateService.channelName),
        )
      : undefined;
    // 与设备同步状态同属数据同步页的本机 Host 服务：同一开关（只在桌面 base 连接打开）。
    this.extensionsService = options.extensionsService
      ? ProxyChannel.toService<IExtensionsService>(
          channelClient.getChannel(IExtensionsService.channelName),
        )
      : undefined;
    // 扩展视图门面与扩展门面同一开关：同一个 Window Host 服务，只是另一个频道（§8）。
    this.extensionViewsService = options.extensionsService
      ? ProxyChannel.toService<IExtensionViewsService>(
          channelClient.getChannel(IExtensionViewsService.channelName),
        )
      : undefined;
    // 扩展授权门面与扩展门面同一开关（§17.7）：只在桌面 base 连接打开，不进手机白名单。
    this.extensionGrantsService = options.extensionsService
      ? ProxyChannel.toService<IExtensionGrantsService>(
          channelClient.getChannel(IExtensionGrantsService.channelName),
        )
      : undefined;
    this.providerProvisioningStatusService = options.deviceSyncStateService
      ? ProxyChannel.toService<IProviderProvisioningStatusService>(
          channelClient.getChannel(IProviderProvisioningStatusService.channelName),
        )
      : undefined;
    this.skillsService = ProxyChannel.toService<ISkillsService>(
      channelClient.getChannel(ISkillsService.channelName),
    );
    this.skillSyncService = ProxyChannel.toService<ISkillSyncService>(
      channelClient.getChannel(ISkillSyncService.channelName),
    );
    this.mcpSyncService = ProxyChannel.toService<IMcpSyncService>(
      channelClient.getChannel(IMcpSyncService.channelName),
    );
    this.genUiService = ProxyChannel.toService<IGenUiService>(
      channelClient.getChannel(IGenUiService.channelName),
    );
    this.pluginUiBridgeService = ProxyChannel.toService<IPluginUiBridgeService>(
      channelClient.getChannel(IPluginUiBridgeService.channelName),
    );
    this.pluginUiSamplingService = ProxyChannel.toService<IPluginUiSamplingService>(
      channelClient.getChannel(IPluginUiSamplingService.channelName),
    );
    this.pluginUiAppToolsService = ProxyChannel.toService<IPluginUiAppToolsService>(
      channelClient.getChannel(IPluginUiAppToolsService.channelName),
    );
    this.pluginSyncService = ProxyChannel.toService<IPluginSyncService>(
      channelClient.getChannel(IPluginSyncService.channelName),
    );
    this.userConfigSyncService = ProxyChannel.toService<IUserConfigSyncService>(
      channelClient.getChannel(IUserConfigSyncService.channelName),
    );
    this.pluginsService = ProxyChannel.toService<IPluginsService>(
      channelClient.getChannel(IPluginsService.channelName),
    );
    this.pluginManagementService = ProxyChannel.toService<IPluginManagementService>(
      channelClient.getChannel(IPluginManagementService.channelName),
    );
    this.subagentsService = ProxyChannel.toService<ISubagentsService>(
      channelClient.getChannel(ISubagentsService.channelName),
    );
    this.commandsService = ProxyChannel.toService<ICommandsService>(
      channelClient.getChannel(ICommandsService.channelName),
    );
    this.hooksService = ProxyChannel.toService<IHooksService>(
      channelClient.getChannel(IHooksService.channelName),
    );
    this.memoryService = ProxyChannel.toService<IMemoryService>(
      channelClient.getChannel(IMemoryService.channelName),
    );
    this.outputStyleService = ProxyChannel.toService<IOutputStyleService>(
      channelClient.getChannel(IOutputStyleService.channelName),
    );
    this.settingsSyncService = ProxyChannel.toService<ISettingsSyncService>(
      channelClient.getChannel(ISettingsSyncService.channelName),
    );
    this.promptAttachmentTransferService = ProxyChannel.toService<IPromptAttachmentTransferService>(
      channelClient.getChannel(IPromptAttachmentTransferService.channelName),
    );
  }
}
