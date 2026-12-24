import { createRoot } from "react-dom/client";
import type { Locale } from "@zcode/shared";
import type { IOtelExportService } from "@zcode/services";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { OtelSettings } from "@/otel-export/index.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const dark = params.get("theme") === "dark";
document.documentElement.className = dark ? "dark theme-zai-dark" : "light theme-zai-light";

async function invoke(method: string, value?: unknown) {
  const response = await fetch("/otel-fixture/" + method, {
    method: "POST",
    body: JSON.stringify(value ?? {}),
    headers: { "content-type": "application/json" },
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}
const service: IOtelExportService = {
  getState: () => invoke("getState"),
  testConnection: (edit) => invoke("testConnection", edit),
  save: (edit) => invoke("save", edit),
};

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale={(params.get("locale") ?? "zh-CN") as Locale}>
    <main className="mx-auto max-w-4xl p-4">
      <OtelSettings service={service} />
    </main>
  </ZCodeIntlProvider>,
);
