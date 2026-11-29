import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createProjectId,
  createSessionId,
  createToolCallId,
  createTraceId,
  type ExecutionPort,
  type PermissionBrokerPort,
  type PermissionRuleset,
} from "@zcode/contracts";
import { createSqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.js";
import { PermissionService } from "../src/permission/service.js";
import { persistProjectPermissionUpdates } from "../src/tool/executor/permission-rules-persistence.js";
import { applyPermissionUpdates } from "../src/tool/executor/permission-rules.js";
import { createToolExecutor } from "../src/tool/executor.js";
import { createBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.js";
import { bashToolEntry } from "../src/tool/handlers/bash.js";
import { createToolRegistry } from "../src/tool/registry.js";

function verdict(command: string, rules: PermissionRuleset) {
  return new PermissionService().checkPermission(
    {
      input: { command },
      mode: "build",
      riskLevel: bashToolEntry.metadata.riskLevel,
      toolName: "Bash",
    },
    { ...bashToolEntry.metadata, permission: bashToolEntry.permission },
    rules,
    createBashPermissionRulePolicy(command),
  ).decision;
}

describe("OZ-C017 提权命令的字面授权", () => {
  it.each([
    "sudo -u fixture git add example",
    "env LANG=C sudo git add example",
    "echo example && sudo git add example",
    "  sudo git add 'fixture:*'  ",
  ])("建议完整的输入 %j", (command) => {
    expect(createBashPermissionRulePolicy(command).suggestedPermissionUpdates).toEqual([
      { type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: command }] },
    ]);
  });

  it("重试只保存一次，过期或范围不同的回执不会产生放行规则", () => {
    const command = "sudo git add example";
    const updates = createBashPermissionRulePolicy(command).suggestedPermissionUpdates;
    const saved = applyPermissionUpdates({ version: 1, scope: "session" }, updates, command);
    expect(applyPermissionUpdates(saved, updates, command)).toEqual(saved);
    expect(saved).toEqual({ version: 1, scope: "session", allowExactBashCommands: [command] });
    for (const rule of [
      { toolName: "Bash" },
      { toolName: "Bash", ruleContent: "sudo git add:*" },
      { toolName: "Write" },
    ]) {
      const other = applyPermissionUpdates(
        { version: 1 },
        [{ type: "addRules", behavior: "allow", rules: [rule] }],
        command,
      );
      expect(other).toEqual({ version: 1 });
    }
    expect(applyPermissionUpdates({ version: 1 }, updates, null)).toEqual({ version: 1 });
  });

  it("审批经过原有消息格式，SQLite 重开后只允许相同命令，历史规则继续生效", async () => {
    const root = await mkdtemp(join(tmpdir(), "openzwork-bash-grant-"));
    const dbPath = join(root, "session.sqlite");
    const sessionId = createSessionId("literal-session"),
      projectID = createProjectId("literal-project");
    const command = "sudo git add 'fixture:*'";
    const historical = [{ toolName: "Bash", ruleContent: "sudo git status:*" }];
    let store = await createSqliteSessionStore({ dbPath });
    try {
      await store.createSession({
        id: sessionId,
        projectID,
        directory: root,
        slug: "literal",
        title: "literal",
        version: "test",
      });
      await store.saveProjectPermission({
        projectID,
        permission: { version: 1, allow: historical },
      });
      const registry = createToolRegistry();
      registry.register(bashToolEntry);
      const broker = vi.fn<PermissionBrokerPort["requestPermission"]>(async (request) => ({
        decision: "allow",
        permissionUpdates: request.suggestedPermissionUpdates,
      }));
      const run = vi.fn<ExecutionPort["run"]>(async () => ({
        status: "completed",
        exitCode: 0,
        stdout: { text: "", bytes: 0, truncated: false },
        stderr: { text: "", bytes: 0, truncated: false },
        durationMs: 0,
        timedOut: false,
        cancelled: false,
        startedAt: new Date(0),
        completedAt: new Date(0),
      }));
      const executor = createToolExecutor({
        registry,
        permissionService: new PermissionService(),
        permissionBroker: { requestPermission: broker },
        executionPort: { run } as ExecutionPort,
        emitEvent: async () => {},
        sessionStore: store,
        mode: "build",
        workingDirectory: root,
        workspaceRoot: root,
        sessionId,
      });
      await executor.execute({ id: createToolCallId("approve"), name: "Bash", input: { command } });
      expect(broker).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
      broker.mockResolvedValueOnce({ decision: "allow" });
      await executor.execute({
        id: createToolCallId("once"),
        name: "Bash",
        input: { command: "sudo git add once" },
      });
      broker.mockImplementationOnce(async (request) => ({
        decision: "deny",
        permissionUpdates: request.suggestedPermissionUpdates,
      }));
      await executor.execute({
        id: createToolCallId("deny"),
        name: "Bash",
        input: { command: "sudo git add denied" },
      });
      expect(run).toHaveBeenCalledTimes(2);
      await store.close();
      store = await createSqliteSessionStore({ dbPath });
      const rules = (await store.getProjectPermission(projectID))!;
      expect(rules.allow).toEqual(historical);
      expect(rules.allowExactBashCommands).toEqual([command]);
      expect(verdict(command, rules)).toBe("allow");
      for (const other of ["sudo git add 'fixture:other'", command + " ", "sudo git add example"])
        expect(verdict(other, rules)).toBe("ask");
      expect(verdict("sudo git status --short", rules)).toBe("allow");
      expect(verdict(command, { ...rules, deny: [{ toolName: "Bash" }] })).toBe("deny");
      expect(verdict(command, { version: 1, allow: rules.allow })).toBe("ask");
      const peer = await createSqliteSessionStore({ dbPath });
      try {
        const concurrent = ["sudo git add first", "sudo git add second"];
        await Promise.all(
          [store, peer].map((sessionStore, index) => {
            const input = concurrent[index]!;
            return persistProjectPermissionUpdates(
              { sessionStore, sessionId },
              createBashPermissionRulePolicy(input).suggestedPermissionUpdates,
              { traceId: createTraceId(), sessionId },
              input,
            );
          }),
        );
        const latest = await store.getProjectPermission(projectID);
        expect(new Set(latest?.allowExactBashCommands)).toEqual(new Set([command, ...concurrent]));
        const groupID = createSessionId("literal-group");
        await store.createSession({
          id: groupID,
          projectID,
          permission: { scope: "session" },
          directory: root,
          slug: "group",
          title: "group",
          version: "test",
        });
        await Promise.all(
          [store, peer].map((connection, index) => {
            const input = concurrent[index]!;
            return connection.updateScopedPermission(groupID, (current) =>
              applyPermissionUpdates(
                current,
                createBashPermissionRulePolicy(input).suggestedPermissionUpdates,
                input,
              ),
            );
          }),
        );
        const group = (await store.getSession(groupID))?.permission;
        expect(group?.scope).toBe("session");
        expect(new Set(group?.allowExactBashCommands)).toEqual(new Set(concurrent));
        await expect(
          peer.updateScopedPermission(groupID, () => {
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        expect((await store.getSession(groupID))?.permission).toEqual(group);
        expect(await store.getProjectPermission(projectID)).toEqual(latest);
      } finally {
        await peer.close();
      }
    } finally {
      await store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
