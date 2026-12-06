import type { ComponentProps, ReactNode } from "react";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { cn } from "@/components/lib/utils.js";

// Zbot 原生设置共用的版式：分区标题、卡片行、字段和状态行。
// 层级沿用插件详情页（h2 分区 → h3 小节）与设置页卡片行（rounded-xl、px-4 py-3、行间 border-t），
// 窄窗口时控件换到文字下方。

export function ZbotSubsection({
  title,
  description,
  headingId,
  action,
  children,
  className,
  ...rest
}: Omit<ComponentProps<"section">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  headingId?: string;
  action?: ReactNode;
}) {
  return (
    <section aria-labelledby={headingId} className={cn("grid min-w-0 gap-3", className)} {...rest}>
      <div className="flex min-w-0 items-start justify-between gap-4">
        <div className="min-w-0">
          <h3 id={headingId} className="text-ui-base font-medium text-foreground">
            {title}
          </h3>
          {description ? (
            <p className="mt-1 text-ui-sm text-foreground-subtle">{description}</p>
          ) : null}
        </div>
        {action ? <div className="flex shrink-0 items-center pt-0.5">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function ZbotCard({ className, ...rest }: ComponentProps<"div">) {
  return (
    <div
      className={cn("min-w-0 overflow-hidden rounded-xl border border-border bg-card", className)}
      {...rest}
    />
  );
}

export function ZbotRow({ className, ...rest }: ComponentProps<"div">) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-4 py-3 first:border-t-0",
        className,
      )}
      {...rest}
    />
  );
}

/** 行内的文字列：至少 12rem，放不下控件时控件整体换行。 */
export function ZbotRowText({ title, meta }: { title: ReactNode; meta?: ReactNode }) {
  return (
    <div className="min-w-0 flex-[999_1_12rem]">
      <div className="text-ui-base break-words text-foreground">{title}</div>
      {meta ? (
        <div className="mt-0.5 text-ui-sm break-words text-foreground-subtle">{meta}</div>
      ) : null}
    </div>
  );
}

export function ZbotField({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <label htmlFor={htmlFor} className="text-ui-base font-medium text-foreground">
        {label}
      </label>
      {children}
      {hint ? <p className="text-ui-sm text-foreground-subtle">{hint}</p> : null}
    </div>
  );
}

/** 小 bot 状态等短标记，与权限区块的状态标签同一样式。 */
export function ZbotTag({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 shrink-0 items-center rounded-sm bg-tag px-1.5 text-ui-xs font-medium text-foreground-subtle">
      {children}
    </span>
  );
}

export interface ZbotStatusMessage {
  text: string;
  error: boolean;
  code?: string;
}

/** 保存结果与错误：成功用次级文字，失败用 destructive 文字；为空时不占位。 */
export function ZbotStatus({
  message,
  className,
  ...rest
}: ComponentProps<"p"> & { message: ZbotStatusMessage | null }) {
  const { intl, locale } = useZCodeIntl();
  const localized =
    message?.code && !locale.startsWith("zh")
      ? intl.formatMessage({ id: message.code })
      : undefined;
  return (
    <p
      role="status"
      className={cn(
        "min-w-0 text-ui-sm break-words empty:hidden",
        message?.error ? "text-destructive" : "text-foreground-subtle",
        className,
      )}
      {...rest}
    >
      {localized && localized !== message?.code ? localized : (message?.text ?? "")}
    </p>
  );
}

export function zbotErrorMessage(error: unknown): ZbotStatusMessage {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const key =
    code === "not-granted"
      ? "zbot.settings.error.grant"
      : code === "forbidden"
        ? "zbot.settings.error.access"
        : code === "invalid-input"
          ? "zbot.settings.error.input"
          : typeof code === "string" && code.startsWith("zbot.settings.error.")
            ? code
            : undefined;
  return { text: error instanceof Error ? error.message : String(error), error: true, code: key };
}
