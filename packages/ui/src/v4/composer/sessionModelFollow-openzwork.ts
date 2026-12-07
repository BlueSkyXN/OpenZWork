// OpenZWork(OZ-F015)：已打开的会话被别处切换模型时（Zbot 助理的模型设置、Bots 私聊、另一个客户端），
// 输入框只在首份快照读取会话模型，之后保留旧模型并在下一次发送时把会话切回去。
// 规则：本地草稿仍是上次观察到的会话模型，说明用户没有另选，草稿跟随会话；已另选的保留本地选择。
import type { ModelSelection } from "@zcode/shared";

export function sameSessionModel(
  a: ModelSelection | undefined,
  b: ModelSelection | undefined,
): boolean {
  return (
    a?.providerId === b?.providerId &&
    a?.modelId === b?.modelId &&
    a?.options?.reasoningLevel === b?.options?.reasoningLevel
  );
}

/** 会话模型变化且草稿未另选时返回新的会话模型；其余情况返回 undefined，草稿不变。 */
export function followedSessionModel(
  draft: ModelSelection | undefined,
  previous: ModelSelection | undefined,
  current: ModelSelection | undefined,
): ModelSelection | undefined {
  if (!current || !previous || sameSessionModel(current, previous)) return undefined;
  return sameSessionModel(draft, previous) ? current : undefined;
}
