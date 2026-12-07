import { expect, it } from "vitest";
import {
  consumeV4ComposerDraftAttachments,
  stageV4ComposerDraftAttachments,
} from "@/v4/composer/composerDraftWorkspaceTransfer.js";

it("delivers opened files once to the focused composer for the selected draft", () => {
  // OW-P068：旧草稿、其他工作区和未聚焦的输入框都不能提前消费这次打开操作。
  const input = { openFilePaths: ["/fixture/first.pdf", "/fixture/second.png"] };
  stageV4ComposerDraftAttachments("/project", undefined, 3, input);

  expect(consumeV4ComposerDraftAttachments("/other", 3, true)).toBeNull();
  expect(consumeV4ComposerDraftAttachments("/project", 2, true)).toBeNull();
  expect(consumeV4ComposerDraftAttachments("/project", 3, false)).toBeNull();
  expect(consumeV4ComposerDraftAttachments("/project", 3, true)).toEqual(input);
  expect(consumeV4ComposerDraftAttachments("/project", 3, true)).toBeNull();
});

it("discards an obsolete file request and preserves whole-draft attachment handoffs", () => {
  stageV4ComposerDraftAttachments("/project", undefined, 4, {
    openFilePaths: ["/fixture/old.pdf"],
  });
  expect(consumeV4ComposerDraftAttachments("/project", 5, true)).toBeNull();
  expect(consumeV4ComposerDraftAttachments("/project", 4, true)).toBeNull();

  const handoff = { attachments: [] };
  stageV4ComposerDraftAttachments("/project", "remote-workspace", 5, handoff);
  expect(consumeV4ComposerDraftAttachments("/project", 5, true)).toBeNull();
  expect(consumeV4ComposerDraftAttachments("remote-workspace", 5, false)).toEqual(handoff);
});
