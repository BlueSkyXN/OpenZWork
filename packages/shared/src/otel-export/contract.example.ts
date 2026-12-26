import type { OtelConfig } from "./contract.js";

export const localCollector: OtelConfig = {
  enabled: true,
  endpoint: "http://127.0.0.1:4318",
  serviceName: "openzwork-agent",
  signals: ["traces", "metrics"],
  includeModel: false,
};

export const directLangfuse: OtelConfig = {
  ...localCollector,
  endpoint: "https://observability.example.org",
  langfuse: { projectId: "example-project" },
  signals: ["traces"],
};

export const approvedHttpCollector: OtelConfig = {
  ...localCollector,
  endpoint: "http://collector.example.invalid:4318",
  allowInsecureHttp: true,
};
