import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OPENZWORK_DATA_DIR_NAME } from "@zcode/shared";
import { enterpriseCurrentPath, enterpriseSkillDirectory } from "@zcode/shared/enterprise-node";
import { getDefaultConfigPath } from "../src/config/file-config.adapter.js";
import { createMcpConfigurationLoader } from "../src/mcp/config-loader.js";
import { createCatalogSkillPort, createSkillCatalogSource } from "../src/skills/catalog.js";
import { SkillNotFoundError } from "@zcode/contracts";
import { createDynamicMcpConfigSource } from "../src/mcp/config-source.js";

// 在不更改其他用例监听行为的前提下，重现目录已就绪但首个原生事件丢失。
const events = vi.hoisted(() => ({ muted: false }));
vi.mock("chokidar", async (original) => {
  const real = await original<typeof import("chokidar")>();
  return {
    ...real,
    watch: (...args: Parameters<typeof real.watch>) => {
      if (!events.muted) return real.watch(...args);
      const silent = Object.assign(new EventEmitter(), { close: async () => {} });
      queueMicrotask(() => silent.emit("ready"));
      return silent;
    },
  };
});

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
    file + ".pending",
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
  await rename(file + ".pending", file);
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

it("rechecks atomic enterprise commits at use when the directory watcher delivers no events", async () => {
  events.muted = true;
  try {
    const source = await createDynamicMcpConfigSource(options());
    const changed = vi.fn();
    source.subscribe(changed);
    try {
      expect(Object.keys(source.getSnapshot().servers)).toEqual(["docs"]);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(join(dirname(file), "connection-intent"), "device");
      await publish(["events"]);
      await source.refresh?.();
      expect(Object.values(source.getSnapshot().servers)).toContainEqual({
        type: "sse",
        url: "https://events.example.org",
        source: { kind: "enterprise" },
      });
      await publish(["docs"]);
      await Promise.all([source.refresh?.(), source.refresh?.()]);
      expect(Object.values(source.getSnapshot().servers)).toContainEqual({
        type: "http",
        url: "https://docs.example.org",
        source: { kind: "enterprise" },
      });
      await rm(file);
      await source.refresh?.();
      expect(Object.keys(source.getSnapshot().servers)).toEqual(["docs"]);
      expect(changed).toHaveBeenCalledTimes(3);
    } finally {
      source.close();
    }
  } finally {
    events.muted = false;
  }
});

it("rejects an enterprise skill by short name after a missed disconnect event", async () => {
  const config = join(root, OPENZWORK_DATA_DIR_NAME, "v2");
  const skill = {
    id: "team",
    name: "demo",
    version: "1",
    downloadUrl: "demo.zip",
    sha256: "1".repeat(64),
  };
  const folder = enterpriseSkillDirectory(config, skill);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "SKILL.md"), "---\nname: demo\ndescription: demo\n---\nbody");
  await writeFile(
    file,
    JSON.stringify({
      id: "org",
      name: "Example",
      revision: "1",
      generation: "1",
      url: "https://example.org/",
      connectionId: "test",
      installedSkills: ["team"],
      resources: { skills: { items: [skill] } },
    }),
  );
  events.muted = true;
  try {
    const port = createCatalogSkillPort(
      await createSkillCatalogSource({ ...options(), homeDirectory: root, bundledRoots: [] }),
    );
    const load = () =>
      port.loadSkill({ workingDirectory: options().workingDirectory, name: "demo" });
    try {
      expect((await load()).metadata.qualifiedName).toBe("enterprise-team/demo");
      await rm(file);
      await expect(load()).rejects.toBeInstanceOf(SkillNotFoundError);
    } finally {
      port.close();
    }
  } finally {
    events.muted = false;
  }
});

it("keeps custom configuration files isolated and binds the declared OpenZWork home", async () => {
  await publish(["docs"]);
  const custom = join(root, "profile", "config.json");
  for (const path of [custom, join(root, ".zcode", "v2", "config.json")]) {
    for (const env of [undefined, options().env]) {
      const loader = createMcpConfigurationLoader({
        ...options(),
        configPaths: [path],
        userConfigPath: path,
        env,
      });
      expect(loader.enterpriseRoot).toBeUndefined();
      const loaded = await loader.load();
      expect(loaded.files.has(file)).toBe(false);
      expect(loaded.configuration.servers).toEqual({});
    }
  }
  for (const env of [undefined, { ZCODE_DATA_BASE_DIR: join(root, "other-home") }]) {
    const loader = createMcpConfigurationLoader({ ...options(), env });
    expect(loader.enterpriseRoot).toBe(join(root, OPENZWORK_DATA_DIR_NAME));
    const loaded = await loader.load();
    expect(loaded.files.has(file)).toBe(true);
    expect(Object.values(loaded.configuration.servers)).toContainEqual({
      type: "http",
      url: "https://docs.example.org",
      source: { kind: "enterprise" },
    });
  }
});

it("keeps the default CLI root and honors Desktop's selected data directory", async () => {
  await publish(["events"]);
  const path = getDefaultConfigPath();
  const base = { ...options(), configPaths: [], userConfigPath: path };
  expect(createMcpConfigurationLoader({ ...base, env: {} }).enterpriseRoot).toBe(
    dirname(dirname(path)),
  );
  const desktop = createMcpConfigurationLoader({
    ...base,
    env: { ZCODE_DATA_BASE_DIR: root, ZCODE_STORAGE_DIR: join(root, OPENZWORK_DATA_DIR_NAME) },
  });
  expect(desktop.enterpriseRoot).toBe(join(root, OPENZWORK_DATA_DIR_NAME));
  const loaded = await desktop.load();
  expect(loaded.files.has(file)).toBe(true);
  expect(Object.values(loaded.configuration.servers)).toContainEqual({
    type: "sse",
    url: "https://events.example.org",
    source: { kind: "enterprise" },
  });
});
