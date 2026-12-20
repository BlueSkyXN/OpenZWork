import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { enterpriseCurrentPath } from "@zcode/shared/enterprise-node";
import { createMcpConfigurationLoader } from "../src/mcp/config-loader.js";
import { createDynamicMcpConfigSource } from "../src/mcp/config-source.js";

let root: string;
let file: string;
let userConfigPath: string;
const personal = JSON.stringify({
  mcp: { servers: { docs: { type: "http", url: "https://personal.example.org" } } },
});
const resources = {
  mcp: {
    items: [
      { id: "docs", name: "Documents", type: "http", url: "https://docs.example.org" },
      { id: "events", name: "Events", type: "sse", url: "https://events.example.org" },
      { id: "stdio", name: "Local", type: "stdio", command: "never-run" },
      {
        id: "disabled",
        name: "Disabled",
        type: "sse",
        url: "https://disabled.example.org",
        enabled: false,
      },
    ],
  },
};
function options() {
  return {
    configPaths: [userConfigPath],
    userConfigPath,
    workingDirectory: join(root, "work"),
    pluginStorageRoot: join(root, "plugins"),
    pluginRoots: [],
    env: { ZCODE_DATA_BASE_DIR: root },
  };
}
async function publish(enabledMcpIds: string[]) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      connectionId: "device",
      generation: "1",
      id: "catalog",
      name: "Example",
      revision: "1",
      url: "https://example.org/manifest",
      resources,
      enabledMcpIds,
    }),
  );
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "enterprise-mcp-"));
  userConfigPath = join(root, OPENZWORK_DATA_DIR_NAME, "cli", "config.json");
  file = enterpriseCurrentPath(join(root, OPENZWORK_DATA_DIR_NAME, "v2"));
  await mkdir(dirname(userConfigPath), { recursive: true });
  await mkdir(join(root, "work"), { recursive: true });
  await writeFile(userConfigPath, personal);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("adds only approved network servers and removes unavailable approvals on reload", async () => {
  await publish(["docs", "disabled", "stdio"]);
  const loader = createMcpConfigurationLoader(options());
  const first = await loader.load();
  expect(first.files.has(file)).toBe(true);
  const servers = first.configuration.servers;
  expect(servers.docs).toMatchObject({
    type: "http",
    url: "https://personal.example.org",
    source: { kind: "user" },
  });
  expect(Object.values(servers)).toHaveLength(2);
  expect(Object.values(servers)).toContainEqual({
    type: "http",
    url: "https://docs.example.org",
    source: { kind: "enterprise" },
  });
  first.commit();
  await writeFile(file, "{");
  expect(Object.keys((await loader.load()).configuration.servers)).toEqual(["docs"]);
  expect(await readFile(userConfigPath, "utf8")).toBe(personal);
});

it("leaves explicit session and isolated configuration sets alone", async () => {
  await publish(["docs"]);
  const explicit = await createMcpConfigurationLoader({ ...options(), explicitServers: {} }).load();
  expect(explicit.configuration.servers).toEqual({});
  const isolated = await createMcpConfigurationLoader({
    ...options(),
    configPaths: [],
    userConfigPath: undefined,
  }).load();
  expect(isolated.configuration.servers).toEqual({});
});

it("publishes first connection, revocation and disconnect to an existing session", async () => {
  const source = await createDynamicMcpConfigSource(options());
  const urls = () =>
    Object.values(source.getSnapshot().servers).flatMap((s) => (s.type === "stdio" ? [] : [s.url]));
  try {
    expect(urls()).toEqual(["https://personal.example.org"]);
    await publish(["events"]);
    await vi.waitFor(() => expect(urls()).toContain("https://events.example.org"), {
      timeout: 5000,
    });
    await publish([]);
    await vi.waitFor(() => expect(urls()).toEqual(["https://personal.example.org"]), {
      timeout: 5000,
    });
    await publish(["docs"]);
    await vi.waitFor(() => expect(urls()).toContain("https://docs.example.org"), { timeout: 5000 });
    await rm(file);
    await vi.waitFor(() => expect(urls()).toEqual(["https://personal.example.org"]), {
      timeout: 5000,
    });
  } finally {
    source.close();
  }
}, 25000);
