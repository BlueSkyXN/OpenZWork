import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
// OpenZWork(OZ-F017)：用真实的配置与目录适配器验证各入口。
import { createConfig } from "@zcode/adapters/config";
import { createNodeLoggerFactory } from "@zcode/adapters/logging";
import { createSkillCatalogSourceRegistry, type CatalogSkillPort } from "@zcode/adapters/skills/catalog";
import { SkillNotFoundError } from "@zcode/contracts";
import { enterpriseCurrentPath, enterpriseSkillDirectory } from "@zcode/shared/enterprise-node";
import { createAppSkillPort } from "../src/app/dynamic-skill-catalog.js";
import { createWorkflowChildSkillPort } from "../src/app/script-workflow-child-runtime.js";
import { inspectZCodeSkill, listZCodeSkills } from "../src/skills.js";

describe("inspectZCodeSkill", () => {
  it("loads one discovered skill through the configured skill adapter", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-bootstrap-skill-"));
    const skillDir = join(dir, ".zcode", "skills", "demo");

    try {
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        join(skillDir, "SKILL.md"),
        [
          "---",
          "name: demo",
          "description: Use for demo tasks.",
          "when_to_use: When inspecting skill commands.",
          "---",
          "",
          "# Demo Skill",
          "Follow this workflow.",
        ].join("\n"),
      );

      const inspection = await inspectZCodeSkill({
        env: {},
        name: "demo",
        skipUserConfig: true,
        workingDirectory: dir,
      });

      expect(inspection.diagnostics).toEqual([]);
      expect(inspection.skill.metadata.name).toBe("demo");
      expect(inspection.skill.metadata.whenToUse).toBe("When inspecting skill commands.");
      expect(inspection.skill.content).toContain("# Demo Skill");
      expect(inspection.skill.content).not.toContain("description:");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("returns a stable missing-skill error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-bootstrap-skill-missing-"));

    try {
      await expect(
        inspectZCodeSkill({
          env: {},
          name: "missing",
          skipUserConfig: true,
          workingDirectory: dir,
        }),
      ).rejects.toThrow("Skill not found: missing");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("discovers the built-in dynamic-workflows skill as a bundled system skill, outside any plugin", async () => {
    // 2026-09-19 事故：技能住在可卸载的 zcode-guide 插件里，插件一停用技能就没了。现在它来自
    // packages/bundled-skills（bootstrap/src/app/bundled-skills.ts），与插件启停无关。
    const dir = await mkdtemp(join(tmpdir(), "zcode-bootstrap-bundled-skill-"));

    try {
      const outcome = await listZCodeSkills({
        env: { ZCODE_STORAGE_DIR: join(dir, "storage") },
        skipUserConfig: true,
        workingDirectory: dir,
      });
      const skill = outcome.skills.find((entry) => entry.name === "dynamic-workflows");

      expect(skill).toMatchObject({ scope: "system", source: "bundled" });
      expect(skill?.pluginName).toBeUndefined();
      expect(skill?.qualifiedName).toBeUndefined();
      expect(
        skill?.path.endsWith(join("bundled-skills", "skills", "dynamic-workflows", "SKILL.md")),
      ).toBe(true);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it("discovers bundled content skills through default-enabled official plugins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zcode-bootstrap-document-skills-"));

    try {
      const env = { ZCODE_STORAGE_DIR: join(dir, "storage") };
      const outcome = await listZCodeSkills({
        env,
        skipUserConfig: true,
        workingDirectory: dir,
      });
      const bundledSkills = outcome.skills.filter((skill) =>
        ["control-browser", "docx", "pdf", "pptx", "web-gui-tester", "xlsx"].includes(skill.name),
      );

      expect(bundledSkills.map((skill) => skill.name).toSorted()).toEqual([
        "control-browser",
        "docx",
        "pdf",
        "pptx",
        "web-gui-tester",
        "xlsx",
      ]);
      expect(bundledSkills.map((skill) => skill.scope)).toEqual([
        "system",
        "system",
        "system",
        "system",
        "system",
        "system",
      ]);
      expect(bundledSkills.map((skill) => skill.source)).toEqual([
        "plugin",
        "plugin",
        "plugin",
        "plugin",
        "plugin",
        "plugin",
      ]);
      expect(outcome.diagnostics).toEqual([]);

      const pptxInspection = await inspectZCodeSkill({
        env,
        name: "pptx",
        skipUserConfig: true,
        workingDirectory: dir,
      });
      expect(pptxInspection.skill.content).toContain("pptxgenjs");
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

// OpenZWork(OZ-F017)：不同配置根使用同一限定名，以正文检查加载时是否串回默认目录。
describe("OZ-F017 enterprise skill configuration", () => {
  const name = "enterprise-team/demo";
  const plugins = {
    commandRoots: [], diagnostics: [], hooks: {}, mcpServers: {}, plugins: [], skillRoots: [],
  };
  const pluginPreparation = {
    signal: new AbortController().signal,
    startupDegraded: false,
    resolvePlugins: async () => plugins,
    prepare: async () => [],
    invalidate() {},
    async dispose() {},
  };

  async function publish(home: string, content: string) {
    const root = join(home, ".openzwork", "v2");
    const skill = { id: "team", name: "Demo", version: "1", downloadUrl: "demo.zip", sha256: "a".repeat(64) };
    const directory = enterpriseSkillDirectory(root, skill);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "SKILL.md"), `---\nname: demo\ndescription: ${content}\n---\n${content}`);
    await writeFile(enterpriseCurrentPath(root), JSON.stringify({
      id: "org", name: "Org", revision: "1", generation: "1", url: "https://example.invalid/",
      connectionId: "test", resources: { skills: { items: [skill] } }, installedSkills: ["team"],
    }));
  }

  it("isolates discovery and content across embedded calls, workflows and shared sessions", async () => {
    const home = await mkdtemp(join(tmpdir(), "enterprise-skills-"));
    const workingDirectory = join(home, "workspace");
    const other = join(home, "other");
    const override = join(home, "override");
    const registry = createSkillCatalogSourceRegistry();
    const ports: CatalogSkillPort[] = [];
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("ZCODE_DATA_BASE_DIR", undefined);
      const project = join(workingDirectory, ".zcode", "skills", "local");
      await mkdir(project, { recursive: true });
      await writeFile(join(project, "SKILL.md"), "---\nname: local\ndescription: Local\n---\nProject");
      await publish(home, "default");
      await publish(override, "override");
      await publish(other, "other");
      const env = { ZCODE_STORAGE_DIR: join(home, "storage"), ZCODE_DATA_BASE_DIR: override };
      const cases = [
        { options: { env: { ZCODE_STORAGE_DIR: env.ZCODE_STORAGE_DIR } }, expected: "default" },
        { options: { env }, expected: "override" },
        { options: { env, userConfigPath: join(other, ".openzwork", "cli", "config.json") }, expected: "other" },
        { options: { env, userConfigPath: join(home, "isolated.json") }, expected: undefined },
        { options: { env, skipUserConfig: true }, expected: undefined },
      ];
      for (const { options, expected } of cases) {
        const query = { ...options, workingDirectory, pluginPreparation };
        const configResult = createConfig({ ...options, workingDirectory });
        const child = createWorkflowChildSkillPort({ appOptions: options, configResult, pluginSkillRoots: [] })!;
        const live = await createAppSkillPort({
          options: { ...options, skillCatalogSourceRegistry: registry },
          configResult, pluginOutcome: plugins, bundledSkillRoots: [],
          cliStorageRoot: env.ZCODE_STORAGE_DIR, workingDirectory,
          logger: createNodeLoggerFactory({ env }).createLogger("skills"),
        });
        ports.push(live);
        for (const port of [live, child]) {
          const catalog = await port.discoverSkills({ workingDirectory });
          expect(catalog.skills.some((entry) => entry.name === "local")).toBe(true);
          expect(catalog.skills.find((entry) => entry.qualifiedName === name)?.description).toBe(expected);
          const load = port.loadSkill({ name, workingDirectory });
          if (expected) expect((await load).content).toBe(expected);
          else await expect(load).rejects.toBeInstanceOf(SkillNotFoundError);
        }
        // 显式 roots 的请求只看该列表，即使当前配置下有已安装的企业技能。
        await expect(child.loadSkill({ name, workingDirectory, roots: [] })).rejects.toBeInstanceOf(SkillNotFoundError);
        const listed = await listZCodeSkills(query);
        expect(listed.skills.some((entry) => entry.name === "local")).toBe(true);
        expect(listed.skills.find((entry) => entry.qualifiedName === name)?.description).toBe(expected);
        const inspect = inspectZCodeSkill({ ...query, name });
        if (expected) expect((await inspect).skill.content).toBe(expected);
        else await expect(inspect).rejects.toThrow(`Skill not found: ${name}`);
      }
    } finally {
      for (const port of ports) port.close();
      registry.close();
      vi.unstubAllEnvs();
      await rm(home, { force: true, recursive: true });
    }
  });

  it("OZ-F017 applies dependency changes to existing and new workflow ports, lists and loads", async () => {
    const home = await mkdtemp(join(tmpdir(), "enterprise-dependencies-"));
    const root = join(home, ".openzwork", "v2");
    const userConfigPath = join(home, ".openzwork", "cli", "config.json");
    const workingDirectory = join(home, "project");
    const options = { env: { ZCODE_STORAGE_DIR: join(home, "storage") }, userConfigPath };
    const query = { ...options, workingDirectory, pluginPreparation };
    const items = ["base", "client", "consumer", "manual", "independent"].map((id) => ({
      id, name: id, version: "1", downloadUrl: "demo.zip", sha256: "a".repeat(64),
      dependencies: id === "client" ? ["base", "base"] : ["consumer", "manual"].includes(id) ? ["client"] : [],
    }));
    const path = (index: number) => join(enterpriseSkillDirectory(root, items[index]!), "SKILL.md");
    const publishItems = (enabled: boolean) => writeFile(enterpriseCurrentPath(root), JSON.stringify({
      id: "org", name: "Org", revision: "1", generation: "1", url: "https://example.invalid/",
      connectionId: "test", resources: { skills: { items: [{ ...items[0], enabled }, ...items.slice(1)] } },
      installedSkills: items.map((item) => item.id),
    }));
    const disable = (...indices: number[]) => writeFile(userConfigPath, JSON.stringify({
      skills: Object.fromEntries(indices.map((index) => [path(index), { enable: false }])),
    }));
    let live: CatalogSkillPort | undefined;
    try {
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("ZCODE_DATA_BASE_DIR", undefined);
      await mkdir(workingDirectory);
      await mkdir(join(home, ".openzwork", "cli"), { recursive: true });
      for (const [index, item] of items.entries()) {
        await mkdir(enterpriseSkillDirectory(root, item), { recursive: true });
        await writeFile(path(index), `---\nname: demo\ndescription: ${item.id}\n---\n${item.id}`);
      }
      await publishItems(true);
      await disable(3);
      const configResult = createConfig({ ...options, workingDirectory });
      live = await createAppSkillPort({
        options, configResult, pluginOutcome: plugins, bundledSkillRoots: [],
        cliStorageRoot: options.env.ZCODE_STORAGE_DIR, workingDirectory,
        logger: createNodeLoggerFactory({ env: options.env }).createLogger("skills"),
      });
      const child = () => createWorkflowChildSkillPort({
        appOptions: options, configResult, pluginSkillRoots: [], readDisabledPaths: live!.readDisabledPaths,
      })!;
      const oldChild = child();
      const check = async (available: boolean) => {
        const name = "enterprise-consumer/demo";
        const request = { name, workingDirectory };
        const listed = await listZCodeSkills(query);
        expect(listed.skills.some((entry) => entry.qualifiedName === name)).toBe(available);
        const inspect = inspectZCodeSkill({ ...query, name });
        if (available) expect((await inspect).skill.content).toBe("consumer");
        else await expect(inspect).rejects.toThrow("Skill not found");
        for (const port of [live!, oldChild, child()]) {
          const result = port.loadSkill(request);
          if (available) expect((await result).content).toBe("consumer");
          else await expect(result).rejects.toBeInstanceOf(SkillNotFoundError);
          const found = await port.discoverSkills({ workingDirectory });
          const names = found.skills.map((entry) => entry.qualifiedName);
          expect(names.includes(name)).toBe(available);
          expect(names).toContain("enterprise-independent/demo");
          expect(names).not.toContain("enterprise-manual/demo");
        }
      };
      await check(true);
      await disable(0, 3);
      // 不先调用父端口的 loadSkill 触发刷新，验证配置监听能独立传递给既有和新建的子会话。
      const consumer = { name: "enterprise-consumer/demo", workingDirectory };
      await vi.waitFor(() => expect(live!.currentCatalog().skills.some(
        (skill) => skill.qualifiedName === consumer.name,
      )).toBe(false), { timeout: 3000 });
      for (const port of [oldChild, child()]) {
        await expect(port.loadSkill(consumer)).rejects.toBeInstanceOf(SkillNotFoundError);
      }
      await check(false);
      await disable(3);
      await check(true);
      await publishItems(false);
      await check(false);
      await publishItems(true);
      await check(true);
      await rm(path(0));
      await check(false);
    } finally {
      live?.close();
      vi.unstubAllEnvs();
      await rm(home, { recursive: true, force: true });
    }
  });
});
