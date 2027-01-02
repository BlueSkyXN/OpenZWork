import { useState } from "react";
import { Files, MessageSquareText } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { FileDisplayIcon, resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import { deliveryKey, useZbotDeliveryFiles } from "./useZbotDeliveryFiles.js";
import type { ZbotWorkspaceState } from "./useZbotWorkspace.js";

const FOLDED = 3;

export function ZbotDeliveryFiles({ state }: { state: ZbotWorkspaceState }) {
  const { intl, locale } = useZCodeIntl();
  const [expanded, setExpanded] = useState(false);
  const { data, preview } = useZbotDeliveryFiles(state);
  const t = (key: string, values?: Record<string, string | number>) =>
    intl.formatMessage({ id: "zbot.files." + key }, values);
  if (data === undefined || (data && !data.files.length && !data.partial)) return null;
  const files = data?.files ?? [];
  const names = new Map<string, number>();
  for (const file of files) {
    const name = file.relativePath.split("/").at(-1)!;
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return (
    <section className="min-w-0 space-y-1.5" data-testid="zbot-deliveries">
      <div className="flex items-center justify-between gap-2">
        <h3 className="flex min-w-0 items-center gap-2 text-ui-base font-medium">
          <Files className="size-4 shrink-0" />
          {t("recent")}
        </h3>
        {files.length > FOLDED && (
          <Button
            size="sm"
            variant="ghost"
            className="h-auto min-h-7 shrink-0 px-1.5 text-ui-sm text-foreground-subtle"
            data-testid="zbot-delivery-more"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t("less") : t("more", { count: files.length })}
          </Button>
        )}
      </div>
      {files.length > 0 && (
        <ul className="min-w-0">
          {files.slice(0, expanded ? files.length : FOLDED).map((file) => {
            const { fileName, fileIconSrc } = resolveFileDisplayDescriptor(file.path);
            const origin =
              file.source === "assistant" ? file.title : t("delegated", { name: file.title });
            const folder =
              (names.get(fileName) ?? 0) > 1
                ? file.relativePath.split("/").slice(0, -1).join("/")
                : "";
            const sourceLabel = folder ? origin + " · " + folder : origin;
            const time = new Date(file.modifiedAt);
            const today = time.toDateString() === new Date().toDateString();
            const when = new Intl.DateTimeFormat(
              locale,
              today ? { hour: "2-digit", minute: "2-digit" } : { month: "short", day: "numeric" },
            ).format(time);
            return (
              <li
                key={deliveryKey(file)}
                className="group flex min-w-0 items-center gap-1 rounded-lg transition-colors hover:bg-hover"
              >
                {/* 修复原因：styles.css 全局禁用 outline 且未定义 --color-ring，改用语义悬停背景表现焦点。 */}
                <button
                  type="button"
                  data-testid="zbot-delivery-file"
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg py-2 pl-1 text-left focus-visible:bg-hover"
                  aria-label={t("open", { name: file.relativePath }) + " · " + origin}
                  title={file.relativePath}
                  onClick={() => void preview(file)}
                >
                  <FileDisplayIcon src={fileIconSrc} size={22} className="shrink-0" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui-base">{fileName}</span>
                    <span className="mt-0.5 flex min-w-0 items-center gap-1 text-ui-sm text-foreground-subtle">
                      <span className="truncate">{sourceLabel}</span>
                      <span aria-hidden="true">·</span>
                      <time className="shrink-0 tabular-nums" dateTime={time.toISOString()}>
                        {when}
                      </time>
                    </span>
                  </span>
                </button>
                <Button
                  variant="ghost"
                  size="icon-md"
                  className="size-8 shrink-0 text-foreground-subtle compact-web:size-10"
                  data-testid="zbot-delivery-source"
                  title={t("source", { name: file.title })}
                  aria-label={t("source", { name: file.title }) + " · " + file.relativePath}
                  onClick={() => void state.open(file.session)}
                >
                  <MessageSquareText className="size-4" />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {(!data || data.partial) && (
        <p role="status" className="pl-6 text-ui-sm text-foreground-subtle">
          {t(data ? "partial" : "failed")}
        </p>
      )}
    </section>
  );
}
