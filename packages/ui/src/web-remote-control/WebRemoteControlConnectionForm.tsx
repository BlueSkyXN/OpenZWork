import type { WebRemoteControlConnectionSettings } from "@zcode/shared";
import { Input } from "@/components/ui/input.js";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function WebRemoteControlConnectionHelp({
  mode,
}: {
  mode: WebRemoteControlConnectionSettings["mode"];
}) {
  const { intl } = useZCodeIntl();
  const key = mode === "self-hosted" ? "selfHostedHelp" : `${mode}Help`;
  return (
    <p
      data-testid="web-remote-mode-help"
      className="text-ui-sm leading-relaxed text-foreground-subtle"
    >
      {intl.formatMessage({ id: `webRemoteControl.connection.${key}` })}
    </p>
  );
}

export function WebRemoteControlConnectionForm({
  value,
  onChange,
  disabled,
}: {
  value: WebRemoteControlConnectionSettings;
  onChange: (next: WebRemoteControlConnectionSettings) => void;
  disabled: boolean;
}) {
  const { intl } = useZCodeIntl();
  const text = (key: string) => intl.formatMessage({ id: `webRemoteControl.connection.${key}` });
  return (
    <fieldset
      disabled={disabled}
      data-testid="web-remote-connection-form"
      className="mb-4 min-w-0 space-y-3 border-t border-border pt-4"
    >
      {/* 修复原因：原 <label className="space-y-1"> 包裹裸文本节点时 Tailwind 子元素间距不生效，导致 6 个输入框标签 0px 紧贴；改为 flex-col gap-1.5 并统一 Input size="lg"。 */}
      <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
        <span>{text("profileName")}</span>
        <Input
          size="lg"
          data-testid="web-remote-profile-name"
          value={value.name ?? ""}
          onChange={(event) => onChange({ ...value, name: event.target.value })}
        />
      </label>
      <p className="text-ui-sm text-foreground-subtle">{text("profileNameHelp")}</p>
      <div className="space-y-2 pt-1">
        <legend className="text-ui-sm font-medium text-foreground">{text("mode")}</legend>
        <div
          className="inline-flex max-w-full flex-wrap gap-0.5 rounded-lg border border-border bg-surface p-0.5"
          role="group"
          aria-label={text("mode")}
        >
          {(["direct", "self-hosted"] as const).map((mode) => (
            <Button
              key={mode}
              type="button"
              variant={value.mode === mode ? "secondary" : "ghost"}
              size="sm"
              aria-pressed={value.mode === mode}
              data-testid={`web-remote-mode-${mode}`}
              disabled={disabled}
              onClick={() => onChange({ ...value, mode })}
            >
              {text(mode)}
            </Button>
          ))}
        </div>
      </div>
      <WebRemoteControlConnectionHelp mode={value.mode} />
      {value.mode === "direct" ? (
        <>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
            <label className="flex min-w-0 flex-col gap-1.5 text-ui-sm font-medium text-foreground">
              <span>{text("listenHost")}</span>
              <Input
                size="lg"
                className="font-mono"
                data-testid="web-remote-listen-host"
                value={value.direct.listenHost}
                onChange={(event) =>
                  onChange({
                    ...value,
                    direct: { ...value.direct, listenHost: event.target.value },
                  })
                }
              />
            </label>
            <label className="flex min-w-0 flex-col gap-1.5 text-ui-sm font-medium text-foreground">
              <span>{text("port")}</span>
              <Input
                size="lg"
                className="font-mono tabular-nums"
                type="number"
                min={0}
                max={65535}
                data-testid="web-remote-listen-port"
                value={value.direct.port}
                onChange={(event) =>
                  onChange({
                    ...value,
                    direct: { ...value.direct, port: Number(event.target.value) },
                  })
                }
              />
            </label>
          </div>
          <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
            <span>{text("publicUrl")}</span>
            <Input
              size="lg"
              className="font-mono"
              data-testid="web-remote-public-url"
              value={value.direct.publicUrl}
              placeholder="http://192.168.1.10:8080/remote/"
              onChange={(event) =>
                onChange({ ...value, direct: { ...value.direct, publicUrl: event.target.value } })
              }
            />
          </label>
          <p className="text-ui-sm text-foreground-subtle">{text("publicUrlHelp")}</p>
        </>
      ) : value.mode === "self-hosted" ? (
        <>
          <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
            <span>{text("relayUrl")}</span>
            <Input
              size="lg"
              className="font-mono"
              data-testid="web-remote-relay-url"
              value={value.relay.wsUrl}
              placeholder="wss://relay.example.com/ws"
              onChange={(event) =>
                onChange({ ...value, relay: { ...value.relay, wsUrl: event.target.value } })
              }
            />
          </label>
          <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
            <span>{text("pageUrl")}</span>
            <Input
              size="lg"
              className="font-mono"
              data-testid="web-remote-page-url"
              value={value.relay.pageUrl}
              placeholder="https://relay.example.com/remote/"
              onChange={(event) =>
                onChange({ ...value, relay: { ...value.relay, pageUrl: event.target.value } })
              }
            />
          </label>
        </>
      ) : null}
    </fieldset>
  );
}
