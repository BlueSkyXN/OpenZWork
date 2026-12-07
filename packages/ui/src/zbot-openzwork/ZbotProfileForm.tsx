import { useEffect, useState } from "react";
import type { IZbotService, ZbotProfile } from "@/zbot-openzwork/contract.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useZCodeIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

/** 核心助理资料：保存时核对读取时的修订号，别处已保存时载入最新内容。 */
export function ZbotProfileForm({
  service,
  assistantId = "core",
}: {
  service: IZbotService;
  assistantId?: string;
}) {
  const { intl } = useZCodeIntl();
  const [profile, setProfile] = useState<ZbotProfile | null>(null);
  const [draft, setDraft] = useState({ name: "", role: "", memory: "" });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let active = true;
    service
      .getProfile(assistantId)
      .then((loaded) => {
        if (!active) return;
        setProfile(loaded);
        setDraft({ name: loaded.name, role: loaded.role, memory: loaded.memory });
      })
      .catch((error) => logger.warn("[zbot] profile unavailable", error));
    return () => {
      active = false;
    };
  }, [service, assistantId]);

  if (!profile) return null;
  const save = async () => {
    setSaving(true);
    try {
      const result = await service.saveProfile({
        assistantId,
        ...draft,
        revision: profile.revision,
      });
      setProfile(result.profile);
      if (result.status === "conflict") {
        setDraft({
          name: result.profile.name,
          role: result.profile.role,
          memory: result.profile.memory,
        });
        toast(intl.formatMessage({ id: "zbot.profile.conflict" }), { variant: "warning" });
      } else {
        toast(intl.formatMessage({ id: "zbot.profile.saved" }), { variant: "success" });
      }
    } catch (error) {
      logger.warn("[zbot] profile save failed", error);
      toast(intl.formatMessage({ id: "zbot.error.unavailable" }), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };
  const field = (key: "name" | "role" | "memory") => ({
    value: draft[key],
    onChange: (event: { target: { value: string } }) =>
      setDraft((current) => ({ ...current, [key]: event.target.value })),
  });
  return (
    <form
      className="flex flex-col gap-3 px-2 py-2"
      data-testid="zbot-profile-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="zbot-profile-name">{intl.formatMessage({ id: "zbot.profile.name" })}</Label>
        <Input id="zbot-profile-name" {...field("name")} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="zbot-profile-role">{intl.formatMessage({ id: "zbot.profile.role" })}</Label>
        <Textarea id="zbot-profile-role" rows={3} {...field("role")} />
      </div>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="zbot-profile-memory">
          {intl.formatMessage({ id: "zbot.profile.memory" })}
        </Label>
        <Textarea id="zbot-profile-memory" rows={3} {...field("memory")} />
      </div>
      <div className="flex justify-end">
        <Button
          type="submit"
          disabled={
            saving ||
            (assistantId !== "core" &&
              (!draft.name.trim() ||
                draft.name.length > 120 ||
                !draft.role.trim() ||
                draft.role.length > 12000))
          }
        >
          {intl.formatMessage({ id: "zbot.profile.save" })}
        </Button>
      </div>
    </form>
  );
}
