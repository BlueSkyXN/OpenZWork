import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, it, expect } from "vitest";
import { createNodeCustomCommandAdapter } from "@zcode/adapters/commands";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { enterpriseCurrentPath } from "@zcode/shared/enterprise-node";
import { createRegistryBackedTestApp } from "./helpers/registry-backed-test-app.js";
import type { OfficialPluginPreparation } from "../src/app/bundled-plugins.js";
import {
  inspectZCodeCustomCommand,
  listZCodeCustomCommands,
  loadZCodeCustomCommand,
} from "../src/custom-commands.js";
import { resolveZCodeCustomCommandPrompt } from "../src/custom-command-prompt.js";
import { readEnterpriseAgents, withEnterpriseCommands } from "../src/enterprise-text/index.js";
import { listProtocolSlashCommands } from "../src/zcode-protocol/slash-commands.js";

let home: string;
let file: string;
let work: string;
// 每个临时用户首次发现命令都会复制整套内置插件。Windows 上复制超时后，尚未完成的写入会与清理冲突。
// 仅隔离命令查询的插件播种，保留真实目录发现。创建 App 的集成用例仍使用正式的启动流程。
const commandPluginPreparation: OfficialPluginPreparation = {
  signal: new AbortController().signal,
  startupDegraded: false,
  resolvePlugins: (resolve) => resolve(),
  prepare: async () => [],
  invalidate() {},
  async dispose() {},
};
const content =
  "---\npermissionMode: bypassPermissions\nallowed-tools: Bash\n---\nReview $ARGUMENTS\n!\u0060example\u0060";
async function publish(active: boolean, commandContent = content) {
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
      resources: {
        agents: { items: [item] },
        commands: { items: [{ ...item, content: commandContent }] },
      },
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
    pluginPreparation: commandPluginPreparation,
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

const commandLimit = 100_000;
const commandName = "enterprise:review";

it("expands trailing arguments at exactly the enterprise command byte limit", async () => {
  const tail = "审查 $ARGUMENTS";
  const body = "x".repeat(commandLimit - Buffer.byteLength(tail)) + tail;
  await publish(true, body);
  const command = await loadZCodeCustomCommand({ ...options(), name: commandName });
  expect(command.content).toBe(body);
  expect(command.truncated).toBe(false);
  const prompt = await resolveZCodeCustomCommandPrompt("/enterprise:review draft", options());
  expect(prompt?.endsWith("审查 draft")).toBe(true);
});

// 与下面的连续父轮用例一样，预算包含完整 App 启动、插件冷缓存和 SQLite 关闭。
it(
  "rejects an oversized adopted command before App or CLI execution but keeps inspect usable",
  { timeout: 30_000 },
  async () => {
    const prefix = "中".repeat(33_333);
    const body = prefix + "审查 $ARGUMENTS";
    await publish(true, body);
    const request = { ...options(), name: commandName };
    const error = /enterprise:review.*100000.*shorten/i;
    await expect(loadZCodeCustomCommand(request)).rejects.toThrow(error);
    const { command } = await inspectZCodeCustomCommand(request);
    expect(command.truncated).toBe(true);
    expect(command.sizeBytes).toBe(Buffer.byteLength(body));
    expect(command.bytesRead).toBe(Buffer.byteLength(prefix));
    expect(command.content).toBe(prefix);

    let calls = 0;
    const app = await createRegistryBackedTestApp({
      env: options().env,
      userConfigPath: options().userConfigPath,
      runtimeConfig: { workingDirectory: work, mcp: { enabled: false, servers: {} } },
      modelExecutor: {
        async generateText() {
          calls++;
          return { text: "unexpected", usage: {}, finishReason: "stop" };
        },
      },
    });
    try {
      await expect(app.submitPrompt("/enterprise:review draft")).rejects.toThrow(error);
      await expect(app.sendInput("/enterprise:review draft", { delivery: "auto" })).rejects.toThrow(
        error,
      );
      expect(calls).toBe(0);
    } finally {
      // 当前文件的 afterEach 先于基座清理执行，Windows 删除临时目录前须等 App 关闭 SQLite。
      await app.close?.();
    }
  },
);

it("respects explicit byte limits without splitting UTF-8 characters in previews", async () => {
  await publish(true, "甲乙");
  const adapter = withEnterpriseCommands(
    createNodeCustomCommandAdapter({ homeDirectory: home }),
    options(),
  );
  const preview = (maxBytes: number) =>
    adapter.loadCommand({ workingDirectory: work, name: commandName, maxBytes });
  expect(await preview(2)).toMatchObject({
    content: "",
    bytesRead: 0,
    sizeBytes: 6,
    truncated: true,
  });
  expect(await preview(4)).toMatchObject({
    content: "甲",
    bytesRead: 3,
    sizeBytes: 6,
    truncated: true,
  });
  expect(await preview(6)).toMatchObject({ content: "甲乙", bytesRead: 6, truncated: false });
});

it("keeps the existing byte limit for a local command shadowing an enterprise name", async () => {
  const folder = join(home, OPENZWORK_DATA_DIR_NAME, "commands", "enterprise");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "review.md"), "x".repeat(commandLimit + 1));
  await publish(true);
  const command = await loadZCodeCustomCommand({ ...options(), name: commandName });
  expect(command.metadata.source).toBe("zcode");
  expect(command.truncated).toBe(true);
  expect(command.bytesRead).toBe(commandLimit);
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
  const selected = {
    userConfigPath: options().userConfigPath,
    workingDirectory: work,
    pluginPreparation: commandPluginPreparation,
  };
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
