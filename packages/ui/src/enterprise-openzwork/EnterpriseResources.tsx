import { useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink, KeyRound } from "lucide-react";
import {
  enterpriseResourceKinds,
  type EnterpriseProvider,
  type EnterpriseResourceKind,
} from "@zcode/shared/enterprise-protocol";
import type { ProviderSettingsProviderView } from "@zcode/provider";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useProviderSettingsServiceView } from "@/hooks/useProviderSettingsView.js";
import type { ActionProps, Current, EnterpriseSyncState, Operation } from "./contract.js";
import { errorText, useEnterpriseMessage } from "./useEnterpriseSync.js";
import { availableUpdates, isUpdateChannel, otherProductDownloads } from "./updates.js";

type SectionProps = ActionProps & { current: Current; state: EnterpriseSyncState };
function Row({
  title,
  detail,
  children,
}: {
  title: string;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t border-border px-4 py-3">
      <div className="min-w-0 flex-1 basis-44">
        <div className="font-medium [overflow-wrap:anywhere]">{title}</div>
        {detail && (
          <div className="mt-1 text-ui-sm text-foreground-subtle [overflow-wrap:anywhere]">
            {detail}
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

function ProviderRows({
  providers,
  run,
  busy,
}: {
  providers: EnterpriseProvider[];
  run: Operation;
  busy: boolean;
}) {
  const { providerSettingsService } = useServices();
  const read = useProviderSettingsServiceView(providerSettingsService);
  const view = read.state.status === "ready" ? read.state.view : undefined;
  return providers.map((provider) => {
    const match = view?.providers.find(
      (item) =>
        item.enterprise?.id === provider.id &&
        item.effectiveConfig.api?.baseUrl === provider.api.baseUrl &&
        item.effectiveConfig.api?.type === provider.api.type,
    );
    // 失去写入能力时卸载旧表单并丢弃密钥。普通版本变化仍由表单按打开时的版本处理。
    const writable =
      provider.enabled !== false &&
      provider.credentialMode !== "none" &&
      match?.enterprise?.credentialWritable;
    return (
      <ProviderRow
        key={JSON.stringify([provider.id, provider.api, writable])}
        provider={provider}
        match={match}
        read={read}
        run={run}
        busy={busy}
      />
    );
  });
}

function ProviderRow({
  provider,
  match,
  read,
  run,
  busy,
}: {
  provider: EnterpriseProvider;
  match: ProviderSettingsProviderView | undefined;
  read: ReturnType<typeof useProviderSettingsServiceView>;
  run: Operation;
  busy: boolean;
}) {
  const t = useEnterpriseMessage();
  // 后台通知会更新列表。编辑开始后必须保留当时的来源与版本，不能把旧输入提交到新视图。
  const [editing, setEditing] = useState<{ providerId: string; revision: number } | "stale">();
  const [key, setKey] = useState("");
  const { providerSettingsService } = useServices();
  const view = read.state.status === "ready" ? read.state.view : undefined;
  const unavailable = match && !match.enterprise?.credentialWritable;
  const ready = match?.enterprise?.credentialConfigured;
  function stale(): never {
    setEditing("stale");
    throw new Error("enterprise.stale");
  }
  const save = async (value: string | null) => {
    if (!editing || editing === "stale") return;
    const done = await run(async () => {
      if (editing.providerId !== match?.providerId || editing.revision !== view?.revision) stale();
      try {
        read.commit(
          await providerSettingsService.setEnterpriseProviderCredential(
            editing.providerId,
            value,
            editing.revision,
          ),
        );
      } catch (error) {
        // 另一窗口可能已写入，但更新通知还没到。Host 在锁内拒绝时也要让用户重新确认。
        if (error instanceof Error && "code" in error && error.code === "enterprise.stale") stale();
        throw error;
      }
    }, "saved");
    setKey("");
    if (done) setEditing(undefined);
  };
  return (
    <Row
      title={provider.name}
      detail={
        <>
          <div className="font-mono">{provider.api.baseUrl}</div>
          <div>{provider.models.map((m) => m.name).join(" · ")}</div>
          {unavailable && provider.enabled !== false && provider.credentialMode !== "none" && (
            <div role="alert" className="text-destructive">
              {t("error.credentials")}
            </div>
          )}
        </>
      }
    >
      {provider.enabled === false ? (
        <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
          {t("disabled")}
        </span>
      ) : provider.credentialMode === "none" ? (
        <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
          {t("noKey")}
        </span>
      ) : unavailable || editing === "stale" ? (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              read.commit(await providerSettingsService.refresh("enterprise-credential"));
              setEditing(undefined);
            })
          }
        >
          {t("reloadProvider")}
        </Button>
      ) : editing ? (
        <form
          className="flex w-full flex-wrap gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (key.trim()) void save(key.trim());
          }}
        >
          <Input
            type="password"
            className="min-w-0 flex-1 basis-40 font-mono"
            name="enterprise-model"
            autoComplete="new-password"
            placeholder={t("modelKey")}
            aria-label={t("modelKey")}
            value={key}
            disabled={busy}
            onChange={(e) => setKey(e.target.value)}
          />
          <Button type="submit" disabled={!key.trim() || busy || !match}>
            {t("save")}
          </Button>
          {ready && (
            <Button type="button" variant="outline" disabled={busy} onClick={() => void save(null)}>
              {t("removeKey")}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setKey("");
              setEditing(undefined);
            }}
          >
            {t("cancel")}
          </Button>
        </form>
      ) : (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (match && view)
              setEditing({ providerId: match.providerId, revision: view.revision });
            else read.reload();
          }}
        >
          <KeyRound aria-hidden="true" />
          {t(!match ? "reloadProvider" : ready ? "editKey" : "addKey")}
        </Button>
      )}
    </Row>
  );
}

