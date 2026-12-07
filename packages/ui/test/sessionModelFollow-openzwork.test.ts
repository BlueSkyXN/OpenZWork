// OZ-F015：已打开的会话被别处切换模型时，输入框在未另选的情况下跟随（docs/specs/zbot-openzwork.md「助理的模型」）。
import { expect, it } from "vitest";
import {
  followedSessionModel,
  sameSessionModel,
} from "@/v4/composer/sessionModelFollow-openzwork.js";

const model = (modelId: string, reasoningLevel?: string) => ({
  providerId: "p",
  modelId,
  ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
});

it("会话模型被别处切换、草稿仍是上次观察到的模型时跟随，包括只换档位", () => {
  expect(followedSessionModel(model("a", "high"), model("a", "high"), model("b", "low"))).toEqual(
    model("b", "low"),
  );
  expect(followedSessionModel(model("a", "high"), model("a", "high"), model("a", "low"))).toEqual(
    model("a", "low"),
  );
});

it("草稿已另选、会话模型未变或没有上次观察时保持草稿", () => {
  expect(followedSessionModel(model("c"), model("a"), model("b"))).toBeUndefined();
  expect(followedSessionModel(model("a"), model("a"), model("a"))).toBeUndefined();
  expect(followedSessionModel(model("a"), undefined, model("b"))).toBeUndefined();
  expect(followedSessionModel(model("a"), model("a"), undefined)).toBeUndefined();
  // 本机发送了另选的模型后，会话追上草稿，草稿不需要改。
  expect(followedSessionModel(model("b"), model("a"), model("b"))).toBeUndefined();
});

it("按服务商、模型与思考档位比较", () => {
  expect(sameSessionModel(model("a", "high"), model("a", "high"))).toBe(true);
  expect(sameSessionModel(model("a", "high"), model("a"))).toBe(false);
  expect(sameSessionModel({ providerId: "q", modelId: "a" }, model("a"))).toBe(false);
  expect(sameSessionModel(undefined, undefined)).toBe(true);
});
