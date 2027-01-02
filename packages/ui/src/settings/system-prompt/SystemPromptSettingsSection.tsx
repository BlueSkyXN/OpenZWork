import { PromptChapterNavigation } from "./PromptChapterNavigation.js";
import { PromptProfileToolbar } from "./PromptProfileToolbar.js";
import { PromptPreviewDialog } from "./PromptPreviewDialog.js";
import { PromptChapterTemplates } from "./PromptChapterTemplates.js";
import { PromptGeneratedDetails } from "./PromptGeneratedDetails.js";
import { PromptTextDiff } from "./PromptDiff.js";
import { useEffect, useRef, useState } from "react";
import { ChevronRight, Plus, RotateCcw, Trash2 } from "lucide-react";
import {
  createDefaultSystemPromptSettings,
  resolveSystemPromptSection,
  resolveSystemPromptRuntimeSection,
  systemPromptSettingsSchema,
  type SystemPromptSectionId,
  type SystemPromptSectionOverride,
} from "@zcode/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import type { SystemPromptEditorProps } from "./types.js";
import { useSystemPromptSettings } from "./hooks/useSystemPromptSettings.js";
import { SystemPromptContextSwitches } from "./SystemPromptContextSwitches.js";

export function SystemPromptSettingsSection({ hostAvailable = true }: { hostAvailable?: boolean }) {
  const { intl } = useZCodeIntl();
  if (!hostAvailable)
    return (
      <p
        role="status"
        className="rounded-xl border border-border bg-surface p-4 text-ui-base text-foreground-subtle"
      >
        {intl.formatMessage({ id: "settings.systemPrompt.hostUnavailable" })}
      </p>
    );
  return <ConnectedSystemPromptSettingsSection />;
}

function ConnectedSystemPromptSettingsSection() {
  const state = useSystemPromptSettings();
  const { intl } = useZCodeIntl();
  if (state.error)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-destructive-surface p-4 text-ui-base text-destructive-surface-foreground"
      >
        <p className="min-w-0 flex-1">
          {intl.formatMessage({ id: "settings.systemPrompt.loadError" })}
        </p>
        <Button variant="outline" size="sm" onClick={state.retry}>
          {intl.formatMessage({ id: "settings.systemPrompt.retry" })}
        </Button>
      </div>
    );
  if (state.loading || !state.catalog)
    return (
      <p
        role="status"
        className="rounded-xl border border-border bg-surface p-4 text-ui-base text-foreground-subtle"
      >
        {intl.formatMessage({ id: "settings.systemPrompt.loading" })}
      </p>
    );
  return (
    <SystemPromptEditor
      catalog={state.catalog}
      settings={state.settings}
      onSave={state.save}
      preview={state.preview}
    />
  );
}

