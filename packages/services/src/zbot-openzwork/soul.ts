import { createHash } from "node:crypto";

/** 助理的 soul：工作区根目录的 SOUL.md，文件即事实。 */
export const SOUL_FILE = "SOUL.md";

/** 核心助理第一次准备工作区时写入的 soul，之后以文件为准。 */
export const CORE_SOUL = `# Zbot

- 怎么称呼使用者：你
- 我负责：替使用者查资料、整理和写文档；改代码的活交给对应项目的会话，跟进到有结果。
- 说话风格：简洁，先说结论。
`;

/** 小 bot 创建时用名字和岗位生成 soul。 */
export function companionSoul(name: string, role: string): string {
  return `# ${name.trim()}\n\n${role.trim()}\n`;
}

/** 修订号覆盖名字和内容：任一处被别处改过，保存时都能发现。 */
export function soulRevision(name: string, content: string): string {
  return createHash("sha256").update(`${name}\0${content}`).digest("hex");
}
