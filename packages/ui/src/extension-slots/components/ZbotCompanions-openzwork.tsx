import { useEffect, useId, useState } from "react";
import { BookOpenIcon, BotIcon, ChevronDownIcon, PlusIcon, XIcon } from "lucide-react";
import type {
  ZbotCompanionCommand,
  ZbotCompanionForm,
  ZbotCompanions,
} from "@zcode/shared/extension-host";
import { cn } from "@/components/lib/utils.js";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useExtensionGrantState } from "@/extension-slots/adapters/useExtensionGrants.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { useTabStore } from "@/store/TabStoreProvider.js";
import {
  ZbotCard,
  ZbotField,
  ZbotRow,
  ZbotRowText,
  ZbotStatus,
  ZbotSubsection,
  ZbotTag,
  zbotErrorMessage,
  type ZbotStatusMessage,
} from "./ZbotSettingsParts-openzwork.js";

/**
 * Zbot 视图上方的原生工具条：管理小 bot 与打开工作区记忆。
 * 扩展页不能签发原生授权，这两个入口由宿主绘制；展开的管理区最多占视图一半高度，扩展页保持可见。
 */
export function ZbotPanelControls() {
  const { intl } = useZCodeIntl();
  const grant = useExtensionGrantState("zbot@zcode-plugins-official");
  const [open, setOpen] = useState(false);
  const regionId = useId();
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  if (grant?.status !== "granted") return null;
  return (
    <div className="flex max-h-1/2 min-h-0 shrink-0 flex-col border-b border-border">
      <div className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-1">
        <Button
          size="sm"
          type="button"
          variant="ghost"
          aria-expanded={open}
          aria-controls={regionId}
          onClick={() => setOpen(!open)}
        >
          <BotIcon aria-hidden="true" />
          {intl.formatMessage({ id: "zbot.panel.manageCompanions" })}
          <ChevronDownIcon
            aria-hidden="true"
            className={cn("transition-transform", open && "rotate-180")}
          />
        </Button>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          name="zbotWorkspaceMemory"
          onClick={() => {
            setPendingSettingsSection("memory");
            openSettingsTab();
          }}
        >
          <BookOpenIcon aria-hidden="true" />
          {intl.formatMessage({ id: "zbot.panel.workspaceMemory" })}
        </Button>
      </div>
      {open ? (
        <div id={regionId} className="min-h-0 overflow-y-auto border-t border-border px-3 py-3">
          <ZbotCompanionSettings />
        </div>
      ) : null}
    </div>
  );
}

const empty: ZbotCompanionForm = {
  name: "",
  role: "",
  model: "",
  mode: "build",
  projectId: null,
  bindings: [],
};
// Radix Select 的选项值不能为空串，「独立本体区」「沿用核心模型」用占位值表示。
const INDEPENDENT = "__independent";
const INHERIT_MODEL = "__inherit";
// 权限模式沿用输入框权限菜单的名称（mode.label.glm.*），不直接显示内部值。
const MODE_LABEL_IDS: Record<ZbotCompanionForm["mode"], string> = {
  build: "mode.label.glm.build",
  guarded: "mode.label.glm.guarded",
  yolo: "mode.label.glm.yolo",
};
const STATE_LABEL_IDS: Record<string, string> = {
  paused: "zbot.settings.companions.state.paused",
  creating: "zbot.settings.companions.state.creating",
  removing: "zbot.settings.companions.state.removing",
};

