import { useEffect, useId, useState } from "react";
import type { IZbotService, ZbotSoul } from "@/zbot-openzwork/contract.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/**
 * 助理的 SOUL.md：本人在这里改，助理也可以按本人的话自己改。保存时核对读取时的修订号，
 * 别处（包括助理本人）刚改过时载入最新内容，不覆盖。小 bot 另有名册里的名字。
 */
export function ZbotSoulForm({
  service,
  assistantId = "core",
}: {
  service: IZbotService;
  assistantId?: string;
}) {
  const { intl } = useZCodeIntl();
  const fieldId = useId();
  const [soul, setSoul] = useState<ZbotSoul | null>(null);
  const [draft, setDraft] = useState({ name: "", content: "" });
  const [saving, setSaving] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const companion = assistantId !== "core";

  useEffect(() => {
    let active = true;
    setLoadFailed(false);
    setSoul(null);
    service
      .getSoul(assistantId)
      .then((loaded) => {
        if (!active) return;
        setSoul(loaded);
        setDraft({ name: loaded.name, content: loaded.content });
      })
      .catch((error) => {
        if (!active) return;
        logger.warn("[zbot] soul unavailable", error);
        setLoadFailed(true);
      });
    return () => {
      active = false;
    };
  }, [service, assistantId, attempt]);

  if (loadFailed)
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
      >
        <span>{intl.formatMessage({ id: "zbot.error.unavailable" })}</span>
        <Button variant="outline" size="sm" onClick={() => retry((value) => value + 1)}>
          {intl.formatMessage({ id: "common.retry" })}
        </Button>
      </div>
    );
  if (!soul) return null;
  const save = async () => {
    setSaving(true);
    try {
      const result = await service.saveSoul({
        assistantId,
        ...(companion ? { name: draft.name } : {}),
        content: draft.content,
        revision: soul.revision,
      });
      setSoul(result.soul);
      if (result.status === "conflict") {
        setDraft({ name: result.soul.name, content: result.soul.content });
        toast(intl.formatMessage({ id: "zbot.soul.conflict" }), { variant: "warning" });
      } else {
        toast(intl.formatMessage({ id: "zbot.soul.saved" }), { variant: "success" });
      }
    } catch (error) {
      logger.warn("[zbot] soul save failed", error);
      toast(intl.formatMessage({ id: "zbot.error.unavailable" }), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };
  const invalid =
    draft.content.length > 12000 || (companion && (!draft.name.trim() || draft.name.length > 120));
  return (
    <form
      className="flex flex-col gap-3"
      data-testid="zbot-soul-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (!saving && !invalid) void save();
      }}
    >
      {/* 修复原因：改用语义次要文本令牌 text-foreground-subtle 并使用 useId 避免多助理表单 ID 冲突。 */}
      <p className="text-ui-sm text-foreground-subtle">
        {intl.formatMessage({ id: "zbot.soul.description" })}
      </p>
      {companion ? (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${fieldId}-name`}>{intl.formatMessage({ id: "zbot.soul.name" })}</Label>
          <Input
            id={`${fieldId}-name`}
            size="lg"
            className="compact-web:text-mobile-input-safe"
            value={draft.name}
            onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-1.5">
        <Label htmlFor={`${fieldId}-content`}>SOUL.md</Label>
        <SettingsFormTextarea
          id={`${fieldId}-content`}
          data-testid="zbot-soul-content"
          rows={8}
          className="font-mono compact-web:text-mobile-input-safe"
          value={draft.content}
          onChange={(event) => setDraft((current) => ({ ...current, content: event.target.value }))}
        />
      </div>
      <div className="flex justify-end">
        <Button type="submit" size="lg" data-testid="zbot-soul-save" disabled={saving || invalid}>
          {intl.formatMessage({ id: "zbot.soul.save" })}
        </Button>
      </div>
    </form>
  );
}
