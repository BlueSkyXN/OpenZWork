import { useEffect, useRef, useState } from "react";
import { Bot } from "lucide-react";
import { createUuid } from "@zcode/shared";
import { ModelChoiceField, type ModelChoice } from "@/auxiliary-models-openzwork/index.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStoreApi } from "@/store/TabStoreProvider.js";
import { ZbotSoulForm } from "@/zbot-openzwork/ZbotSoulForm.js";
import { ZbotModelForm } from "@/zbot-openzwork/ZbotModelForm.js";
import type {
  IZbotCompanionService,
  IZbotService,
  IModelSelectionService,
  ZbotCompanion,
  ZbotSessionRef,
} from "@/zbot-openzwork/contract.js";

// 宽度有限时优先显示项目名。同名时直接展示完整目录，避免误选；触屏也可以展开核对路径。
function Directory({ path, choices }: { path: string; choices: readonly string[] }) {
  const basename = (value: string) => value.split(/[\\/]/).filter(Boolean).at(-1) ?? value;
  const name = basename(path);
  const duplicate = choices.some((item) => item !== path && basename(item) === name);
  return (
    <details
      className="min-w-0 flex-1 text-ui-sm text-foreground-subtle"
      open={duplicate || undefined}
    >
      <summary
        className="cursor-pointer break-all py-1 text-foreground compact-web:py-2"
        title={path}
      >
        {name}
      </summary>
      <span className="block select-text break-all">{path}</span>
    </details>
  );
}

