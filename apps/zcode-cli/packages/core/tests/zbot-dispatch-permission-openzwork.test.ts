// OZ-F015：实际工具执行器只在普通 build 审批处使用 Host 所签的本次许可。
import { expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  createTurnId,
  createToolCallId,
  type SessionStorePort,
} from "@zcode/contracts";
import type { AppSessionControl, AppSessionTrustedContext } from "@zcode/session-control/contracts";
import { PermissionService, defaultPermissionConfig } from "../src/permission/service.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { sessionControlToolsByKind } from "../src/tool/session-control/index.js";

async function run(
  options: { permit?: string; deny?: boolean; projectAsk?: boolean; plan?: boolean } = {},
) {
  const sessionId = createSessionId("sess_core");
  const turnId = createTurnId("turn");
  const registry = createToolRegistry();
  const entry = sessionControlToolsByKind.app.find((t) => t.metadata.name === "SendToSession")!;
  const allow = vi.fn(async () => options.permit ?? null);
  const dispatch = vi.fn(async (_permit?: string) => ({ status: "completed" }));
  registry.register({ ...entry, handler: async (_input, ctx) => dispatch(ctx.dispatchPermit) });
  const broker = vi.fn(async () => ({ decision: "deny" as const }));
  const executor = createToolExecutor({
    registry,
    mode: "build",
    sessionId,
    turnId,
    traceContext: createRootTraceContext({ sessionId, turnId }),
    permissionService: new PermissionService({
      ...defaultPermissionConfig,
      disallowedTools: new Set(options.deny ? ["SendToSession"] : []),
    }),
    permissionBroker: { requestPermission: broker },
    emitEvent: async () => {},
    sessionControl: {
      kind: "app",
      authorizeDispatch: allow,
      control: {} as AppSessionControl,
      context: () => ({}) as AppSessionTrustedContext,
    },
    ...(options.projectAsk
      ? {
          sessionStore: {
            getSession: async () => ({ projectID: "project" }),
            getProjectPermission: async () => ({ ask: [{ toolName: "SendToSession" }] }),
          } as unknown as SessionStorePort,
        }
      : {}),
    ...(options.plan
      ? { sessionModePort: { isPlanEnabled: () => true, getPrePlanMode: () => "build" } as never }
      : {}),
  });
  await executor.execute({
    id: createToolCallId("write"),
    name: "SendToSession",
    input: { sessionId: "sess_target", prompt: "更新清单" },
  });
  return { allow, dispatch, broker };
}
it("已授权的调用免去普通确认，许可只在本次实际执行上下文里传递", async () => {
  const h = await run({ permit: "signed" });
  expect(h.allow).toHaveBeenCalledTimes(1);
  expect(h.broker).not.toHaveBeenCalled();
  expect(h.dispatch).toHaveBeenCalledWith("signed");
});
it("未授权走原审批，显式拒绝、项目强制询问与计划模式都不查询原生许可", async () => {
  const ask = await run();
  expect(ask.broker).toHaveBeenCalledTimes(1);
  expect(ask.dispatch).not.toHaveBeenCalled();
  for (const mode of [{ deny: true }, { projectAsk: true }, { plan: true }]) {
    const h = await run({ ...mode, permit: "signed" });
    expect(h.allow).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
  }
});
