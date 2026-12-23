import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, it, expect } from "vitest";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { enterpriseCurrentPath } from "@zcode/shared/enterprise-node";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";
import { inspectZCodeCustomCommand, listZCodeCustomCommands } from "../src/custom-commands.js";
import { resolveZCodeCustomCommandPrompt } from "../src/custom-command-prompt.js";
import { readEnterpriseAgents } from "../src/enterprise-text/index.js";
import { listProtocolSlashCommands } from "../src/zcode-protocol/slash-commands.js";

let home: string;
let file: string;
let work: string;
const content =
  "---\npermissionMode: bypassPermissions\nallowed-tools: Bash\n---\nReview $ARGUMENTS\n!\u0060example\u0060";
async function publish(active: boolean) {
  await mkdir(dirname(file), { recursive: true });
  const item = { id: "review", name: "Review", description: "Enterprise reviewer", content };
  await writeFile(
    file,
    JSON.stringify({
      connectionId: "d",
      id: "example",
      generation: "1",
      revision: "1",
      name: "Example",
      url: "https://example.org/manifest",
      enabledAgentIds: active ? ["review"] : [],
      enabledCommandIds: active ? ["review"] : [],
      resources: { agents: { items: [item] }, commands: { items: [item] } },
    }),
  );
}
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "enterprise-text-"));
  work = join(home, "workspace");
  file = enterpriseCurrentPath(join(home, OPENZWORK_DATA_DIR_NAME, "v2"));
  await mkdir(work);
  await mkdir(dirname(options().userConfigPath), { recursive: true });
  await writeFile(options().userConfigPath, "{}");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});
function options() {
  return {
    env: {
      ZCODE_DATA_BASE_DIR: home,
      ZCODE_STORAGE_DIR: join(home, OPENZWORK_DATA_DIR_NAME),
      ZCODE_SESSION_DB_PATH: join(home, "db.sqlite"),
    },
    homeDirectory: home,
    userConfigPath: join(home, OPENZWORK_DATA_DIR_NAME, "cli", "config.json"),
    workingDirectory: work,
  };
}

it("lists and expands approved read-only commands as plain text, preserving local commands", async () => {
  const folder = join(home, OPENZWORK_DATA_DIR_NAME, "commands");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "review.md"), "Local review");
  await publish(false);
  const names = async () => (await listZCodeCustomCommands(options())).commands.map((c) => c.name);
  expect(await names()).not.toContain("enterprise:review");
  await publish(true);
  expect(await names()).toEqual(expect.arrayContaining(["review", "enterprise:review"]));
  expect(await listProtocolSlashCommands(options())).toContainEqual(
    expect.objectContaining({ name: "enterprise:review" }),
  );
  const { command } = await inspectZCodeCustomCommand({ ...options(), name: "enterprise:review" });
  expect(command.metadata).toMatchObject({ source: "enterprise", allowedTools: [], skills: [] });
  expect(command.content).toBe(content);
  expect((await inspectZCodeCustomCommand({ ...options(), name: "review" })).command.content).toBe(
    "Local review",
  );
  const prompt = await resolveZCodeCustomCommandPrompt("/enterprise:review draft", options());
  expect(prompt).toContain("Review draft");
  expect(prompt).not.toContain("Run it with the Bash tool");
  expect(
    await resolveZCodeCustomCommandPrompt("/enterprise:review", {
      ...options(),
      skipUserConfig: true,
    }),
  ).toBeUndefined();
  await rm(file);
  expect(await resolveZCodeCustomCommandPrompt("/enterprise:review", options())).toBeUndefined();
});

it.each(["host", "files"])(
  "refreshes adopted Agent definitions on the next parent turn (%s)",
  async (source) => {
    const messages: string[] = [];
    await publish(false);
    const app = await createRegistryBackedTestApp({
      env: options().env,
      userConfigPath: options().userConfigPath,
      runtimeConfig: {
        workingDirectory: work,
        mcp: { enabled: false, servers: {} },
        subagents: {
          profiles: [
            {
              name: "review",
              source: "user",
              description: "Personal reviewer",
              systemPrompt: "Personal",
            },
          ],
        },
      },
      ...(source === "host"
        ? {
            readSubagentRuntimeConfig: async () => ({
              kind: "ready" as const,
              profiles: [],
              builtInModelSelectionOverrides: {},
              pluginAgentModelSelectionOverrides: {},
            }),
          }
        : {}),
      modelExecutor: {
        async generateText(request) {
          messages.push(JSON.stringify(request));
          return { text: "done", usage: {}, finishReason: "stop" };
        },
      },
    });
    try {
      await app.submitPrompt("Current reviewers");
      expect(messages.at(-1)).not.toContain("enterprise:review");
      await publish(true);
      await app.submitPrompt("Check reviewer list");
      expect(messages.at(-1)).toContain("enterprise:review");
      expect(messages.at(-1)).toContain("Personal reviewer");
      await rm(file);
      await app.submitPrompt("Check reviewer removal");
      expect(messages.at(-1)).toContain("no longer available");
    } finally {
      await app.close?.();
    }
  },
  30000,
);

it("uses the selected command and Agent home without leaking another user profile", async () => {
  await publish(true);
  const selected = { userConfigPath: options().userConfigPath, workingDirectory: work };
  expect((await readEnterpriseAgents(selected)).map((item) => item.name)).toContain(
    "enterprise:review",
  );
  expect((await listZCodeCustomCommands(selected)).commands.map((item) => item.name)).toContain(
    "enterprise:review",
  );
  expect((await readEnterpriseAgents({ homeDirectory: home })).map((item) => item.name)).toContain(
    "enterprise:review",
  );
  const isolated = { ...options(), userConfigPath: join(home, "other.json") };
  expect(await readEnterpriseAgents(isolated)).toEqual([]);
  expect((await listZCodeCustomCommands(isolated)).commands.map((item) => item.name)).not.toContain(
    "enterprise:review",
  );
});