function PluginAction({
  name,
  source,
  version,
  run,
  busy,
  plugin,
}: {
  name: string;
  source?: string;
  version?: string;
  run: Operation;
  busy: boolean;
  plugin?: boolean;
}) {
  const t = useEnterpriseMessage();
  const [confirm, setConfirm] = useState(false);
  const { pluginManagementService: management, fileService } = useServices();
  if (!source) return <span className="text-ui-sm text-destructive">{t("missingSource")}</span>;
  const apply = async () => {
    if (!confirm) {
      setConfirm(true);
      return;
    }
    setConfirm(false);
    await run(
      async () => {
        const { path: workspacePath } = await fileService.ensureConversationWorkspace();
        const added = await management.addPluginMarketplace({ workspacePath, source });
        if (!added.marketplace?.id) throw new Error("enterprise.invalid");
        if (!plugin) return;
        const marketplace = added.marketplace.id;
        await management.updatePluginMarketplace({ workspacePath, marketplace });
        const result = await management.installPlugin({
          workspacePath,
          marketplace,
          pluginName: name,
          scope: "user",
          ...(version ? { expectedVersion: version } : {}),
        });
        const installed = result.installedPlugins.find((p) => p.id === name + "@" + marketplace);
        if (!installed || (version && installed.version !== version))
          throw new Error("enterprise.invalid");
      },
      plugin ? "pluginAdded" : "marketAdded",
    );
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      {confirm && (
        <Button variant="ghost" disabled={busy} onClick={() => setConfirm(false)}>
          {t("cancel")}
        </Button>
      )}
      <Button
        disabled={busy}
        variant={confirm ? "default" : "outline"}
        onClick={() => void apply()}
      >
        {t(confirm ? "confirm" : plugin ? "install" : "addSource")}
      </Button>
    </div>
  );
}

const productNames = new Map([
  ["desktop", "OpenZWork"],
  ["cli", "OpenZWork CLI"],
  ["server", "OpenZWork Server"],
]);

