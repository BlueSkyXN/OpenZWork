import { initialPersistedSessionTitle, toTitleGenerationRuntimeConfig } from "./index.js";

export const inheritSessionTitleConfig = toTitleGenerationRuntimeConfig({});
export const firstInputOnlyTitle = initialPersistedSessionTitle("first_input", "修标题逻辑");
