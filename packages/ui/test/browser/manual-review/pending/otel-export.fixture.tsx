import { createRoot } from "react-dom/client";
import type { Locale } from "@zcode/shared";
import { connectViaWebSocket } from "@zcode/client";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { OtelSettings } from "@/otel-export/index.js";
import { SettingsSearch } from "@/settings-search/index.js";
import { createSettingsPageConfig } from "@/settings/settingsPageConfig.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const dark = params.get("theme") === "dark";
document.documentElement.className = dark ? "dark theme-zai-dark" : "light theme-zai-light";

const url = new URL("/otel-fixture", location.href);
url.protocol = "ws:";
url.search = location.search;
const { otelExportService: service } = await connectViaWebSocket(url.href);
if (!service) throw new Error("普通 Web 缺少 OpenTelemetry 设置服务");

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={(params.get("locale") ?? "zh-CN") as Locale}>
    <main className="mx-auto max-w-4xl p-4">
      {params.has("search") ? (
        <SettingsSearch
          sections={createSettingsPageConfig().settingsSections}
          availability={{
            desktop: false,
            macDesktop: false,
            windowsHost: false,
            tray: false,
            notWindows: true,
            computerUse: false,
            otel: params.get("search") === "local",
          }}
          onSelect={() => {}}
        />
      ) : (
        <OtelSettings service={service} />
      )}
    </main>
  </ZCodeIntlProvider>,
);
