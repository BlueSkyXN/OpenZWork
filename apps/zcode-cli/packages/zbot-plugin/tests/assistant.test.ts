import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProfile, saveProfile, profileContext } from "../src/profile.js";
import { ConversationPreview } from "../src/preview.js";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";
import { createCheckpointWriter } from "../src/checkpoint.js";
import { loadState, saveState } from "../src/storage.js";
import { acceptMirror, readMirrorRequest } from "../src/private-mirror.js";
import { newState } from "../src/contract.js";
const temporary: string[] = [];
async function data() {
  const path = await mkdtemp(join(tmpdir(), "zbot-"));
  temporary.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
describe("Zbot 持久状态", () => {
  it("升级旧状态保留会话和未结委托，普通输入和中断的索引切换仍可恢复", async () => {
    const path = await data(),
      control = join(path, "state.json");
    const old = newState();
    old.brainId = "sess_brain";
    old.items = [
      { key: "call:old", callId: "old", title: "已有委托", status: "unknown", sequence: 1 },
    ];
    old.autoCommands = ["report0"];
    const { pendingInputs: _pendingInputs, reports: _reports, ...legacy } = old;
    await writeFile(control, JSON.stringify({ ...legacy, pending: null, reporting: null }));
    const state = await loadState(path);
    expect(state).toEqual(old);
    await saveState(path, state, false);
    const files = (await readdir(path)).filter((name) => name !== "state.json");
    expect(files).toHaveLength(1);
    const index = join(path, files[0]!);
    const before = await stat(index, { bigint: true });
    state.pendingInputs = [
      { requestId: "pending", text: "本人输入", model: "", brainId: state.brainId },
    ];
    await saveState(path, state, false);
    expect(await stat(index, { bigint: true })).toMatchObject({
      ino: before.ino,
      mtimeNs: before.mtimeNs,
    });
    const checkpoint = await readFile(control);
    expect(JSON.parse(checkpoint.toString())).not.toHaveProperty("items");
    const saved = await loadState(path);
    expect(saved).toEqual(state);
    state.items[0]!.status = "completed";
    await saveState(path, state, true);
    expect((await loadState(path)).items[0]!.status).toBe("completed");
    // 模拟备用槽已经写好，但进程在切换控制文件之前退出。
    await writeFile(control, checkpoint);
    expect(await loadState(path)).toEqual(saved);
  });
  it("恢复相同的会话、委托与等待对账的发送", async () => {
    const path = await data();
    const state = await loadState(path);
    state.brainId = "sess_brain";
    state.pendingInputs = [
      {
        requestId: "one",
        text: "review",
        model: "",
        brainId: "sess_brain",
      },
    ];
    await saveState(path, state);
    expect(await loadState(path)).toEqual(state);
    await writeFile(join(path, "state.json"), "invalid");
    await expect(loadState(path)).rejects.toThrow();
  });
  it("仅用户看到的待确认收件人可以绑定当前大脑", async () => {
    const path = await data();
    const request = {
      version: 1,
      brainId: "sess_brain",
      identity: "a".repeat(64),
      nonce: "first",
      label: "Test Feishu",
      createdAt: Date.now(),
    };
    await writeFile(join(path, "feishu-request.json"), JSON.stringify(request));
    expect(await readMirrorRequest(path, "sess_other")).toBeNull();
    await expect(acceptMirror(path, "sess_brain", "stale")).rejects.toThrow();
    await acceptMirror(path, "sess_brain", "first");
    await writeFile(
      join(path, "feishu-request.json"),
      JSON.stringify({ ...request, nonce: "second", identity: "b".repeat(64) }),
    );
    await expect(acceptMirror(path, "sess_brain", "second")).rejects.toThrow();
    expect(await readFile(join(path, "feishu-owner-sess_brain.json"), "utf8")).toContain(
      request.identity,
    );
  });
});

it("慢磁盘下等待同一批持久化屏障，失败可重试，关闭等最后一批落盘", async () => {
  let value = 0;
  const snapshots: number[] = [];
  const gates: PromiseWithResolvers<void>[] = [];
  const writer = createCheckpointWriter(async () => {
    snapshots.push(value);
    const gate = Promise.withResolvers<void>();
    gates.push(gate);
    await gate.promise;
  });
  const first = writer.save();
  await Promise.resolve();
  let tail = first;
  for (let n = 1; n <= 5000; n++) {
    value = n;
    tail = writer.save();
  }
  expect(snapshots).toEqual([0]);
  expect(writer.save()).toBe(tail);
  gates[0]!.resolve();
  await first;
  expect(snapshots).toEqual([0, 5000]);
  const failed = expect(tail).rejects.toThrow("disk busy");
  gates[1]!.reject(new Error("disk busy"));
  await failed;
  value++;
  const retry = writer.save();
  await Promise.resolve();
  expect(snapshots).toEqual([0, 5000, 5001]);
  gates[2]!.resolve();
  await retry;
  await writer.idle();
});

it("跨入口修改资料时核对版本，删除补充记忆后从下一次模型上下文移除", async () => {
  const path = await data(),
    initial = await readProfile(path);
  expect(profileContext(initial)).toBe("");
  const saved = await saveProfile(path, initial.revision, {
    name: "青禾",
    role: "整理委托",
    memory: "周报用中文",
  });
  expect(await readProfile(path)).toEqual(saved);
  expect(profileContext(saved)).toContain("周报用中文");
  await expect(
    saveProfile(path, initial.revision, { name: "旧编辑", role: "", memory: "" }),
  ).rejects.toThrow();
  const cleared = await saveProfile(path, saved.revision, {
    name: "青禾",
    role: "整理委托",
    memory: "",
  });
  expect(profileContext(cleared)).not.toContain("周报用中文");
  await expect(
    saveProfile(path, cleared.revision, { name: "a".repeat(1000), role: "", memory: "" }),
  ).rejects.toThrow();
});
it("流式大行只保留有限的聊天预览，工具正文不进入面板内存", () => {
  const preview = new ConversationPreview();
  for (let id = 0; id < 512; id++) {
    const text = "x".repeat(64000);
    preview.update([
      {
        rowId: id,
        turnId: "one",
        kind: id % 2 ? "assistantText" : "toolCall",
        text,
        output: { text },
      } as unknown as SessionRow,
    ]);
  }
  const rows = preview.ordered();
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.at(-1)?.rowId).toBe(511);
  expect(rows.reduce((n, r) => n + r.text.length, 0)).toBeLessThanOrEqual(65536);
  expect(rows.every((row) => row.kind === "assistantText" && row.text.endsWith("…"))).toBe(true);
  preview.clear();
  expect(preview.ordered()).toEqual([]);
});