export function ZbotCompanionSettings() {
  const service = useOptionalBaseWorkspaceServices()?.zbotDesktopService;
  const { intl } = useZCodeIntl();
  const t = (id: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id }, values);
  const id = useId();
  const [value, setValue] = useState<ZbotCompanions>();
  const [draft, setDraft] = useState(empty);
  const [editing, setEditing] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [removing, setRemoving] = useState<string | null>(null);
  const [erase, setErase] = useState(false);
  const [nameCheck, setNameCheck] = useState("");
  const [showPausedPlans, setShowPausedPlans] = useState(false);
  const [owners, setOwners] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ZbotStatusMessage | null>(null);
  useEffect(() => {
    let current = true;
    void service?.companions().then(
      (v) => {
        if (current) setValue(v);
      },
      (e: Error) => {
        if (current) setMessage(zbotErrorMessage(e));
      },
    );
    return () => {
      current = false;
    };
  }, [service]);
  async function apply(command: ZbotCompanionCommand) {
    if (!service || busy) return;
    setBusy(true);
    try {
      setValue(await service.companions(command));
      if (command.kind === "experiment") setShowPausedPlans(false);
      setMessage(null);
      if (command.kind === "create" || command.kind === "edit") {
        setEditing(null);
        setDraft(empty);
        setRequestId(crypto.randomUUID());
      }
      if (command.kind === "remove") setRemoving(null);
    } catch (e) {
      setMessage(zbotErrorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  const selected = value?.bots.find((b) => b.id === editing);
  const unreadableTarget = value?.unreadableBots?.find((b) => b.id === removing);
  const target = unreadableTarget ?? value?.bots.find((b) => b.id === removing);
  function confirmRemove(botId: string) {
    setRemoving(botId);
    setErase(false);
    setNameCheck("");
  }
  const plans = value?.plans ?? [];
  const isPausedOwner = (plan: ZbotCompanions["plans"][number]) =>
    !value?.enabled && !!plan.ownerId && plan.ownerId !== "core";
  const collapsedCount = plans.filter(isPausedOwner).length;
  const visiblePlans = plans.filter((p) => showPausedPlans || !isPausedOwner(p));
  const updateBinding = (index: number, patch: Partial<ZbotCompanionForm["bindings"][number]>) =>
    setDraft({
      ...draft,
      bindings: draft.bindings.map((old, j) => (index === j ? { ...old, ...patch } : old)),
    });
  const formId = id + "-form";
  return (
    <ZbotSubsection
      data-zbot-companions
      headingId={id}
      title={t("zbot.settings.companions.title")}
      description={t("zbot.settings.companions.description")}
      action={
        <Switch
          aria-label={t("zbot.settings.companions.title")}
          data-zbot-companions-enabled
          checked={value?.enabled ?? false}
          disabled={!value || busy}
          onCheckedChange={(enabled) => void apply({ kind: "experiment", enabled })}
        />
      }
    >
      {value?.enabled ? (
        <>
          <ZbotCard>
            {value.bots.length === 0 && !value.unreadableBots?.length ? (
              <ZbotRow>
                <p className="text-ui-sm text-foreground-subtle">
                  {t("zbot.settings.companions.empty")}
                </p>
              </ZbotRow>
            ) : (
              value.bots.map((b) => {
                const project = value.projects.find((p) => p.id === b.projectId);
                const stateLabel = STATE_LABEL_IDS[b.state];
                return (
                  <ZbotRow key={b.id} data-zbot-bot={b.id} data-zbot-bot-name={b.name}>
                    <ZbotRowText
                      title={
                        <span className="flex min-w-0 flex-wrap items-center gap-2">
                          <span className="min-w-0 font-medium break-words">{b.name}</span>
                          {stateLabel ? <ZbotTag>{t(stateLabel)}</ZbotTag> : null}
                        </span>
                      }
                      meta={[
                        b.projectId
                          ? t("zbot.settings.companions.workspace.project", {
                              name: project?.name ?? b.projectId,
                            })
                          : t("zbot.settings.companions.workspace.independent"),
                        t(MODE_LABEL_IDS[b.mode as ZbotCompanionForm["mode"]] ?? b.mode),
                        b.model || t("zbot.settings.companions.model.inherit"),
                      ].join(" · ")}
                    />
                    <div className="flex flex-wrap items-center gap-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void apply({ kind: "open", id: b.id })}
                      >
                        {t("zbot.settings.companions.open")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => {
                          setEditing(b.id);
                          setDraft({
                            name: b.name,
                            role: b.role,
                            model: b.model,
                            mode: b.mode,
                            projectId: b.projectId,
                            bindings: b.bindings,
                          });
                        }}
                      >
                        {t("zbot.settings.companions.edit")}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy || !["paused", "active"].includes(b.state)}
                        onClick={() =>
                          void apply({
                            kind: b.state === "paused" ? "resume" : "pause",
                            id: b.id,
                            revision: b.revision,
                          })
                        }
                      >
                        {t(
                          b.state === "paused"
                            ? "zbot.settings.companions.resume"
                            : "zbot.settings.companions.pause",
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => confirmRemove(b.id)}
                      >
                        {t("zbot.settings.companions.remove")}
                      </Button>
                    </div>
                  </ZbotRow>
                );
              })
            )}
            {value.unreadableBots?.map((b) => (
              <ZbotRow key={b.id} data-zbot-bot={b.id}>
                <ZbotRowText title={b.name} meta={t("zbot.settings.companions.state.unreadable")} />
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => confirmRemove(b.id)}
                >
                  {t("zbot.settings.companions.removeRecord")}
                </Button>
              </ZbotRow>
            ))}
          </ZbotCard>
          <ZbotCard>
            <form
              aria-labelledby={formId}
              className="grid min-w-0 gap-3 p-4"
              onSubmit={(e) => {
                e.preventDefault();
                void apply(
                  selected
                    ? { kind: "edit", id: selected.id, revision: selected.revision, form: draft }
                    : { kind: "create", id: requestId, form: draft },
                );
              }}
            >
              <h4 id={formId} className="text-ui-base font-medium break-words text-foreground">
                {selected
                  ? t("zbot.settings.companions.form.edit", { name: selected.name })
                  : t("zbot.settings.companions.form.create")}
              </h4>
              <div className="grid min-w-0 gap-3 md:grid-cols-2">
                <ZbotField label={t("zbot.settings.companions.form.name")} htmlFor={id + "-name"}>
                  <Input
                    id={id + "-name"}
                    size="lg"
                    name="zbotCompanionName"
                    required
                    maxLength={80}
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
                  />
                </ZbotField>
                <ZbotField
                  label={t("zbot.settings.companions.form.workspace")}
                  htmlFor={id + "-project"}
                  hint={t(
                    selected
                      ? "zbot.settings.companions.form.workspaceLocked"
                      : draft.projectId
                        ? "zbot.settings.companions.form.projectHint"
                        : "zbot.settings.companions.form.independentHint",
                  )}
                >
                  <Select
                    value={draft.projectId ?? INDEPENDENT}
                    disabled={!!selected}
                    onValueChange={(next) =>
                      setDraft({ ...draft, projectId: next === INDEPENDENT ? null : next })
                    }
                  >
                    <SelectTrigger
                      id={id + "-project"}
                      name="zbotCompanionProject"
                      size="lg"
                      className="w-full"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value={INDEPENDENT} data-value="">
                        {t("zbot.settings.companions.workspace.independent")}
                      </SelectItem>
                      {value.projects.map((p) => (
                        <SelectItem key={p.id} value={p.id} data-value={p.id}>
                          {p.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ZbotField>
              </div>
              <ZbotField label={t("zbot.settings.companions.form.role")} htmlFor={id + "-role"}>
                <SettingsFormTextarea
                  id={id + "-role"}
                  name="zbotCompanionRole"
                  maxLength={4000}
                  placeholder={t("zbot.settings.companions.form.rolePlaceholder")}
                  value={draft.role}
                  onChange={(e) => setDraft({ ...draft, role: e.currentTarget.value })}
                />
              </ZbotField>
              <div className="grid min-w-0 gap-3 md:grid-cols-2">
                <ZbotField label={t("zbot.settings.companions.form.model")} htmlFor={id + "-model"}>
                  <Select
                    value={draft.model || INHERIT_MODEL}
                    onValueChange={(next) =>
                      setDraft({ ...draft, model: next === INHERIT_MODEL ? "" : next })
                    }
                  >
                    <SelectTrigger id={id + "-model"} size="lg" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      <SelectItem value={INHERIT_MODEL}>
                        {t("zbot.settings.companions.model.inherit")}
                      </SelectItem>
                      {value.models.map((m) => (
                        <SelectItem key={m} value={m} className="font-mono">
                          {m}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ZbotField>
                <ZbotField label={t("zbot.settings.companions.form.mode")} htmlFor={id + "-mode"}>
                  <Select
                    value={draft.mode}
                    onValueChange={(next) =>
                      setDraft({ ...draft, mode: next as ZbotCompanionForm["mode"] })
                    }
                  >
                    <SelectTrigger id={id + "-mode"} size="lg" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent position="popper">
                      {(["build", "guarded", "yolo"] as const).map((m) => (
                        <SelectItem key={m} value={m}>
                          {t(MODE_LABEL_IDS[m])}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </ZbotField>
              </div>
              <div role="group" aria-labelledby={id + "-dirs"} className="grid min-w-0 gap-2">
                <div>
                  <div id={id + "-dirs"} className="text-ui-base font-medium text-foreground">
                    {t("zbot.settings.companions.form.directories")}
                  </div>
                  <p className="mt-1 text-ui-sm text-foreground-subtle">
                    {t("zbot.settings.companions.form.directoriesHint")}
                  </p>
                </div>
                {draft.bindings.map((b, i) => (
                  <div key={i} className="flex min-w-0 items-center gap-2">
                    <Input
                      size="lg"
                      className="min-w-0 flex-1 font-mono"
                      required
                      aria-label={t("zbot.settings.companions.form.path", { index: i + 1 })}
                      placeholder={t("zbot.settings.companions.form.pathPlaceholder")}
                      value={b.path}
                      onChange={(e) => updateBinding(i, { path: e.currentTarget.value })}
                    />
                    <Select
                      value={b.access}
                      onValueChange={(next) =>
                        updateBinding(i, { access: next as "read" | "write" })
                      }
                    >
                      <SelectTrigger
                        size="lg"
                        className="w-32 shrink-0"
                        aria-label={t("zbot.settings.companions.form.access", { index: i + 1 })}
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent position="popper">
                        <SelectItem value="read">
                          {t("zbot.settings.companions.form.access.read")}
                        </SelectItem>
                        <SelectItem value="write">
                          {t("zbot.settings.companions.form.access.write")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      size="icon-lg"
                      variant="ghost"
                      aria-label={t("zbot.settings.companions.form.removeDirectory", {
                        index: i + 1,
                      })}
                      onClick={() =>
                        setDraft({ ...draft, bindings: draft.bindings.filter((_, j) => j !== i) })
                      }
                    >
                      <XIcon aria-hidden="true" />
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={draft.bindings.length >= 8}
                    onClick={() =>
                      setDraft({
                        ...draft,
                        bindings: [...draft.bindings, { path: "", access: "read" }],
                      })
                    }
                  >
                    <PlusIcon aria-hidden="true" />
                    {t("zbot.settings.companions.form.addDirectory")}
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-end gap-2">
                {selected ? (
                  <Button
                    type="button"
                    variant="ghost"
                    onClick={() => {
                      setEditing(null);
                      setDraft(empty);
                    }}
                  >
                    {t("common.cancel")}
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  name="createZbotCompanion"
                  disabled={busy || !draft.name.trim()}
                >
                  {t(
                    selected
                      ? "zbot.settings.companions.form.save"
                      : "zbot.settings.companions.form.create",
                  )}
                </Button>
              </div>
            </form>
          </ZbotCard>
        </>
      ) : null}
      {value && value.plans.length > 0 ? (
        <div className="grid min-w-0 gap-2">
          <h4 className="text-ui-sm font-medium text-foreground-subtle">
            {t("zbot.settings.companions.plans.title")}
          </h4>
          {collapsedCount > 0 && (
            <Button
              variant="outline"
              type="button"
              aria-expanded={showPausedPlans}
              onClick={() => setShowPausedPlans(!showPausedPlans)}
            >
              {t("zbot.settings.companions.plans.paused", { count: collapsedCount })}
            </Button>
          )}
          {visiblePlans.length > 0 && (
            <ZbotCard>
              {visiblePlans.map((p) => (
                <ZbotRow key={p.id} data-zbot-plan={p.id} data-zbot-plan-title={p.title}>
                  <ZbotRowText
                    title={p.title}
                    meta={
                      p.ownerId ? (
                        t("zbot.settings.companions.plans.owner", {
                          name:
                            p.ownerId === "core"
                              ? "Zbot"
                              : (p.ownerName ??
                                value.bots.find((b) => b.id === p.ownerId)?.name ??
                                t("zbot.settings.companions.plans.unknown")),
                        })
                      ) : (
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                          <ZbotTag>{t("zbot.settings.companions.plans.unassigned")}</ZbotTag>
                          {p.originalName && (
                            <span>
                              {t("zbot.settings.companions.plans.previous", {
                                name: p.originalName,
                              })}
                            </span>
                          )}
                          <span className="min-w-0 break-all">
                            {t("zbot.settings.companions.plans.original")}{" "}
                            <span className="font-mono">{p.originalSession}</span>
                          </span>
                        </span>
                      )
                    }
                  />
                  {p.ownerId ? (
                    <Switch
                      aria-label={t("zbot.settings.planToggle", { title: p.title })}
                      checked={p.enabled}
                      disabled={
                        busy ||
                        !["paused", "active"].includes(p.status) ||
                        (p.ownerId !== "core" &&
                          !value.bots.some((b) => b.id === p.ownerId && b.state === "active"))
                      }
                      onCheckedChange={(enabled) =>
                        void apply({ kind: "plan", plan: p.id, enabled })
                      }
                    />
                  ) : (
                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const to = owners[p.id];
                        if (to) void apply({ kind: "reassign", plan: p.id, to });
                      }}
                    >
                      <Select
                        value={owners[p.id] ?? ""}
                        onValueChange={(to) => setOwners({ ...owners, [p.id]: to })}
                      >
                        <SelectTrigger
                          name="zbotPlanOwner"
                          size="lg"
                          className="w-40"
                          aria-label={t("zbot.settings.companions.plans.chooseOwner")}
                        >
                          <SelectValue
                            placeholder={t("zbot.settings.companions.plans.chooseOwner")}
                          />
                        </SelectTrigger>
                        <SelectContent position="popper">
                          <SelectItem value="core" data-value="core">
                            Zbot
                          </SelectItem>
                          {value.bots
                            .filter((b) => b.state === "active")
                            .map((b) => (
                              <SelectItem value={b.id} key={b.id} data-value={b.id}>
                                {b.name}
                              </SelectItem>
                            ))}
                        </SelectContent>
                      </Select>
                      <Button type="submit" variant="outline" disabled={busy || !owners[p.id]}>
                        {t("zbot.settings.companions.plans.assign")}
                      </Button>
                    </form>
                  )}
                </ZbotRow>
              ))}
            </ZbotCard>
          )}
          {value.plans.some((p) => !p.ownerId) ? (
            <p className="text-ui-sm text-foreground-subtle">
              {t("zbot.settings.companions.plans.assignHint")}
            </p>
          ) : null}
        </div>
      ) : null}
      <ZbotStatus message={message} />
      <AlertDialog
        open={Boolean(target)}
        onOpenChange={(next) => {
          if (!next && !busy) setRemoving(null);
        }}
      >
        {target ? (
          <AlertDialogContent data-zbot-remove-dialog>
            <AlertDialogHeader>
              <AlertDialogTitle className="break-words">
                {t(
                  unreadableTarget
                    ? "zbot.settings.companions.removeRecordTitle"
                    : "zbot.settings.companions.remove.title",
                  { name: target.name },
                )}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t(
                  unreadableTarget
                    ? "zbot.settings.companions.removeRecordDescription"
                    : "zbot.settings.companions.remove.description",
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="grid min-w-0 gap-3">
              {!unreadableTarget && (
                <div className="flex items-start gap-2">
                  <Checkbox
                    id={id + "-erase"}
                    className="mt-0.5"
                    checked={erase}
                    onCheckedChange={(checked) => setErase(checked === true)}
                  />
                  <label htmlFor={id + "-erase"} className="min-w-0">
                    <span className="block text-ui-base text-foreground">
                      {t("zbot.settings.companions.remove.erase")}
                    </span>
                    <span className="block text-ui-sm text-foreground-subtle">
                      {t("zbot.settings.companions.remove.eraseHint")}
                    </span>
                  </label>
                </div>
              )}
              {erase && !unreadableTarget ? (
                <ZbotField
                  label={t("zbot.settings.companions.remove.confirmName", { name: target.name })}
                  htmlFor={id + "-erase-name"}
                >
                  <Input
                    id={id + "-erase-name"}
                    size="lg"
                    autoComplete="off"
                    value={nameCheck}
                    onChange={(e) => setNameCheck(e.currentTarget.value)}
                  />
                </ZbotField>
              ) : null}
              <ZbotStatus message={message} />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel type="button" size="sm" disabled={busy}>
                {t("common.cancel")}
              </AlertDialogCancel>
              <AlertDialogAction
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy || (!unreadableTarget && erase && nameCheck !== target.name)}
                onClick={(event) => {
                  // 删除是异步操作：阻止 Radix 点击后立即关闭，成功后由 apply 收起，失败时留在对话框里显示原因。
                  event.preventDefault();
                  void apply({
                    kind: "remove",
                    id: target.id,
                    revision: target.revision,
                    ...(erase && !unreadableTarget ? { eraseName: nameCheck } : {}),
                  });
                }}
              >
                {t(
                  unreadableTarget
                    ? "zbot.settings.companions.removeRecord"
                    : "zbot.settings.companions.remove.confirm",
                )}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        ) : null}
      </AlertDialog>
    </ZbotSubsection>
  );
}
