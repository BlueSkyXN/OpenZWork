// @vitest-environment jsdom
import { createElement as h, Fragment } from "react";
import { cleanup, render } from "@testing-library/react";
import { DropdownMenu, Popover } from "radix-ui";
import { afterEach, expect, it } from "vitest";

afterEach(() => {
  cleanup();
  document.body.style.removeProperty("pointer-events");
});

function layers(modelOpen: boolean, menu: "open" | "exiting" | "gone") {
  return h(
    Fragment,
    null,
    modelOpen && h(Popover.Root, { modal: true, open: true }, h(Popover.Content, {}, "Models")),
    menu !== "gone" &&
      h(
        DropdownMenu.Root,
        { open: menu === "open" },
        // forceMount 保留已关闭的菜单节点，模拟退出动画尚未结束。
        h(DropdownMenu.Content, { forceMount: true }, "Projects"),
      ),
  );
}

// OW-P079：仅最后一个仍要求屏蔽背景的弹层负责恢复原值，动画节点卸载顺序不应影响结果。
it.each(["模型先卸载", "菜单先卸载"])("项目菜单退出时%s", (order) => {
  const style = document.body.style;
  style.pointerEvents = "auto";
  const { rerender } = render(layers(true, "gone"));
  rerender(layers(true, "open"));
  expect(style.pointerEvents).toBe("none");
  rerender(layers(true, "exiting"));
  expect(style.pointerEvents).toBe("none");

  if (order === "模型先卸载") {
    rerender(layers(false, "exiting"));
    expect(style.pointerEvents).toBe("auto");
  } else {
    rerender(layers(true, "gone"));
    expect(style.pointerEvents).toBe("none");
  }
  rerender(layers(false, "gone"));
  expect(style.pointerEvents).toBe("auto");
});
