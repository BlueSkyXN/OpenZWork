import { describe, expect, it } from "vitest";
import { readDispatch, updateOperation } from "../src/operations.js";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";

const session = {
  kind: "app",
  sessionId: "sess_target",
  workspacePath: "/project",
} as const;
const operation = {
  session,
  sessionId: session.sessionId,
  commandId: "cmd_first",
};
const receipt = {
  requestId: "dispatch",
  session,
  operation,
  admission: "accepted",
  delivery: "queued",
};
const row = (value: unknown, extras = {}) =>
  ({
    kind: "toolCall",
    toolName: "SendToSession",
    toolCallId: "tool-1",
    rowId: 10,
    turnId: "turn-1",
    status: "success",
    input: { prompt: "Review the report" },
    output: { text: JSON.stringify(value) },
    ...extras,
  }) as unknown as SessionRow;
describe("Zbot 委托回执", () => {
  it("分别校验派工的接纳、创建与目标操作", () => {
    const first = readDispatch(row(receipt), "sess_brain");
    const second = readDispatch(
      row({ ...receipt, operation: { ...operation, commandId: "cmd_next" } }),
      "sess_brain",
    );
    expect(first?.operation).toEqual(operation);
    expect(second?.key).not.toBe(first?.key);
    expect(
      readDispatch(row({ ...receipt, admission: "rejected" }), "sess_brain")?.operation,
    ).toBeUndefined();
    expect(
      readDispatch(
        row(
          { ...receipt, firstInput: "unknown", creation: "created" },
          { toolName: "CreateSession" },
        ),
        "sess_brain",
      )?.operation,
    ).toBeUndefined();
    expect(
      readDispatch(
        row(receipt, {
          output: {
            text: "{}",
            truncated: { totalBytes: 5000, ref: "preview" },
          },
        }),
        "sess_brain",
      )?.status,
    ).toBe("unknown");
    expect(readDispatch(row(receipt), "sess_target")).toBeUndefined();
  });
  it("每次待处理有独立事件，空闲和未知不能结束，终态不再回退", () => {
    const item = readDispatch(row(receipt), "sess_brain")!;
    expect(updateOperation(item, "idle")).toBe(false);
    updateOperation(item, "needs_attention");
    const visit = item.sequence;
    expect(updateOperation(item, "needs_attention")).toBe(false);
    updateOperation(item, "running");
    updateOperation(item, "needs_attention");
    expect(item.sequence).toBeGreaterThan(visit);
    updateOperation(item, "unknown");
    expect(item.status).toBe("needs_attention");
    updateOperation(item, "completed");
    expect(updateOperation(item, "running")).toBe(false);
  });
});

it("明确的权限与入参前置拒绝关闭委托，传输错误保持未知", () => {
  for (const toolName of ["SendToSession", "CreateSession"] as const) {
    for (const code of ["permission_denied", "invalid_input", "session_not_found", "not_found"]) {
      const refused = row({}, { toolName, status: "error", error: { code, message: "rejected" } });
      expect(readDispatch(refused, "sess_brain")?.status).toBe("rejected");
    }
    const unknown = row(
      {},
      { toolName, status: "error", error: { code: "tool_execution_failed", message: "unavailable" } },
    );
    expect(readDispatch(unknown, "sess_brain")?.status).toBe("unknown");
  }
  const createRejected = row(
    {
      requestId: "dispatch",
      creation: "rejected",
      firstInput: "rejected",
      delivery: "none",
      reason: "桌面派工授权已变化，请重新发起。",
    },
    { toolName: "CreateSession" },
  );
  expect(readDispatch(createRejected, "sess_brain")?.status).toBe("rejected");
});

it("E2E 范围计算同时兼容单份与多份 spec 声明", async () => {
  const { resolveZbotE2ePaths } = await import("../scripts/e2e-scope.mjs");
  const modules = [{ id: "zbot-plugin", roots: ["apps/zcode-cli/packages/zbot-plugin/src"] }];
  const base = {
    modules: ["zbot-plugin"],
    paths: ["packages/services/src/extensions/zbot-*-openzwork.ts"],
    hooks: ["packages/desktop/src/host/index.ts"],
    tests: ["apps/zcode-cli/packages/zbot-plugin/tests/operations.test.ts"],
  };
  expect(resolveZbotE2ePaths({ ...base, spec: "docs/specs/zbot-openzwork.md" }, modules)).toContain(
    "docs/specs/zbot-openzwork.md",
  );
  const multi = resolveZbotE2ePaths(
    { ...base, spec: ["docs/specs/zbot-openzwork.md", "docs/specs/zbot-extra-openzwork.md"] },
    modules,
  );
  expect(multi).toEqual(
    expect.arrayContaining([
      "apps/zcode-cli/packages/zbot-plugin/src",
      "docs/specs/zbot-openzwork.md",
      "docs/specs/zbot-extra-openzwork.md",
      ".github/workflows/ci.yml",
    ]),
  );
  expect(resolveZbotE2ePaths({ ...base, spec: undefined }, modules)).not.toContain(undefined);
});
