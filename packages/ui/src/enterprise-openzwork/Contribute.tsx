import { useState } from "react";
import {
  ENTERPRISE_MAX_POST_BYTES,
  type EnterpriseContribution,
} from "@zcode/shared/enterprise-protocol";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog.js";
import { useEnterpriseMessage } from "./useEnterpriseSync.js";
import type { ActionProps, Current } from "./contract.js";

const choices = ["skills", "agents", "commands", "prompts"] as const;

export function Contribute({ service, current, busy, run }: ActionProps & { current: Current }) {
  const t = useEnterpriseMessage();
  const [target, setTarget] = useState<Current>();
  const [name, setName] = useState("");
  const [category, setCategory] = useState<EnterpriseContribution["category"]>("skills");
  const [content, setContent] = useState("");
  const [failed, setFailed] = useState(false);
  const draft: EnterpriseContribution = { schemaVersion: 1, category, name: name.trim(), content };
  const tooLarge =
    new TextEncoder().encode(JSON.stringify(draft)).byteLength > ENTERPRISE_MAX_POST_BYTES;
  const submit = async () => {
    if (!target || !draft.name || !content.trim() || tooLarge) return;
    const accepted = await run(async () => {
      await service.contribute(draft, target.generation);
    }, "submitted");
    if (accepted) {
      setTarget(undefined);
      setName("");
      setContent("");
    }
    setFailed(!accepted);
  };
  return (
    <>
      <Button
        variant="outline"
        disabled={busy}
        onClick={() => {
          setFailed(false);
          setTarget(current);
        }}
      >
        {t("contribute")}
      </Button>
      <Dialog
        open={!!target}
        onOpenChange={(open) => {
          if (!open && !busy) setTarget(undefined);
        }}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t("submitTo", { name: target?.name ?? "" })}</DialogTitle>
            <DialogDescription>{t("submitHint")}</DialogDescription>
          </DialogHeader>
          <Select
            value={category}
            disabled={busy}
            onValueChange={(value) => {
              const match = choices.find((key) => key === value);
              if (match) setCategory(match);
            }}
          >
            <SelectTrigger aria-label={t("kind")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {choices.map((key) => (
                <SelectItem key={key} value={key}>
                  {t("kind." + key)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Input
            aria-label={t("name")}
            placeholder={t("name")}
            maxLength={256}
            value={name}
            disabled={busy}
            onChange={(e) => setName(e.target.value)}
          />
          <Textarea
            className="max-h-64 min-h-36 overflow-y-auto font-mono"
            aria-label={t("body")}
            placeholder={category === "skills" ? "SKILL.md" : t("body")}
            maxLength={524288}
            disabled={busy}
            value={content}
            onChange={(e) => setContent(e.target.value)}
          />
          {(failed || tooLarge) && (
            <p role="alert" className="text-ui-sm text-destructive">
              {t(tooLarge ? "submitSize" : "submitError")}
            </p>
          )}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setTarget(undefined)}>
              {t("cancel")}
            </Button>
            <Button
              disabled={!draft.name || !content.trim() || busy || tooLarge}
              onClick={() => void submit()}
            >
              {t("submit")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
