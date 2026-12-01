import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
