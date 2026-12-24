import type { OtelSettingsProps } from "./contract.js";

export function localSettings(service: OtelSettingsProps["service"]): OtelSettingsProps {
  return { service };
}