export function SystemPromptEditor({
  catalog,
  settings,
  onSave,
  preview: previewFull,
}: SystemPromptEditorProps) {
  const { intl } = useZCodeIntl();
  const t = (key: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id: "settings.systemPrompt." + key }, values);
  const [baseline, setBaseline] = useState(settings);
  const [draft, setDraft] = useState(() => settings ?? createDefaultSystemPromptSettings());
  const [selected, setSelected] = useState<SystemPromptSectionId | "custom">("role");
  const [scenarioId, setScenarioId] = useState("");
  const [previewOpen, setPreviewOpen] = useState(false);
  const [chapterDiff, setChapterDiff] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveState, setSaveState] = useState<"idle" | "saved" | "failed">("idle");
  const [saveError, setSaveError] = useState("");
  const dirty =
    JSON.stringify(draft) !== JSON.stringify(baseline ?? createDefaultSystemPromptSettings());
  const conflict = JSON.stringify(settings) !== JSON.stringify(baseline);
  const lastIncomingSettings = useRef(JSON.stringify(settings));
  useEffect(() => {
    const incoming = JSON.stringify(settings);
    if (incoming === lastIncomingSettings.current) return;
    lastIncomingSettings.current = incoming;
    if (!dirty && !saving) {
      setBaseline(settings);
      setDraft(settings ?? createDefaultSystemPromptSettings());
    }
  }, [settings, dirty, saving]);

  const entry = catalog.sections.find((section) => section.id === selected);
  const override = entry ? draft.sections[entry.id] : undefined;
  const mode = override?.mode ?? "default";
  const defaultsChanged =
    override?.baseContent !== undefined && override.baseContent !== entry?.content;
  const scenario = entry?.scenarios.find((item) => item.id === scenarioId) ?? entry?.scenarios[0];
  const preview = entry
    ? scenario
      ? resolveSystemPromptRuntimeSection(draft, entry.id, scenario.template)
      : resolveSystemPromptSection(draft, entry.id, entry.content)
    : "";
  const runtimePreview = scenario?.template.available
    ? [scenario.template.runtimeBefore, scenario.template.runtimeAfter].filter(Boolean).join("\n\n")
    : "";
  const changeChapter = (patch: Partial<SystemPromptSectionOverride>) => {
    if (!entry) return;
    setSaveState("idle");
    setDraft((current) => ({
      ...current,
      sections: {
        ...current.sections,
        [entry.id]: {
          mode: "default",
          content: "",
          baseContent: entry.content,
          ...current.sections[entry.id],
          ...patch,
        },
      },
    }));
  };
  const discard = () => {
    setBaseline(settings);
    setDraft(settings ?? createDefaultSystemPromptSettings());
    setSaveState("idle");
    setSaveError("");
  };
  const save = async () => {
    const parsed = systemPromptSettingsSchema.safeParse(draft);
    if (!parsed.success) {
      setSaveError(t("invalid"));
      setSaveState("failed");
      return;
    }
    setSaving(true);
    setSaveState("idle");
    try {
      const committed = await onSave(parsed.data, baseline);
      setBaseline(committed);
      setDraft(committed);
      setSaveState("saved");
      setSaveError("");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setSaveError(
        message.includes("settings.systemPrompt.conflict") ? t("conflict") : t("saveError"),
      );
      setSaveState("failed");
    } finally {
      setSaving(false);
    }
  };

  return (
    <section data-testid="system-prompt-editor" className="min-w-0 space-y-5">
      <PromptProfileToolbar
        draft={draft}
        catalog={catalog}
        disabled={saving}
        onApply={(value) => {
          setDraft(value);
          setSaveState("idle");
          setSaveError("");
        }}
        onPreview={previewFull ? () => setPreviewOpen(true) : undefined}
      />
      {previewOpen && previewFull ? (
        <PromptPreviewDialog
          draft={draft}
          baseline={baseline ?? createDefaultSystemPromptSettings()}
          preview={previewFull}
          onClose={() => setPreviewOpen(false)}
        />
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        {/* 窄屏大字号下两种模式可能超出一行，允许换行以保留完整选项。 */}
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center gap-1 rounded-lg border border-border p-1"
          aria-label={t("editingMode")}
        >
          {(["sections", "replace"] as const).map((value) => (
            <Button
              key={value}
              variant={draft.mode === value ? "secondary" : "ghost"}
              aria-pressed={draft.mode === value}
              data-testid={"system-prompt-mode-" + value}
              disabled={saving}
              onClick={() => {
                setDraft((current) => ({ ...current, mode: value }));
                setSaveState("idle");
              }}
            >
              {t("mode." + value)}
            </Button>
          ))}
        </div>
      </div>
      <p className="text-ui-base text-foreground-subtle">{t("scope")}</p>
      {conflict && dirty && !saving ? (
        <p
          role="alert"
          className="rounded-lg bg-warning-surface px-3 py-2 text-ui-sm text-warning-surface-foreground"
        >
          {t("conflict")}
        </p>
      ) : null}
      <div className="overflow-clip rounded-xl border border-border bg-card">
        {draft.mode === "replace" ? (
          <div className="space-y-3 p-4">
            <p className="text-ui-base text-foreground-subtle">{t("replaceHint")}</p>
            <label htmlFor="system-prompt-replacement" className="block text-ui-base font-medium">
              {t("replacement")}
            </label>
            <SettingsFormTextarea
              id="system-prompt-replacement"
              data-testid="system-prompt-replacement"
              value={draft.replacement}
              maxLength={64_000}
              disabled={saving}
              className="min-h-80 font-mono text-ui-base compact-web:text-mobile-input-safe"
              onChange={(event) => {
                const replacement = event.target.value;
                setDraft((current) => ({ ...current, replacement }));
                setSaveState("idle");
              }}
            />
            <p className="text-ui-sm text-foreground-subtle">
              {t("chars", { count: draft.replacement.length })}
            </p>
            <SystemPromptContextSwitches
              catalog={catalog}
              settings={draft}
              disabled={saving}
              preview={previewFull}
              onChange={(id, enabled) => {
                setDraft((current) => ({
                  ...current,
                  sections: {
                    ...current.sections,
                    [id]: { mode: enabled ? "default" : "disabled", content: "" },
                  },
                }));
                setSaveState("idle");
              }}
            />
          </div>
        ) : (
          <div className="grid min-w-0 md:grid-cols-[12rem_minmax(0,1fr)]">
            <PromptChapterNavigation
              catalog={catalog}
              draft={draft}
              selected={selected}
              disabled={saving}
              onSelect={(value) => {
                setSelected(value);
                setScenarioId("");
                setChapterDiff(false);
              }}
            />
            <div className="min-w-0 space-y-4 p-4">
              {selected === "custom" ? (
                <div className="space-y-4">
                  <h3 className="text-ui-lg font-medium">{t("customChapters")}</h3>
                  <p className="text-ui-base text-foreground-subtle">{t("customHint")}</p>
                  {draft.customSections.map((custom, index) => (
                    <div key={custom.id} className="space-y-2 rounded-lg border border-border p-3">
                      <div className="flex items-center gap-2">
                        <Input
                          aria-label={t("customTitle", { index: index + 1 })}
                          value={custom.title}
                          disabled={saving}
                          maxLength={80}
                          className="text-ui-base compact-web:text-mobile-input-safe"
                          onChange={(event) => {
                            const title = event.target.value;
                            setDraft((current) => ({
                              ...current,
                              customSections: current.customSections.map((item) =>
                                item.id === custom.id ? { ...item, title } : item,
                              ),
                            }));
                          }}
                        />
                        <Button
                          variant="ghost"
                          size="icon"
                          disabled={saving}
                          aria-label={t("removeChapter")}
                          onClick={() =>
                            setDraft((current) => ({
                              ...current,
                              customSections: current.customSections.filter(
                                (item) => item.id !== custom.id,
                              ),
                            }))
                          }
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      </div>
                      <SettingsFormTextarea
                        aria-label={t("customBody", { index: index + 1 })}
                        value={custom.content}
                        disabled={saving}
                        maxLength={32_000}
                        className="min-h-40 font-mono text-ui-base compact-web:text-mobile-input-safe"
                        onChange={(event) => {
                          const content = event.target.value;
                          setDraft((current) => ({
                            ...current,
                            customSections: current.customSections.map((item) =>
                              item.id === custom.id ? { ...item, content } : item,
                            ),
                          }));
                        }}
                      />
                    </div>
                  ))}
                  <Button
                    variant="outline"
                    disabled={saving || draft.customSections.length >= 12}
                    onClick={() =>
                      setDraft((current) => ({
                        ...current,
                        customSections: [
                          ...current.customSections,
                          { id: crypto.randomUUID(), title: t("newChapter"), content: "" },
                        ],
                      }))
                    }
                  >
                    <Plus className="size-4" />
                    {t("addChapter")}
                  </Button>
                </div>
              ) : entry ? (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-1">
                      <h3 className="text-ui-lg font-medium">{t("chapter." + entry.id)}</h3>
                      <p className="text-ui-sm text-foreground-subtle">
                        {t(
                          entry.generated
                            ? "editor.generated"
                            : entry.runtime
                              ? "editor.mixed"
                              : "editor.rule",
                        )}
                      </p>
                    </div>
                    <Button
                      variant="ghost"
                      disabled={saving || !override}
                      data-testid="system-prompt-reset-chapter"
                      onClick={() =>
                        setDraft((current) => {
                          const sections = { ...current.sections };
                          delete sections[entry.id];
                          return { ...current, sections };
                        })
                      }
                    >
                      <RotateCcw className="size-4" />
                      {t("resetChapter")}
                    </Button>
                  </div>
                  {!entry.generated ? (
                    <PromptChapterTemplates
                      sectionId={entry.id}
                      draft={draft}
                      catalog={catalog}
                      disabled={saving}
                      onApply={(value) => {
                        setDraft(value);
                        setSaveState("idle");
                        setSaveError("");
                      }}
                    />
                  ) : null}
                  <div className="flex flex-wrap items-center gap-3">
                    <Select
                      value={mode}
                      disabled={saving}
                      onValueChange={(value) => {
                        const nextMode = value as SystemPromptSectionOverride["mode"];
                        changeChapter({
                          mode: nextMode,
                          ...(nextMode === "replace" && !override?.content
                            ? { content: entry.content }
                            : {}),
                        });
                      }}
                    >
                      <SelectTrigger
                        aria-label={t("chapterMode")}
                        data-testid="system-prompt-chapter-mode"
                        className="w-40"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(entry.generated
                          ? ["default", "disabled"]
                          : ["default", "append", "replace", "disabled"]
                        ).map((value) => (
                          <SelectItem key={value} value={value}>
                            {t(
                              entry.runtime && (value === "replace" || value === "disabled")
                                ? "ruleMode." + value
                                : "chapterMode." + value,
                            )}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <span className="text-ui-sm text-foreground-subtle">
                      {t(entry.injectionTarget === "system" ? "systemLayer" : "userContextLayer")}
                    </span>
                  </div>
                  {entry.generated ? (
                    <p className="text-ui-base text-foreground-subtle">
                      {t("generated." + entry.id)}
                    </p>
                  ) : (
                    <>
                      {["memory", "desktop_context", "session_guidance", "output_style"].includes(
                        entry.id,
                      ) ? (
                        <p className="text-ui-sm text-foreground-subtle">
                          {t("condition." + entry.id, {
                            variable:
                              entry.id === "memory" ? "{{memoryRoot}}" : "{{genUiOutputDirectory}}",
                          })}
                        </p>
                      ) : null}
                      {mode === "append" || mode === "replace" ? (
                        <div className="space-y-2">
                          <label
                            htmlFor="system-prompt-chapter-content"
                            className="block text-ui-base font-medium"
                          >
                            {t("customContent")}
                          </label>
                          <SettingsFormTextarea
                            id="system-prompt-chapter-content"
                            data-testid="system-prompt-chapter-content"
                            value={override?.content ?? ""}
                            maxLength={32_000}
                            disabled={saving}
                            className="min-h-64 font-mono text-ui-base compact-web:text-mobile-input-safe"
                            onChange={(event) => changeChapter({ content: event.target.value })}
                          />
                        </div>
                      ) : null}
                    </>
                  )}
                  <div className="space-y-3">
                    {entry.scenarios.length > 0 ? (
                      <div className="space-y-2">
                        <label
                          className="text-ui-base font-medium"
                          htmlFor="prompt-preview-scenario"
                        >
                          {t("scenario")}
                        </label>
                        <Select value={scenario?.id} onValueChange={setScenarioId}>
                          <SelectTrigger
                            id="prompt-preview-scenario"
                            data-testid="system-prompt-scenario"
                            className="w-full sm:w-64"
                          >
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {entry.scenarios.map((item) => (
                              <SelectItem key={item.id} value={item.id}>
                                {t("scenario." + item.id)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        <p className="text-ui-sm text-foreground-subtle">{t("scenarioHint")}</p>
                      </div>
                    ) : null}
                    {entry.runtime ? (
                      <details className="group overflow-hidden rounded-lg border border-border">
                        <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-ui-base font-medium marker:hidden [&::-webkit-details-marker]:hidden">
                          <ChevronRight
                            className="size-3.5 shrink-0 text-foreground-subtle transition-transform group-open:rotate-90"
                            aria-hidden="true"
                          />
                          <span>{t("runtimeContent")}</span>
                        </summary>
                        <pre
                          data-testid="system-prompt-runtime"
                          className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono text-ui-sm leading-relaxed"
                        >
                          {runtimePreview || t("notInjectedInScenario")}
                        </pre>
                      </details>
                    ) : null}
                    <div className="flex flex-wrap justify-between gap-2">
                      <h4 className="text-ui-base font-medium">{t("preview")}</h4>
                      {!entry.generated ? (
                        <span className="text-ui-sm text-foreground-subtle">
                          {t("chars", { count: preview.length })}
                        </span>
                      ) : null}
                    </div>
                    <pre
                      data-testid="system-prompt-preview"
                      data-preview-state={
                        entry.generated
                          ? mode === "disabled"
                            ? "excluded"
                            : "generated"
                          : preview
                            ? "content"
                            : "excluded"
                      }
                      className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-surface p-3 font-mono text-ui-sm leading-relaxed"
                    >
                      {entry.generated
                        ? t(mode === "disabled" ? "notInjected" : "runtimeGenerated")
                        : scenario && !scenario.template.available
                          ? t("notInjectedInScenario")
                          : preview || t(mode === "disabled" ? "notInjected" : "emptyDefault")}
                    </pre>
                  </div>
                  {entry.generated ? (
                    <PromptGeneratedDetails
                      id={entry.id}
                      enabled={mode !== "disabled"}
                      preview={previewFull}
                    />
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        aria-pressed={chapterDiff}
                        onClick={() => setChapterDiff((value) => !value)}
                      >
                        {t("editor.defaultDiff")}
                      </Button>
                      {chapterDiff ? (
                        <PromptTextDiff
                          before={
                            scenario
                              ? resolveSystemPromptRuntimeSection(
                                  createDefaultSystemPromptSettings(),
                                  entry.id,
                                  scenario.template,
                                )
                              : entry.content
                          }
                          after={preview}
                          beforeLabel={t("defaultContent")}
                          afterLabel={t("preview")}
                        />
                      ) : null}
                    </>
                  )}
                  {!entry.generated ? (
                    <>
                      {/* 默认状态曾同时展开两份相同正文；原文作为按需对照，切章后恢复折叠。 */}
                      <details
                        key={entry.id}
                        data-testid="system-prompt-default-source"
                        className="group overflow-hidden rounded-lg border border-border"
                      >
                        <summary
                          data-testid="system-prompt-default-toggle"
                          className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-ui-base font-medium marker:hidden [&::-webkit-details-marker]:hidden"
                        >
                          <ChevronRight
                            className="size-3.5 shrink-0 text-foreground-subtle transition-transform group-open:rotate-90"
                            aria-hidden="true"
                          />
                          <span>{t("defaultContent")}</span>
                        </summary>
                        <pre
                          data-testid="system-prompt-default"
                          className="max-h-80 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono text-ui-sm leading-relaxed"
                        >
                          {entry.content || t("emptyDefault")}
                        </pre>
                      </details>
                      {defaultsChanged ? (
                        <details className="group overflow-hidden rounded-lg border border-border bg-warning-surface/40">
                          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 text-ui-base text-warning-surface-foreground marker:hidden [&::-webkit-details-marker]:hidden">
                            <ChevronRight
                              className="size-3.5 shrink-0 transition-transform group-open:rotate-90"
                              aria-hidden="true"
                            />
                            <span>{t("defaultsChanged")}</span>
                          </summary>
                          <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words px-3 pb-3 font-mono text-ui-sm">
                            {override?.baseContent}
                          </pre>
                        </details>
                      ) : null}
                    </>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        )}
        <div className="sticky bottom-0 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-card px-4 py-3">
          <div className="mr-auto min-w-0">
            {saveState === "failed" ? (
              <span role="alert" className="text-ui-sm text-destructive">
                {saveError}
              </span>
            ) : (
              <span
                role="status"
                className={
                  saveState === "saved" && !dirty
                    ? "text-ui-sm text-success"
                    : "text-ui-sm text-foreground-subtle"
                }
              >
                {t(dirty ? "unsaved" : saveState === "saved" ? "saved" : "savedConfig")}
              </span>
            )}
          </div>
          <Button variant="outline" disabled={saving || (!dirty && !conflict)} onClick={discard}>
            {t(conflict ? "reload" : "discard")}
          </Button>
          <Button
            disabled={saving || !dirty || conflict}
            data-testid="system-prompt-save"
            onClick={() => void save()}
          >
            {t(saving ? "saving" : "save")}
          </Button>
        </div>
      </div>
    </section>
  );
}
