// @vitest-environment jsdom
// OW-P085：换代时先结束旧连接，新树还没提交登记。检查实际 RPC 次数，不能只看任务最终是否完成。
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { render } from "@testing-library/react";
import { ServiceProvider } from "@/hooks/useServices.js";
import {
  WebRemoteRootServices,
  useBaseWorkspaceServices,
  useOptionalBaseWorkspaceServices,
  getDisconnectedRemoteServices,
} from "@/hooks/useWorkspaceServices.js";
import { useMcpStore } from "@/store/mcpStore.js";
import type { IServiceAccessor } from "@zcode/services";
import {
  bindWorkspaceBridgeLifetime,
  getRegisteredBaseWorkspaceServices,
  registerBaseWorkspaceServices,
  useRemoteWorkspaceSessionStore,
} from "@/store/remoteWorkspaceSessionStore.js";
import { getWindowControllerTaskListRegistry } from "@/v4/windowControllerTaskListRegistry.js";
import { createAgentConversationTransport } from "@/v4/agentConversationTransport.js";
import { createAgentSessionsIndexTransport } from "@/v4/agentSessionsIndexTransport.js";
import { readProjectSidebarTree } from "@/project-sidebar/project-tree-reader.js";

vi.mock("@/v4/agentV4ConnectionHandshake.js", () => ({
  ensureAgentV4ConnectionHandshake: async () => ({}),
}));

const initial = getRegisteredBaseWorkspaceServices();
afterEach(() => useRemoteWorkspaceSessionStore.setState({ baseServices: initial }));

function bridge() {
  const lifetime = new AbortController();
  const dispose = vi.fn();
  const controller = {
    onDynamicControllerFrame: () => () => ({ dispose }),
    subscribeControllerV4: vi.fn(async ({ topic }: { topic: string }) => ({
      ack: { subscriptionId: topic },
    })),
    unsubscribeControllerV4: vi.fn(async () => {}),
  };
  const agent = {
    helloConversationV4: vi.fn(),
    initializeConversationV4: vi.fn(),
    unsubscribeConversationV4: vi.fn(async () => {}),
    unsubscribeSessionsIndexV4: vi.fn(async () => {}),
  };
  const services = {
    windowControllerService: controller,
    zcodeAgentService: agent,
  } as unknown as IServiceAccessor;
  return { lifetime, controller, dispose, agent, services };
}

it("旧根释放后不留给新页面，迟到的旧登记和旧释放不能替换当前根", () => {
  const a = bridge(),
    b = bridge(),
    c = bridge();
  for (const item of [a, b, c]) bindWorkspaceBridgeLifetime(item.services, item.lifetime.signal);
  registerBaseWorkspaceServices(a.services);
  expect(getRegisteredBaseWorkspaceServices()).toBe(a.services);
  a.lifetime.abort();
  expect(getRegisteredBaseWorkspaceServices()).toBeNull();
  registerBaseWorkspaceServices(b.services);
  registerBaseWorkspaceServices(c.services);
  b.lifetime.abort();
  registerBaseWorkspaceServices(a.services);
  expect(getRegisteredBaseWorkspaceServices()).toBe(c.services);
});

it("页面渲染时直接读取本代根服务，内层断连代理与上代登记都不能接管目录", () => {
  const old = bridge(),
    next = bridge();
  registerBaseWorkspaceServices(old.services);
  const observed: IServiceAccessor[] = [];
  function Reader() {
    const base = useBaseWorkspaceServices();
    const optional = useOptionalBaseWorkspaceServices();
    observed.push(base, optional!);
    return null;
  }
  const view = render(
    createElement(
      WebRemoteRootServices.Provider,
      { value: next.services },
      createElement(ServiceProvider, {
        services: getDisconnectedRemoteServices(),
        children: createElement(Reader),
      }),
    ),
  );
  try {
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((item) => item === next.services)).toBe(true);
    expect(getRegisteredBaseWorkspaceServices()).toBe(old.services);
  } finally {
    view.unmount();
  }
});

