import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { ServiceProvider } from "@/hooks/useServices.js";
import { TurnMetricsAction } from "@/conversation-metrics/index.js";
import { ProviderModelDiscoveryDialog } from "@/model-discovery/index.js";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const locale = params.has("en") ? "en-US" : "zh-CN";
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
  if (location.pathname === "/metrics") {
    const top = params.has("rotate") ? 458 : params.has("lower") ? 300 : 245;
    return (
      <ZCodeIntlProvider initialLocale={locale}>
        <main style={{ position: "absolute", top, right: 16 }}>
          <TurnMetricsAction
            header={{
              rowId: 1,
              turnId: "tool-turn",
              createdAt: 1,
              createdAtSeq: 1,
              kind: "turnHeader",
              origin: "userInput",
              state: "completedInterrupted",
              startedAt: 1,
              toolCallCount: 1,
              toolErrorCount: 0,
              metrics: {
                requestCount: 1,
                failureCount: 0,
                unknownUsageCount: 0,
                usage: { inputTokens: 100, outputTokens: 20 },
                latest: {
                  status: "completed",
                  outputTokens: 20,
                  durationMs: 2200,
                  timeToFirstContentMs: 200,
                },
              },
            }}
          />
        </main>
      </ZCodeIntlProvider>
    );
  }
  return (
    <ZCodeIntlProvider initialLocale={locale}>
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