function Items({
  category,
  state,
  current,
  service,
  busy,
  run,
}: SectionProps & { category: EnterpriseResourceKind }) {
  const t = useEnterpriseMessage();
  const platform = usePlatform();
  const resources = current.resources;
  switch (category) {
    case "providers":
      return resources.providers?.items.length ? (
        <ProviderRows providers={resources.providers.items} run={run} busy={busy} />
      ) : null;
    case "skills":
      return resources.skills?.items.map((item) => (
        <Row
          key={item.id}
          title={item.name + " · " + item.version}
          detail={
            <>
              {item.description}
              {item.dependencies?.length ? (
                <div>{t("dependencies", { list: item.dependencies.join(", ") })}</div>
              ) : null}
            </>
          }
        >
          {item.enabled === false ? (
            <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
              {t("disabled")}
            </span>
          ) : current.installedSkills.includes(item.id) ? (
            <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
              {t("installed")}
            </span>
          ) : (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void run(() => service.install("skills", item.id, current.generation), "installed")
              }
            >
              {t("install")}
            </Button>
          )}
        </Row>
      ));
    case "mcp":
      return resources.mcp?.items.map((item) => {
        const active = current.enabledMcpIds.includes(item.id);
        return (
          <Row
            key={item.id}
            title={item.name}
            detail={
              <span className="font-mono">
                {item.type === "stdio" ? [item.command, ...(item.args ?? [])].join(" ") : item.url}
              </span>
            }
          >
            {item.type === "stdio" ? (
              <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
                {t("manual")}
              </span>
            ) : item.enabled === false ? (
              <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
                {t("disabled")}
              </span>
            ) : (
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(() =>
                    service.setMcpEnabled(item.id, !active, {
                      connectionId: current.connectionId,
                      type: item.type,
                      url: item.url,
                      source: state.url ?? "",
                    }),
                  )
                }
              >
                {t(active ? "disable" : "enable")}
              </Button>
            )}
          </Row>
        );
      });
    case "marketplaces":
      return resources.marketplaces?.items.map((item) => (
        <Row
          key={item.id}
          title={item.name}
          detail={<span className="font-mono">{item.source}</span>}
        >
          <PluginAction
            key={item.source}
            source={item.source}
            name={item.name}
            run={run}
            busy={busy}
          />
        </Row>
      ));
    case "plugins":
      return resources.plugins?.items.map((item) => {
        const source = resources.marketplaces?.items.find(
          (m) => m.id === item.marketplaceId,
        )?.source;
        return (
          <Row
            key={item.id}
            title={[item.name, item.version].filter(Boolean).join(" · ")}
            detail={source ? <span className="font-mono">{source}</span> : undefined}
          >
            <PluginAction
              key={JSON.stringify([source, item.name, item.version])}
              plugin
              source={source}
              version={item.version}
              name={item.name}
              run={run}
              busy={busy}
            />
          </Row>
        );
      });
    case "commands":
    case "prompts":
    case "agents":
      return resources[category]?.items.map((item) => {
        const active = (
          category === "agents" ? current.enabledAgentIds : current.enabledCommandIds
        ).includes(item.id);
        return (
          <div key={item.id} className="border-t border-border px-4 py-3">
            <details className="group/item">
              <summary className="flex cursor-pointer list-none items-center gap-2 break-words font-medium [&::-webkit-details-marker]:hidden">
                <ChevronRight
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-foreground-subtle transition-transform group-open/item:rotate-90"
                />
                <span className="min-w-0 break-words">{item.name}</span>
              </summary>
              {item.description && (
                <div className="mt-1 pl-5.5 text-ui-sm text-foreground-subtle">
                  {item.description}
                </div>
              )}
              <pre className="my-3 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface p-3 font-mono text-ui-sm">
                {item.content}
              </pre>
              <div className="flex flex-wrap gap-2">
                {category !== "prompts" && (
                  <Button
                    disabled={busy}
                    variant="outline"
                    onClick={() =>
                      void run(() =>
                        service.setTextResourceEnabled(category, item.id, !active, {
                          ...item,
                          connectionId: current.connectionId,
                          source: state.url ?? "",
                        }),
                      )
                    }
                  >
                    {t(active ? "disable" : "enable")}
                  </Button>
                )}
                <Button
                  disabled={busy}
                  variant="ghost"
                  onClick={() =>
                    void run(() => navigator.clipboard.writeText(item.content), "copied")
                  }
                >
                  {t("copy")}
                </Button>
              </div>
            </details>
          </div>
        );
      });
    case "updates": {
      const desktop = availableUpdates(state, resources);
      const downloads = otherProductDownloads(state, resources);
      const renderPackage = (item: (typeof desktop)[number]) => {
        const product = productNames.get(item.product) ?? item.product;
        return (
          <Row
            key={item.id}
            title={product + " · " + item.version}
            detail={
              <>
                {item.releaseNotes}
                <div className="font-mono">{new URL(item.downloadUrl).host}</div>
              </>
            }
          >
            <Button variant="outline" onClick={() => platform.openExternal(item.downloadUrl)}>
              {t("download")}
              <ExternalLink aria-hidden="true" />
            </Button>
          </Row>
        );
      };
      return (
        <>
          <h4 className="border-t border-border bg-surface px-4 py-2 font-medium">
            {t("desktopUpdates")}
          </h4>
          {desktop.length ? (
            desktop.map(renderPackage)
          ) : (
            <p className="border-t border-border px-4 py-3 text-ui-sm text-foreground-subtle">
              {t("noUpdates", { version: state.appVersion })}
            </p>
          )}
          {downloads.length > 0 && (
            <>
              <h4 className="border-t border-border bg-surface px-4 py-2 font-medium">
                {t("otherDownloads")}
              </h4>
              {downloads.map(renderPackage)}
            </>
          )}
        </>
      );
    }
    case "features":
      return resources.features?.items.map((item) => {
        const workflow = item.id === "dynamicWorkflow";
        const version =
          item.minClientVersion && t("requiresVersion", { version: item.minClientVersion });
        return (
          <Row
            key={item.id}
            title={workflow ? t("workflow") : item.id}
            detail={
              workflow ? (
                version
              ) : (
                <>
                  <span>{t("viewOnly")}</span> {version}
                </>
              )
            }
          >
            <span className="inline-flex items-center rounded-md bg-tag px-2 py-0.5 text-ui-xs font-medium text-foreground-subtle">
              {workflow ? t(item.enabled ? "defaultOn" : "defaultOff") : String(item.enabled)}
            </span>
          </Row>
        );
      });
    case "settings":
      return resources.settings?.items.map((item) => {
        const channel = isUpdateChannel(item);
        return (
          <Row
            key={item.id}
            title={channel ? t("updateChannel") : item.id}
            detail={channel ? undefined : t("viewOnly")}
          >
            <span className="inline-flex max-w-full items-center break-words rounded-md bg-tag px-2 py-0.5 font-mono text-ui-xs font-medium text-foreground-subtle">
              {String(item.value)}
            </span>
          </Row>
        );
      });
  }
}

