import { WebRemoteControlBrand } from "#src/web-remote-control/ui/webRemoteControlBrand.js";
import { useState } from "react";
import { Button } from "@zcode/ui/button";
import { parseWebRemoteControlExternalQrParams } from "@zcode/shared";

export function WebRemoteControlScanPage({
  locale,
  onConnect,
}: {
  locale: "zh-CN" | "en-US";
  onConnect?: (params: URLSearchParams) => void;
}) {
  const zh = locale === "zh-CN";
  const [link, setLink] = useState("");
  const [error, setError] = useState(false);
  return (
    // OpenZWork(OZ-F010)：根节点不滚动。出错后表单可能高于视口，只在有剩余空间时居中。
    <main className="flex h-dvh items-start justify-center overflow-y-auto bg-background px-4 py-8 text-foreground">
      <section className="my-auto w-full max-w-sm rounded-xl border border-card-border bg-card p-5 shadow-sm">
        <WebRemoteControlBrand className="mb-2" />
        <h1 className="text-ui-lg font-medium">
          {zh ? "请扫描桌面二维码" : "Scan the desktop QR code"}
        </h1>
        <p className="mt-2 text-ui-xs leading-6 text-foreground-subtle">
          {zh
            ? "在电脑端开启远程控制，扫描二维码或粘贴连接链接。"
            : "Start remote control on your computer, then scan the QR code or paste its connection link."}
        </p>
        {onConnect ? (
          <form
            className="mt-4 space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              try {
                const url = new URL(link.trim());
                if (
                  !["http:", "https:"].includes(url.protocol) ||
                  !parseWebRemoteControlExternalQrParams(url.searchParams)
                )
                  throw new Error("Invalid link");
                onConnect(url.searchParams);
              } catch {
                setError(true);
              }
            }}
          >
            {/* 修复原因：border-input 在深浅主题与 bg-card 同色导致边框隐形，focus-visible:ring-ring 未定义且被全局清除，space-y-1 对裸文本节点无效。 */}
            <label className="flex flex-col gap-1.5 text-ui-sm font-medium text-foreground">
              <span>{zh ? "桌面连接链接" : "Desktop connection link"}</span>
              <textarea
                className="w-full resize-none rounded-lg border border-input-border bg-input px-3 py-2 font-mono text-ui-base text-foreground shadow-none placeholder:text-foreground-subtlest hover:border-input-border-hover focus-visible:border-input-border-focused focus-visible:bg-input-focused compact-web:text-mobile-input-safe"
                rows={3}
                value={link}
                placeholder="https://.../remote/?sid=..."
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  setLink(event.target.value);
                  setError(false);
                }}
              />
            </label>
            {error ? (
              <p
                role="alert"
                className="rounded-lg bg-destructive-surface px-3 py-2 text-ui-sm text-destructive-surface-foreground"
              >
                {zh
                  ? "请粘贴桌面远程控制面板复制的完整链接。"
                  : "Paste the complete link copied from the desktop remote control panel."}
              </p>
            ) : null}
            <Button className="w-full compact-web:h-10" size="lg" type="submit" disabled={!link.trim()}>
              {zh ? "连接" : "Connect"}
            </Button>
          </form>
        ) : null}
      </section>
    </main>
  );
}
