import { readFile } from "node:fs/promises";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";

const page = await readFile(new URL("../dist/view.html", import.meta.url), "utf8");

it("切换时只有已显示的小 bot 能收件，回执保留随后编辑的草稿", async () => {
  const bots = ["A", "B"].map((id) => ({
    id,
    session: "sess_" + id,
    name: "Bot " + id,
    waiting: false,
  }));
  const readB = Promise.withResolvers<void>();
  const accepted = Promise.withResolvers<void>();
  const sent: { bot: string; text: string; requestId: string }[] = [];
  const snapshot = {
    locale: "en-US",
    ready: true,
    granted: true,
    brainId: "sess_core",
    pending: null,
    pendingRequests: [],
    items: [],
    messages: [],
    models: [],
    model: "",
    interactions: [],
    companions: { bots, runs: [] },
  };
  const dom = new JSDOM(page, {
    url: "https://example.test/",
    runScripts: "dangerously",
    beforeParse(window) {
      window.zcode = {
        ready: async () => {},
        subscribe() {},
        onResourceUpdated() {},
        listResources: async () => ({ resources: [] }),
        async callTool(method: string, args: { bot: string; text: string; requestId: string }) {
          if (method === "snapshot") return { structuredContent: snapshot };
          if (method === "companionChat") {
            if (args.bot === "B") await readB.promise;
            return {
              structuredContent: { bot: bots.find((b) => b.id === args.bot), messages: [] },
            };
          }
          if (method === "companionSend") {
            sent.push(args);
            await accepted.promise;
            return { structuredContent: { requestId: args.requestId, accepted: true } };
          }
          return { structuredContent: {} };
        },
      };
    },
  });
  try {
    const { document, Event } = dom.window;
    document.body.classList.add("standalone");
    const form = document.querySelector<HTMLFormElement>("#companionForm")!;
    const input = document.querySelector<HTMLTextAreaElement>("#companionText")!;
    const submit = document.querySelector<HTMLButtonElement>("#companionSubmit")!;
    const name = document.getElementById("companionName")!;
    const choose = (i: number) =>
      document.querySelectorAll<HTMLButtonElement>("#companionList button")[i]!.click();
    const type = (text: string) => {
      input.value = text;
      input.dispatchEvent(new Event("input"));
    };
    await vi.waitFor(() =>
      expect(document.querySelectorAll("#companionList button")).toHaveLength(2),
    );
    choose(0);
    await vi.waitFor(() => expect(name.textContent).toBe("Bot A"));
    type("留给 A");
    choose(1);
    expect(form.hidden).toBe(true);
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(sent).toHaveLength(0);
    readB.resolve();
    await vi.waitFor(() => expect(name.textContent).toBe("Bot B"));
    expect(input.value).toBe("");
    type("第一条");
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(sent).toMatchObject([{ bot: "B", text: "第一条" }]);
    type("第二条草稿");
    accepted.resolve();
    await vi.waitFor(() => expect(submit.disabled).toBe(false));
    expect(input.value).toBe("第二条草稿");
    choose(0);
    await vi.waitFor(() => expect(input.value).toBe("留给 A"));
    choose(1);
    await vi.waitFor(() => expect(input.value).toBe("第二条草稿"));
  } finally {
    dom.window.close();
  }
});
