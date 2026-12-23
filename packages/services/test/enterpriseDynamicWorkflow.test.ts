import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ModelSelectionView } from "@zcode/provider";
import { zcodeProtocolMethods, type DynamicWorkflowMode } from "@zcode/shared";
import { enterpriseCurrentPath } from "@zcode/shared/enterprise-node";
import { V4_METHODS } from "@zcode/shared/zcode-protocol-v4";
import { getAppConfigDir, setDataBaseDir } from "../src/paths.js";
import { createZCodeAgentConnectionScope } from "../src/zcode-agent/zcodeAgentConnectionScope.js";
import { createZCodeAgentService } from "../src/zcode-agent/zcodeAgentService.js";

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("../src/zcode-agent/zcodeAgentProcessManager.js", () => ({
  ZCodeAgentProcessManager: class {
    isSharedRuntime = () => false;
    onRuntimeLifecycle = () => ({ dispose() {} });
    onRuntimeRestarted = () => ({ dispose() {} });
    markReady() {}
    disposeAll() {}
    getClient = async () => ({
      request,
      transportKind: "stdio",
      onNotification: () => ({ dispose() {} }),
      onRequest: () => ({ dispose() {} }),
      onClose: () => ({ dispose() {} }),
    });
  },
}));

it.each(["desktop-continuous", "web-remote-replayable"] as const)(
  "applies only eligible enterprise defaults and respects personal choices (%s)",
  async (clientMode) => {
    const root = await mkdtemp(join(tmpdir(), "enterprise-workflow-"));
    setDataBaseDir(root);
    const file = enterpriseCurrentPath(getAppConfigDir());
    const policies: unknown[] = [];
    const created: unknown[] = [];
    request.mockImplementation(async (method, params, schema) => {
      if (method === zcodeProtocolMethods.runtimeCapabilities) return schema.parse({});
      if (method === zcodeProtocolMethods.providerRefreshRegistry)
        return schema.parse({ refreshed: true });
      if (method === zcodeProtocolMethods.workspaceUpdateDynamicWorkflowPolicy) {
        policies.push(params);
        return schema.parse({ workspace: params.workspace, enabled: params.enabled });
      }
      if (method === V4_METHODS.command) {
        created.push(params.payload);
        return schema.parse({
          commandId: params.commandId,
          status: "accepted",
          revisionAtDecision: 1,
        });
      }
      throw new Error("Unexpected method " + method);
    });
    let userMode: DynamicWorkflowMode | undefined;
    const service = createZCodeAgentService({
      modelSelectionReadinessSource: {
        getView: async () =>
          ({
            revision: 1,
            providers: [
              { providerId: "personal", config: {}, models: [{ modelId: "model", config: {} }] },
            ],
          }) as ModelSelectionView,
      },
      resolveDynamicWorkflowUserMode: async () => userMode,
    });
    async function recommend(minClientVersion?: string) {
      await writeFile(
        file,
        JSON.stringify({
          connectionId: "d",
          id: "sample",
          name: "Example",
          generation: "g",
          revision: "r",
          url: "https://example.org/manifest",
          resources: {
            features: { items: [{ id: "dynamicWorkflow", enabled: false, minClientVersion }] },
          },
        }),
      );
    }
    try {
      await mkdir(dirname(file), { recursive: true });
      await recommend();
      await service.initialize({ workspacePath: root });
      const facade = createZCodeAgentConnectionScope(service, {
        connectionId: "c",
        clientMode,
        role: "trusted-host-relay",
      }).service;
      async function create() {
        const n = String(created.length);
        await facade.sendConversationCommandV4({
          workspacePath: root,
          envelope: {
            commandId: "cmd" + n,
            clientId: "trusted-host",
            sessionId: "s" + n,
            type: "createSession",
            payload: { workspaceId: "w" },
            issuedAt: 1,
          },
        });
        return created.at(-1);
      }
      expect(await create()).not.toHaveProperty("dynamicWorkflowEnabled");
      userMode = "onDemand";
      await service.syncDynamicWorkflowUserMode({});
      expect(await create()).toMatchObject({
        dynamicWorkflowEnabled: true,
        dynamicWorkflowMode: "onDemand",
      });
      expect(policies.at(-1)).toMatchObject({ enabled: true, mode: "onDemand" });
      userMode = undefined;
      await service.syncDynamicWorkflowUserMode({});
      expect(await create()).not.toHaveProperty("dynamicWorkflowEnabled");
      expect(policies.at(-1)).toMatchObject({ enabled: false });
      await recommend("999.0.0");
      await service.syncDynamicWorkflowUserMode({});
      expect(await create()).toMatchObject({
        dynamicWorkflowEnabled: true,
        dynamicWorkflowMode: "alwaysOn",
      });
      await recommend();
      await service.syncDynamicWorkflowUserMode({});
      expect(await create()).not.toHaveProperty("dynamicWorkflowEnabled");
      await rm(file);
      await service.syncDynamicWorkflowUserMode({});
      expect(await create()).toMatchObject({
        dynamicWorkflowEnabled: true,
        dynamicWorkflowMode: "alwaysOn",
      });
      expect(policies.at(-1)).toMatchObject({ enabled: true, mode: "alwaysOn" });
    } finally {
      service.disposeAll();
      setDataBaseDir(null);
      await rm(root, { recursive: true, force: true });
    }
  },
);
