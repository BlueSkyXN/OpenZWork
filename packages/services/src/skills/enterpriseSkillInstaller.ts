import { createHash } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buffer } from "node:stream/consumers";
import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { parse as parseYaml } from "yaml";
import { fromBuffer, type Entry, type ZipFile } from "yauzl";
import { withFileLock } from "@zcode/shared/node";
import {
  enterpriseSkillDirectory,
  isEnterpriseSkillInstalled,
} from "@zcode/shared/enterprise-node";
import { enterpriseSkillSchema, type EnterpriseSkill } from "@zcode/shared/enterprise-protocol";

const MAX_ENTRIES = 2048;
const MAX_ARCHIVE = 32 * 1024 * 1024;
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_MARKDOWN = 1024 * 1024;
const INVALID_SEGMENT = /[<>:"\\|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

function openArchive(bytes: Uint8Array): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    fromBuffer(
      Buffer.from(bytes),
      { lazyEntries: true, strictFileNames: true, validateEntrySizes: true },
      (error, zip) => (error ? reject(error) : resolve(zip)),
    );
  });
}

async function readEntry(zip: ZipFile, entry: Entry) {
  const stream = await new Promise<Readable>((resolve, reject) => {
    zip.openReadStream(entry, (error, input) => (error ? reject(error) : resolve(input)));
  });
  const bytes = await buffer(stream);
  if (bytes.length !== entry.uncompressedSize || crc32(bytes) !== entry.crc32)
    throw new Error("企业技能文件校验失败");
  return bytes;
}

async function listFiles(zip: ZipFile) {
  if (zip.entryCount > MAX_ENTRIES) throw new Error("企业技能文件数超限");
  let expanded = 0;
  const seen = new Set<string>();
  const files: Entry[] = [];
  for (let index = 0; index < zip.entryCount; index++) {
    const pending = once(zip, "entry");
    zip.readEntry();
    const [entry] = (await pending) as [Entry];
    const directory = entry.fileName.endsWith("/");
    const path = directory ? entry.fileName.slice(0, -1) : entry.fileName;
    const canonical = path.normalize("NFC").toLowerCase();
    const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (
      entry.isEncrypted() ||
      (mode && mode !== (directory ? 0o040000 : 0o100000)) ||
      seen.has(canonical) ||
      path
        .split("/")
        .some(
          (segment) =>
            !segment ||
            Array.from(segment).some((char) => char.charCodeAt(0) < 32) ||
            INVALID_SEGMENT.test(segment),
        )
    ) {
      throw new Error("企业技能压缩包包含不安全或重复的文件");
    }
    seen.add(canonical);
    expanded += entry.uncompressedSize;
    if (!Number.isSafeInteger(expanded) || expanded > MAX_EXPANDED)
      throw new Error("企业技能解压大小超限");
    if (!directory) files.push(entry);
  }
  const entries = files.filter((item) => /(?:^|\/)SKILL\.md$/i.test(item.fileName));
  const main = entries[0];
  if (
    entries.length !== 1 ||
    !main ||
    !/^(?:[^/]+\/)?SKILL\.md$/.test(main.fileName) ||
    main.uncompressedSize > MAX_MARKDOWN
  ) {
    throw new Error("企业技能压缩包需要一个根目录 SKILL.md");
  }
  const prefix = main.fileName.slice(0, -"SKILL.md".length);
  if (files.some((item) => !item.fileName.startsWith(prefix)))
    throw new Error("企业技能文件应位于同一目录");
  return { files, prefix, main };
}

function validateMarkdown(bytes: Buffer) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  const fields = header && parseYaml(header, { maxAliasCount: 0 });
  if (
    !header ||
    !/^name:/m.test(header) ||
    !/^description:/m.test(header) ||
    typeof fields?.name !== "string" ||
    !fields.name.trim() ||
    typeof fields.description !== "string" ||
    !fields.description.trim()
  ) {
    throw new Error("企业技能 SKILL.md 需要 name 和 description");
  }
}

/** 只准备目录。所有包和依赖都成功后，由同步服务一次性发布生效快照。 */
export async function prepareEnterpriseSkill(input: {
  root: string;
  skill: EnterpriseSkill;
  bytes: Uint8Array;
}): Promise<void> {
  const { root, bytes } = input;
  const skill = enterpriseSkillSchema.parse(input.skill);
  if (
    bytes.byteLength > MAX_ARCHIVE ||
    (skill.sizeBytes !== undefined && skill.sizeBytes !== bytes.byteLength) ||
    createHash("sha256").update(bytes).digest("hex") !== skill.sha256.toLowerCase()
  ) {
    throw new Error("企业技能压缩包大小或摘要校验失败");
  }
  const target = enterpriseSkillDirectory(root, skill);
  const zip = await openArchive(bytes);
  try {
    const { files, prefix, main } = await listFiles(zip);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const staging = await mkdtemp(join(dirname(target), ".install-"));
    try {
      for (const file of files) {
        const contents = await readEntry(zip, file);
        if (file === main) validateMarkdown(contents);
        const destination = join(staging, file.fileName.slice(prefix.length));
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, contents, {
          flag: "wx",
          mode: (file.externalFileAttributes >>> 16) & 0o100 ? 0o700 : 0o600,
        });
      }
      // 原先同摘要目录残留非入口文件时 rename 永远失败。锁内复核后只替换已损坏的缓存。
      await withFileLock(target, async () => {
        if (await isEnterpriseSkillInstalled(root, skill)) return;
        const old = await lstat(target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        });
        if (!old) return rename(staging, target);
        const damaged = staging + ".damaged";
        await rename(target, damaged);
        try {
          await rename(staging, target);
        } catch (error) {
          await rename(damaged, target);
          throw error;
        }
        await rm(damaged, { recursive: true, force: true });
      });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } finally {
    zip.close();
  }
}