export function EnterpriseResources(props: SectionProps) {
  const { current, state } = props;
  const t = useEnterpriseMessage();
  const kinds = enterpriseResourceKinds.filter(
    (k) => current.resources[k]?.items.length || state.categoryErrors[k],
  );
  if (!kinds.length)
    return (
      <p className="rounded-xl border border-border bg-surface px-4 py-3 text-ui-sm text-foreground-subtle">
        {t("empty")}
      </p>
    );
  return (
    <div className="flex flex-col gap-3">
      <h3 className="text-ui-base font-medium text-foreground">{t("resources")}</h3>
      {kinds.map((category, index) => {
        const error = state.categoryErrors[category];
        return (
          <details
            key={category}
            className="group overflow-hidden rounded-xl border border-border bg-card"
            open={index === 0 || !!error}
          >
            <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-4 py-3 transition-colors hover:bg-surface-hover [&::-webkit-details-marker]:hidden">
              <ChevronRight
                aria-hidden="true"
                className="size-4 text-foreground-subtle transition-transform group-open:rotate-90"
              />
              <span className="font-medium">{t("kind." + category)}</span>
              {category !== "updates" && (
                <span className="ml-auto text-ui-sm tabular-nums text-foreground-subtle">
                  {current.resources[category]?.items.length ?? 0}
                </span>
              )}
            </summary>
            {error && (
              <p className="border-t border-border bg-destructive-surface px-4 py-2 text-ui-sm text-destructive-surface-foreground">
                {errorText(t, error)}
              </p>
            )}
            <Items {...props} category={category} />
          </details>
        );
      })}
    </div>
  );
}
