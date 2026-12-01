import type { ExtensionContext, ViewTool } from "@zcode-dev/plugin-api";
import { Assistant } from "./assistant.js";
import { record } from "./operations.js";
import { loadState } from "./storage.js";

let current: Assistant | undefined;
function stringArg(input: unknown, name: string): string {
  if (!record(input) || typeof input[name] !== "string") throw new Error("Invalid " + name);
  return input[name] as string;
}
function tool(description: string, run: ViewTool["run"]): ViewTool {
  return {
    description,
    inputSchema: { type: "object", additionalProperties: true },
    run,
  };
}
export async function activate(ctx: ExtensionContext) {
  const assistant = new Assistant(ctx, await loadState(ctx.extension.dataPath));
  current = assistant;
  ctx.views.register("home", {
    entry: "./dist/view.html",
    onDidOpen: (view) => assistant.opened(view),
    resources: {
      [assistant.uri]: {
        mimeType: "application/json",
        read: async () => JSON.stringify(await assistant.snapshot()),
      },
    },
    tools: {
      snapshot: tool("Read the current assistant view", () => assistant.snapshot()),
      grant: tool("Ask the desktop user for session access", async () => {
        await assistant.authorize(true);
        return { ok: true };
      }),
      refresh: tool("Refresh access and private pairing requests", async () => {
        await assistant.authorize(false);
        return assistant.snapshot();
      }),
      send: tool("Submit a user message", (input) => assistant.send(stringArg(input, "text"))),
      retry: tool("Reconcile the pending submission", () => assistant.send("", true)),
      open: tool("Open the original task", (input) =>
        assistant.open(stringArg(input, "sessionId")),
      ),
      preferences: tool("Update assistant settings", async (input) => {
        if (!record(input) || typeof input.automatic !== "boolean")
          throw new Error("Invalid preferences");
        await assistant.preferences(stringArg(input, "model"), input.automatic);
        return { ok: true };
      }),
      answer: tool("Respond to a pending assistant interaction", (input) => {
        const answers =
          record(input) && record(input.answers)
            ? Object.fromEntries(
                Object.entries(input.answers).filter(
                  (pair): pair is [string, string] => typeof pair[1] === "string",
                ),
              )
            : undefined;
        return assistant.answer(stringArg(input, "id"), stringArg(input, "option"), answers);
      }),
      pair: tool("Confirm the selected Feishu recipient", async (input) => {
        await assistant.pair(stringArg(input, "nonce"));
        return { ok: true };
      }),
    },
  });
  // 扩展激活有宿主时限，发现项目和重连会话可稍后完成；视图先可用。
  void assistant.start().catch((error) => assistant.fail(error));
}
export async function deactivate() {
  const instance = current;
  current = undefined;
  await instance?.dispose();
}
