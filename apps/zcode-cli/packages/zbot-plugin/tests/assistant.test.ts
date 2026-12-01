import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readProfile, saveProfile, profileContext } from "../src/profile.js";
import { ConversationPreview } from "../src/preview.js";
import type { SessionRow } from "@zcode-dev/plugin-api/sessions";
import { createCheckpointWriter } from "../src/checkpoint.js";
import { loadState, saveState } from "../src/storage.js";
import { acceptMirror, readMirrorRequest } from "../src/private-mirror.js";
import { writeFile } from "node:fs/promises";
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
  it("恢复相同的会话、委托与等待对账的发送", async () => {
    const path = await data();
    const state = await loadState(path);
    state.brainId = "sess_brain";
    state.pending = {
      requestId: "one",
      text: "review",
      model: "",
      brainId: "sess_brain",
    };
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