export function ZbotCompanions(props: {
  companions: IZbotCompanionService;
  service: IZbotService;
  modelSelectionService?: IModelSelectionService;
  open: (s: ZbotSessionRef) => void;
  close: () => void;
}) {
  const { intl } = useZCodeIntl();
  const label = (id: string) => intl.formatMessage({ id });
  const tabs = useTabStoreApi();
  const catalog = useModelSelectionServiceView(props.modelSelectionService, true);
  const [state, setState] = useState<Awaited<ReturnType<IZbotCompanionService["list"]>>>();
  const [name, setName] = useState("");
  const [role, setRole] = useState("");
  const [dirs, setDirs] = useState<string[]>([]);
  const [model, setModel] = useState<ModelChoice>({ kind: "inherit", key: "inherit-core" });
  const creation = useRef<{ draft: string; id: string } | undefined>(undefined);
  const [edit, setEdit] = useState<string>();
  const [remove, setRemove] = useState<ZbotCompanion>();
  const [deleteDir, setDeleteDir] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, reload] = useState(0);
  useEffect(() => {
    let current = true;
    let generation = 0;
    const read = async () => {
      const gen = ++generation;
      try {
        const next = await props.companions.list();
        if (current && gen === generation) setState(next);
      } catch (e) {
        if (current && gen === generation) setError(true);
        logger.warn("[zbot] companion list unavailable", e);
      }
    };
    void read();
    const sub = props.service.onDidChange(() => void read());
    return () => {
      current = false;
      sub.dispose();
    };
  }, [props.companions, props.service, revision]);
  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(false);
    try {
      await fn();
    } catch (e) {
      setError(true);
      logger.warn("[zbot] companion change failed", e);
    } finally {
      setBusy(false);
      reload((x) => x + 1);
    }
  };
  // SOUL.md 的标题、空行和末尾换行也计入服务端长度限制。
  const roleLimit = 12000 - name.trim().length - 5;
  const cannotCreate =
    busy ||
    !state ||
    state.companions.length >= 10 ||
    !name.trim() ||
    !role.trim() ||
    role.trim().length > roleLimit;
  const create = async () => {
    const draft = JSON.stringify([name, role, dirs, model]);
    if (creation.current?.draft !== draft) creation.current = { draft, id: createUuid() };
    await props.companions.create({
      requestId: creation.current.id,
      name,
      role,
      directories: dirs,
      chat:
        model.kind === "custom"
          ? { mode: "custom", selection: model.selection }
          : { mode: model.key === "inherit-core" ? "inherit-core" : "inherit-default" },
    });
    setName("");
    setRole("");
    setDirs([]);
    creation.current = undefined;
  };
  const toggleDir = (dir: string, checked: boolean) =>
    setDirs((prev) => (checked ? [...prev, dir] : prev.filter((x) => x !== dir)));
  return (
    <div className="grid gap-3">
      {error && (
        <p role="alert">
          {label("zbot.companion.failed")}{" "}
          <Button
            variant="outline"
            onClick={() => {
              setError(false);
              reload((x) => x + 1);
            }}
          >
            {label("zbot.auto.retry")}
          </Button>
        </p>
      )}
      <ul className="grid gap-2" data-testid="zbot-companion-list">
        {state?.companions.map((bot) => (
          <li key={bot.id} className="grid gap-2 rounded-md border border-border p-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="flex min-w-0 basis-full items-center gap-2 break-words font-medium">
                <Bot className="size-3.5 shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{bot.name}</span>
              </span>
              {bot.session ? (
                <Button
                  variant="outline"
                  data-testid="zbot-companion-open"
                  onClick={() => props.open(bot.session!)}
                >
                  {label("zbot.session.open")}
                </Button>
              ) : (
                <Button
                  disabled={busy}
                  onClick={() => void act(() => props.companions.resume(bot.id))}
                >
                  {label("zbot.auto.retry")}
                </Button>
              )}
              {bot.status === "ready" && (
                <Button
                  variant="outline"
                  onClick={() => setEdit((old) => (old === bot.id ? undefined : bot.id))}
                >
                  {label("zbot.companion.edit")}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  setDeleteDir(false);
                  setRemove(bot);
                }}
              >
                {label("zbot.companion.remove")}
              </Button>
            </div>
            {bot.directories.length > 0 && (
              <ul>
                {bot.directories.map((dir) => (
                  <li className="min-w-0" key={dir}>
                    <Directory path={dir} choices={bot.directories} />
                  </li>
                ))}
              </ul>
            )}
            {edit === bot.id && (
              <div className="grid gap-3">
                <ZbotSoulForm service={props.service} assistantId={bot.id} />
                <ZbotModelForm
                  service={props.service}
                  modelSelectionService={props.modelSelectionService}
                  assistantId={bot.id}
                />
              </div>
            )}
          </li>
        ))}
      </ul>
      <form
        className="grid gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!cannotCreate) void act(create);
        }}
      >
        <h3 className="text-ui-base font-medium">{label("zbot.companion.create")}</h3>
        <label className="grid gap-1">
          {label("zbot.soul.name")}
          <Input
            data-testid="zbot-companion-name"
            maxLength={120}
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={busy}
          />
        </label>
        <label className="grid gap-1">
          {label("zbot.companion.role")}
          <SettingsFormTextarea
            data-testid="zbot-companion-role"
            maxLength={roleLimit}
            rows={2}
            value={role}
            onChange={(e) => setRole(e.target.value)}
            disabled={busy}
          />
        </label>
        {!!state?.directories.length && (
          <fieldset className="grid max-h-32 gap-1 overflow-auto">
            <legend>{label("zbot.companion.directories")}</legend>
            {state.directories.map((dir) => (
              <div key={dir} className="flex min-w-0 items-start gap-2">
                <input
                  className="mt-1.5 shrink-0 compact-web:size-5"
                  aria-label={dir}
                  data-testid="zbot-companion-root"
                  type="checkbox"
                  value={dir}
                  checked={dirs.includes(dir)}
                  disabled={busy || (!dirs.includes(dir) && dirs.length >= 8)}
                  onChange={(e) => toggleDir(dir, e.target.checked)}
                />
                <Directory path={dir} choices={state.directories} />
              </div>
            ))}
          </fieldset>
        )}
        <ModelChoiceField
          value={model}
          onChange={setModel}
          modelSelectionView={catalog.state.status === "ready" ? catalog.state.view : null}
          inheritOptions={[
            { key: "inherit-core", label: label("zbot.models.inheritCore") },
            { key: "inherit-default", label: label("zbot.models.inheritDefault") },
          ]}
          disabled={busy}
          testId="zbot-companion-chat"
        />
        <Button type="submit" data-testid="zbot-companion-create" disabled={cannotCreate}>
          {label("zbot.companion.create")}
        </Button>
      </form>
      <Button
        variant="outline"
        onClick={() => {
          props.close();
          setPendingSettingsSection("memory");
          tabs.getState().openSettingsTab();
        }}
      >
        {label("zbot.companion.memory")}
      </Button>
      {remove && (
        <Dialog
          open
          onOpenChange={(visible) => {
            if (!visible && !busy) setRemove(undefined);
          }}
        >
          <DialogContent>
            <DialogTitle>
              {intl.formatMessage({ id: "zbot.companion.confirm" }, { name: remove.name })}
            </DialogTitle>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={deleteDir}
                onChange={(e) => setDeleteDir(e.target.checked)}
              />
              {label("zbot.companion.deleteDir")}
            </label>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setRemove(undefined)}>
                {label("common.cancel")}
              </Button>
              <Button
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await props.companions.remove({ id: remove.id, deleteWorkspace: deleteDir });
                    creation.current = undefined;
                    setRemove(undefined);
                  })
                }
              >
                {label("zbot.companion.remove")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