it.each(["active", "ended", "late-ack", "desktop"])(
  "控制器释放与迟到的订阅确认（%s）",
  async (phase) => {
    const { services, controller, lifetime, dispose } = bridge();
    if (phase !== "desktop") bindWorkspaceBridgeLifetime(services, lifetime.signal);
    const registry = getWindowControllerTaskListRegistry(services.windowControllerService!);
    const release = registry.subscribe(() => {});
    expect(controller.subscribeControllerV4).toHaveBeenCalledTimes(2);
    if (phase !== "late-ack") await Promise.resolve();
    if (phase !== "active") lifetime.abort();
    release();
    await Promise.resolve();
    expect(dispose).toHaveBeenCalledOnce();
    const ended = phase === "ended" || phase === "late-ack";
    expect(controller.unsubscribeControllerV4).toHaveBeenCalledTimes(ended ? 0 : 2);
    if (ended) {
      registry.subscribe(() => {})();
      expect(controller.subscribeControllerV4).toHaveBeenCalledTimes(2);
    }
  },
);

it.each(["active", "ended", "during-handshake", "desktop"])(
  "会话和索引退订按原连接收尾（%s）",
  async (phase) => {
    const { services, agent, lifetime } = bridge();
    if (phase !== "desktop") bindWorkspaceBridgeLifetime(services, lifetime.signal);
    const target = { workspacePath: "/workspace" };
    const conversation = createAgentConversationTransport(services.zcodeAgentService, target);
    const index = createAgentSessionsIndexTransport(services.zcodeAgentService, target);
    if (phase === "ended") lifetime.abort();
    const pending = [conversation.unsubscribe("c"), index.unsubscribe("i")];
    if (phase !== "active") lifetime.abort();
    await Promise.all(pending);
    const expected = phase === "active" || phase === "desktop" ? 1 : 0;
    expect(agent.unsubscribeConversationV4).toHaveBeenCalledTimes(expected);
    expect(agent.unsubscribeSessionsIndexV4).toHaveBeenCalledTimes(expected);
  },
);

it("活动连接的退订失败仍交给调用方", async () => {
  const { services, agent, lifetime } = bridge();
  bindWorkspaceBridgeLifetime(services, lifetime.signal);
  const transport = createAgentSessionsIndexTransport(services.zcodeAgentService, {
    workspacePath: "/workspace",
  });
  agent.unsubscribeSessionsIndexV4.mockRejectedValueOnce(new Error("fixture failure"));
  await expect(transport.unsubscribe("live")).rejects.toThrow("fixture failure");
});

it("旧目录响应在连接终止后到达时不再发起项目读取", async () => {
  const lifetime = new AbortController();
  const readTree = vi.fn(async () => ({ projects: [], tasks: [] }));
  const readDirectory = vi.fn(async () => ({ hosts: [], entries: [] }));
  const input = {
    projectService: { readTree } as unknown as NonNullable<IServiceAccessor["projectService"]>,
    remoteProjectService: { readDirectory } as unknown as NonNullable<
      IServiceAccessor["remoteProjectService"]
    >,
    signal: lifetime.signal,
  };
  const pending = readProjectSidebarTree(input);
  lifetime.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(readDirectory).toHaveBeenCalledOnce();
  expect(readTree).not.toHaveBeenCalled();
  await expect(readProjectSidebarTree(input)).rejects.toMatchObject({ name: "AbortError" });
  expect(readDirectory).toHaveBeenCalledOnce();
});

it("页面重载时不再读取已结束的 MCP 目录，不用旧应答覆盖下一次绑定", async () => {
  const original = useMcpStore.getState();
  const pending = Promise.withResolvers<{ servers: [] }>();
  const old = {
    loadMcpFromUserDirectory: vi.fn(() => pending.promise),
    saveMcpToUserDirectory: vi.fn(),
  };
  const next = {
    loadMcpFromUserDirectory: vi.fn(async () => ({ servers: [] })),
    saveMcpToUserDirectory: vi.fn(),
  };
  const lifetime = new AbortController();
  bindWorkspaceBridgeLifetime(
    { mcpSyncService: old } as unknown as IServiceAccessor,
    lifetime.signal,
  );
  try {
    const load = original.ensureLoadedForWorkspace("/workspace", old, "remote-a");
    expect(old.loadMcpFromUserDirectory).toHaveBeenCalledOnce();
    lifetime.abort();
    pending.resolve({ servers: [] });
    expect(await load).toBe(false);
    expect(await useMcpStore.getState().loadMcpFromUserDirectory()).toBe(false);
    expect(await original.ensureLoadedForWorkspace("/workspace", next, "remote-a")).toBe(true);
    expect(await original.ensureLoadedForWorkspace("/workspace", old, "remote-a")).toBe(false);
    expect(old.loadMcpFromUserDirectory).toHaveBeenCalledOnce();
    expect(useMcpStore.getState().currentDirectoryService).toBe(next);
  } finally {
    pending.resolve({ servers: [] });
    useMcpStore.setState(original);
  }
});
