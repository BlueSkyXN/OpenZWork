import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { ProviderModelDiscoveryDialog } from "@/model-discovery/index.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const dark = params.has("dark");
document.documentElement.className = dark ? "dark theme-zai-dark" : "theme-zai-light";
if (params.has("desktop")) document.documentElement.classList.add("platform-mac-desktop");

const services = {
  providerSettingsService: {
    discoverModels: async () => ({
      ok: true,
      models: Array.from({ length: 35 }, (_, i) => ({
        modelId: "example-" + i,
        configComplete: true,
      })),
      truncated: params.has("truncated"),
    }),
    resolveModelConfig: async () => ({ issues: [], effectiveConfig: {}, inheritedConfig: {} }),
  },
};

function Fixture() {
  const [open, setOpen] = useState(true);
  const [saved, setSaved] = useState<string[]>([]);
  return (
    <ZCodeIntlProvider initialLocale={params.has("en") ? "en-US" : "zh-CN"}>
      <ServiceProvider services={services as never}>
        <main className="h-full bg-background text-foreground">
          <ProviderModelDiscoveryDialog
            open={open}
            onOpenChange={setOpen}
            providerId="example"
            models={[]}
            onConfigure={() => {}}
            onAddModel={({ modelId }) => setSaved((ids) => [...ids, modelId])}
          />
          <output>{saved.join(",")}</output>
        </main>
      </ServiceProvider>
    </ZCodeIntlProvider>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
