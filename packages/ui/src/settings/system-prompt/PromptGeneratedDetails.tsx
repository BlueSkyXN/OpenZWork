import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import {
  createDefaultSystemPromptSettings,
  DEFAULT_SYSTEM_PROMPT_PREVIEW_SCENARIO,
  type SystemPromptPreviewParams,
  type SystemPromptPreviewResult,
  type SystemPromptSectionId,
} from "@zcode/shared";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";

export function PromptGeneratedDetails({
  id,
  enabled,
  preview,
}: {
  id: SystemPromptSectionId;
  enabled: boolean;
  preview?: (params: SystemPromptPreviewParams) => Promise<SystemPromptPreviewResult>;
}) {
  const { intl } = useZCodeIntl();
  const t = (key: string) => intl.formatMessage({ id: `settings.systemPrompt.editor.${key}` });
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{ id: string; text?: string; error?: boolean } | null>(null);
  useEffect(() => {
    if (!open || !preview) return;
    let current = true;
    void preview({
      settings: createDefaultSystemPromptSettings(),
      scenario: DEFAULT_SYSTEM_PROMPT_PREVIEW_SCENARIO,
    }).then(
      (result) => {
        const sources =
          id === "system_context"
            ? ["system_context", "session_context"]
            : id === "env_info"
              ? ["env_info", "model"]
              : [id];
        if (current)
          setState({
            id,
            text: result.after.blocks
              .filter((block) => sources.includes(block.source))
              .map((block) => block.content)
              .join("\n\n"),
          });
      },
      () => {
        if (current) setState({ id, error: true });
      },
    );
    return () => {
      current = false;
    };
  }, [id, open, preview]);
  return (
    <details
      data-testid={`system-prompt-generated-${id}`}
      className="group overflow-hidden rounded-lg border border-border p-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-sm font-medium text-foreground marker:hidden [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3.5 shrink-0 text-foreground-subtle transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        <span>{t("expandExample")}</span>
      </summary>
      <p className="my-2 text-ui-sm text-foreground-subtle">
        {t(enabled ? "exampleSource" : "disabledExample")}
      </p>
      {!preview || (state?.id === id && state.error) ? (
        <p
          role="alert"
          className="rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
        >
          {t("previewError")}
        </p>
      ) : state?.id !== id ? (
        <p role="status" className="text-ui-sm text-foreground-subtle">
          {t("loading")}
        </p>
      ) : (
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface p-2.5 font-mono text-ui-sm">
          {state.text || t("emptyContext")}
        </pre>
      )}
    </details>
  );
}
