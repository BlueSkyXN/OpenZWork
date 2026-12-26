import { ProxyChannel, type IChannelServer } from "@zcode/rpc";
import { ServiceChannels } from "@zcode/shared"; // OpenZWork(OZ-F017)
import type { ServiceDescriptor } from "./descriptors.js";
import { ICredentialService, scopeCredentialServiceForRpc } from "./credential/credential.js";
import { IEnterpriseSyncService } from "./enterprise-sync/index.js"; // OpenZWork(OZ-F017)
import { IZbotGrantService } from "./zbot-openzwork/contract.js"; // OpenZWork(OZ-F015)

export interface ServiceExposurePolicy {
  readonly otelManagement?: boolean; // OpenZWork(OZ-F018): 远控和远端工作区默认不发布。
  readonly enterpriseManagement?: "local-desktop"; // OpenZWork(OZ-F017)
  readonly zbotGrantManagement?: "local-desktop"; // OpenZWork(OZ-F015)
  readonly allowedChannels?: ReadonlySet<string>;
  /** 仅本机 Desktop MessagePort 的发布点可显式开启；网络/远端发布默认拒绝。 */
  readonly credentialStoreRecovery?: "local-desktop";
}

/**
 * ServiceCollection — 服务注册中心
 *
 * 服务端用来注册服务实例，并自动暴露到 ChannelServer。
 */
export class ServiceCollection {
  private readonly _services = new Map<string, unknown>();

  register<T>(descriptor: ServiceDescriptor<T>, instance: T): this {
    this._services.set(descriptor.channelName, instance);
    return this;
  }

  get<T>(descriptor: ServiceDescriptor<T>): T {
    const instance = this._services.get(descriptor.channelName);
    if (!instance) {
      throw new Error(`Service not registered: ${descriptor.channelName}`);
    }
    return instance as T;
  }

  getOptional<T>(descriptor: ServiceDescriptor<T>): T | undefined {
    return this._services.get(descriptor.channelName) as T | undefined;
  }

  /** 将所有已注册的服务自动暴露为 channel */
  exposeOnChannelServer(
    server: IChannelServer,
    overrides: ReadonlyMap<string, unknown> = new Map(),
    exposurePolicy?: ServiceExposurePolicy,
  ): void {
    for (const [channelName, instance] of this._services) {
      if (channelName === ServiceChannels.OtelExport && !exposurePolicy?.otelManagement) continue; // OpenZWork(OZ-F018)
      if (channelName === IEnterpriseSyncService.channelName && exposurePolicy?.enterpriseManagement !== "local-desktop") continue; // OpenZWork(OZ-F017)
      if (channelName === IZbotGrantService.channelName && exposurePolicy?.zbotGrantManagement !== "local-desktop") continue; // OpenZWork(OZ-F015)
      if (exposurePolicy?.allowedChannels && !exposurePolicy.allowedChannels.has(channelName))
        continue;
      const selected = overrides.get(channelName) ?? instance;
      const exposed =
        channelName === ICredentialService.channelName
          ? scopeCredentialServiceForRpc(
              selected as ICredentialService,
              exposurePolicy?.credentialStoreRecovery === "local-desktop",
            )
          // OpenZWork(OZ-F017): 手机会使用普通模型设置，不能借用该通道修改本机企业凭据。
          : channelName === ServiceChannels.ProviderSettings && exposurePolicy?.enterpriseManagement !== "local-desktop"
            ? new Proxy(selected as object, { get: (target, key) => key === "setEnterpriseProviderCredential" ? undefined : Reflect.get(target, key) })
            : selected;
      server.registerChannel(
        channelName,
        ProxyChannel.fromService(exposed as Record<string, unknown>),
      );
    }
  }
}
