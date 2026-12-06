import { useEffect, useId, useState } from "react";
import type {
  ZbotCompanionCommand,
  ZbotCompanionForm,
  ZbotCompanions,
} from "@zcode/shared/extension-host";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useExtensionGrantState } from "@/extension-slots/adapters/useExtensionGrants.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { setPendingSettingsSection } from "@/lib/settingsNavigation.js";
import { useTabStore } from "@/store/TabStoreProvider.js";

export function ZbotPanelControls() {
  const { locale } = useZCodeIntl();
  const grant = useExtensionGrantState("zbot@zcode-plugins-official");
  const [open, setOpen] = useState(false);
  const openSettingsTab = useTabStore((state) => state.openSettingsTab);
  const zh = locale.startsWith("zh");
  if (grant?.status !== "granted") return null;
  return (
    <div className="max-h-[65%] overflow-y-auto px-3 py-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          type="button"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {zh ? "管理小 bot" : "Manage companion bots"}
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
          {zh ? "查看工作区记忆" : "View workspace memory"}
        </Button>
      </div>
      {open && <ZbotCompanionSettings />}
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
export function ZbotCompanionSettings() {
  const service = useOptionalBaseWorkspaceServices()?.zbotDesktopService;
  const zh = useZCodeIntl().locale.startsWith("zh");
  const id = useId();
  const [value, setValue] = useState<ZbotCompanions>();
  const [draft, setDraft] = useState(empty);
  const [editing, setEditing] = useState<string | null>(null);
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [removing, setRemoving] = useState<string | null>(null);
  const [erase, setErase] = useState(false);
  const [nameCheck, setNameCheck] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void service?.companions().then(
      (v) => {
        if (current) setValue(v);
      },
      (e: Error) => {
        if (current) setError(e.message);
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
      setError("");
      if (command.kind === "create" || command.kind === "edit") {
        setEditing(null);
        setDraft(empty);
        setRequestId(crypto.randomUUID());
      }
      if (command.kind === "remove") setRemoving(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  const selected = value?.bots.find((b) => b.id === editing);
  const unreadableTarget = value?.unreadableBots?.find((b) => b.id === removing);
  const target = unreadableTarget ?? value?.bots.find((b) => b.id === removing);
  const field = "w-full min-w-0 rounded border border-border bg-background px-2 py-1";
  return (
    <section data-zbot-companions className="mt-4 grid min-w-0 gap-2">
      <label className="flex items-center gap-2">
        <input
          name="zbotCompanionsEnabled"
          type="checkbox"
          checked={value?.enabled ?? false}
          disabled={!value || busy}
          onChange={(e) => void apply({ kind: "experiment", enabled: e.currentTarget.checked })}
        />
        {zh ? "小 bot（实验）" : "Companion bots (experimental)"}
      </label>
      {value?.enabled && (
        <>
          {value.bots.map((b) => (
            <div key={b.id} className="flex flex-wrap items-center gap-2">
              <strong>{b.name}</strong>
              {b.state !== "active" && (
                <span>
                  {b.state === "paused" ? (zh ? "已暂停" : "Paused") : zh ? "待完成" : "Pending"}
                </span>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void apply({ kind: "open", id: b.id })}
              >
                {zh ? "打开对话" : "Open chat"}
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
                {zh ? "编辑" : "Edit"}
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
                {b.state === "paused" ? (zh ? "恢复" : "Resume") : zh ? "暂停" : "Pause"}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setRemoving(b.id);
                  setErase(false);
                  setNameCheck("");
                }}
              >
                {zh ? "删除" : "Remove"}
              </Button>
            </div>
          ))}
          {value.unreadableBots?.map((b) => (
            <div key={b.id} className="flex flex-wrap items-center gap-2">
              <strong>{b.name}</strong>
              <span>{zh ? "岗位配置无法读取" : "Configuration unreadable"}</span>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  setRemoving(b.id);
                  setErase(false);
                  setNameCheck("");
                }}
              >
                {zh ? "移除记录" : "Remove record"}
              </Button>
            </div>
          ))}
          {target && (
            <fieldset className="grid gap-1">
              <legend>
                {unreadableTarget
                  ? zh
                    ? "移除名册记录"
                    : "Remove roster entry"
                  : zh
                    ? "删除并归档"
                    : "Remove and archive"}{" "}
                {target.name}
              </legend>
              <p>
                {zh
                  ? "所属定时将停用并标记为未归属。"
                  : "Owned schedules will be disabled and marked unassigned."}
              </p>
              {unreadableTarget ? (
                <p>{zh ? "原会话与资料将保留。" : "The session and its files will be kept."}</p>
              ) : (
                <label>
                  <input
                    type="checkbox"
                    checked={erase}
                    onChange={(e) => setErase(e.currentTarget.checked)}
                  />{" "}
                  {zh
                    ? "同时删除本体资料和独立记忆"
                    : "Also erase bot files and independent memory"}
                </label>
              )}
              {erase && (
                <label>
                  {zh ? "输入小 bot 的完整名称" : "Enter the bot’s full name"}
                  <input
                    className={field}
                    value={nameCheck}
                    onChange={(e) => setNameCheck(e.currentTarget.value)}
                  />
                </label>
              )}
              <div className="flex gap-2">
                <Button
                  type="button"
                  size="sm"
                  disabled={busy || (erase && nameCheck !== target.name)}
                  onClick={() =>
                    void apply({
                      kind: "remove",
                      id: target.id,
                      revision: target.revision,
                      ...(erase ? { eraseName: nameCheck } : {}),
                    })
                  }
                >
                  {zh ? "确认删除" : "Confirm removal"}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setRemoving(null)}>
                  {zh ? "取消" : "Cancel"}
                </Button>
              </div>
            </fieldset>
          )}
          <form
            aria-labelledby={id}
            className="grid gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void apply(
                selected
                  ? { kind: "edit", id: selected.id, revision: selected.revision, form: draft }
                  : { kind: "create", id: requestId, form: draft },
              );
            }}
          >
            <h4 id={id}>
              {selected
                ? zh
                  ? "编辑小 bot"
                  : "Edit companion"
                : zh
                  ? "创建小 bot"
                  : "Create companion"}
            </h4>
            <label>
              {zh ? "名称" : "Name"}
              <input
                className={field}
                name="zbotCompanionName"
                required
                maxLength={80}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.currentTarget.value })}
              />
            </label>
            <label>
              {zh ? "岗位说明" : "Role"}
              <textarea
                className={field}
                name="zbotCompanionRole"
                maxLength={4000}
                value={draft.role}
                onChange={(e) => setDraft({ ...draft, role: e.currentTarget.value })}
              />
            </label>
            <label>
              {zh ? "主工作区" : "Primary workspace"}
              <select
                name="zbotCompanionProject"
                className={field}
                value={draft.projectId ?? ""}
                disabled={!!selected}
                onChange={(e) => setDraft({ ...draft, projectId: e.currentTarget.value || null })}
              >
                <option value="">{zh ? "独立本体区" : "Independent workspace"}</option>
                {value.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            {draft.projectId && (
              <p className="text-ui-sm">
                {zh
                  ? "此助理和项目里的其他会话共用项目记忆。"
                  : "This assistant shares memory with other sessions in the project."}
              </p>
            )}
            <label>
              {zh ? "模型" : "Model"}
              <select
                className={field}
                value={draft.model}
                onChange={(e) => setDraft({ ...draft, model: e.currentTarget.value })}
              >
                <option value="">{zh ? "沿用核心模型" : "Use core model"}</option>
                {value.models.map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            <label>
              {zh ? "权限模式" : "Permission mode"}
              <select
                className={field}
                value={draft.mode}
                onChange={(e) =>
                  setDraft({ ...draft, mode: e.currentTarget.value as ZbotCompanionForm["mode"] })
                }
              >
                {["build", "guarded", "yolo"].map((m) => (
                  <option key={m}>{m}</option>
                ))}
              </select>
            </label>
            {draft.bindings.map((b, i) => (
              <fieldset className="grid gap-1" key={i}>
                <legend>
                  {zh ? "附加目录" : "Additional directory"} {i + 1}
                </legend>
                <label>
                  {zh ? "目录路径" : "Path"}
                  <input
                    className={field}
                    required
                    value={b.path}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bindings: draft.bindings.map((old, j) =>
                          i === j ? { ...old, path: e.currentTarget.value } : old,
                        ),
                      })
                    }
                  />
                </label>
                <label>
                  {zh ? "目录权限" : "Access"}
                  <select
                    className={field}
                    value={b.access}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        bindings: draft.bindings.map((old, j) =>
                          i === j
                            ? { ...old, access: e.currentTarget.value as "read" | "write" }
                            : old,
                        ),
                      })
                    }
                  >
                    <option value="read">{zh ? "只读" : "Read only"}</option>
                    <option value="write">{zh ? "可写" : "Writable"}</option>
                  </select>
                </label>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    setDraft({ ...draft, bindings: draft.bindings.filter((_, j) => j !== i) })
                  }
                >
                  {zh ? "移除目录" : "Remove directory"}
                </Button>
              </fieldset>
            ))}
            <div className="flex flex-wrap gap-2">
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
                {zh ? "添加目录" : "Add directory"}
              </Button>
              <Button
                type="submit"
                name="createZbotCompanion"
                size="sm"
                disabled={busy || !draft.name.trim()}
              >
                {selected
                  ? zh
                    ? "保存修改"
                    : "Save changes"
                  : zh
                    ? "创建小 bot"
                    : "Create companion"}
              </Button>
              {selected && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setEditing(null);
                    setDraft(empty);
                  }}
                >
                  {zh ? "取消" : "Cancel"}
                </Button>
              )}
            </div>
          </form>
        </>
      )}
      {value?.plans.map((p) => (
        <div key={p.id} className="grid gap-1">
          <strong>{p.title}</strong>
          {!p.ownerId && (
            <p className="text-ui-sm break-all">
              {zh ? "原会话" : "Previous session"} · {p.originalSession}
            </p>
          )}
          {p.ownerId ? (
            <label>
              <input
                type="checkbox"
                checked={p.enabled}
                disabled={
                  busy ||
                  !["paused", "active"].includes(p.status) ||
                  (p.ownerId !== "core" &&
                    !value.bots.some((b) => b.id === p.ownerId && b.state === "active"))
                }
                onChange={(e) =>
                  void apply({ kind: "plan", plan: p.id, enabled: e.currentTarget.checked })
                }
              />{" "}
              {value.bots.find((b) => b.id === p.ownerId)?.name ?? p.ownerId}
            </label>
          ) : (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const to = new FormData(e.currentTarget).get("to");
                if (typeof to === "string") void apply({ kind: "reassign", plan: p.id, to });
              }}
            >
              <label>
                {zh ? "未归属 · 承接者" : "Unassigned · new owner"}
                <select required name="to" defaultValue="">
                  <option value="">{zh ? "请选择" : "Choose"}</option>
                  <option value="core">Zbot</option>
                  {value.bots
                    .filter((b) => b.state === "active")
                    .map((b) => (
                      <option value={b.id} key={b.id}>
                        {b.name}
                      </option>
                    ))}
                </select>
              </label>
              <Button type="submit" size="sm" variant="outline" disabled={busy}>
                {zh ? "重新归属" : "Assign"}
              </Button>
            </form>
          )}
        </div>
      ))}
      {error && <p role="status">{error}</p>}
    </section>
  );
}