it("从 0.3.0 升级后仅写控制记录，也能恢复旧输入、旧汇报和待补取交付", async () => {
  const root = await data(),
    state = newState();
  const session = {
    kind: "app" as const,
    sourceServerId: "local",
    workspacePath: "/project",
    sessionId: "sess_project",
  };
  const operation = { session, sessionId: session.sessionId, commandId: "one" };
  const { operationKey } = await import("../src/operations.js");
  const key = operationKey(operation);
  state.brainId = "sess_brain";
  state.items.push({
    key,
    operation,
    status: "completed",
    callId: "first",
    title: "旧交付",
    sequence: 1,
  });
  await saveState(root, state);
  const path = join(root, "state.json");
  const meta = JSON.parse(await readFile(path, "utf8"));
  const { pendingInputs: _inputs, reports: _reports, ...rest } = meta;
  await writeFile(
    path,
    JSON.stringify({
      ...rest,
      version: 2,
      pending: { brainId: state.brainId, model: "", requestId: "old", text: "旧输入" },
      reporting: { brainId: state.brainId, requestId: "report", events: [] },
    }),
  );
  const migrated = await loadState(root);
  await saveState(root, migrated, false);
  const disk = await loadState(root);
  expect(disk.pendingInputs[0]?.requestId).toBe("old");
  expect(disk.reports[0]?.requestId).toBe("report");
  expect(disk.items[0]?.deliveryPending).toBe(true);
});
