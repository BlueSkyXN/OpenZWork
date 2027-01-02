import type { ChapterDecision, ChapterPlan } from "./contract.js";
import { isWithdrawal } from "./content.js";
import { chapterSections, type ChapterSections } from "./origin.js";

// 只用可辨认的对象判断两条要求互不相干。版本号、流水号不能证明它们属于不同项目。
// 修复原因：原 (?:[A-Z][a-zA-Z]*)+ 在连续大写后遇数字/下划线触发指数级回溯（ReDoS），
// 与单次 [A-Z][a-zA-Z]* 匹配的正则语言完全等价且严格线性。
function subjects(text: string) {
  const ids = new Set<string>();
  for (const m of text.matchAll(
    /\b[A-Z][a-z]+[A-Z][a-zA-Z]*\b|\b[A-Z][a-zA-Z]*\b(?=\s*\p{Script=Han})|(?:项目|任务|模块|工程|project\s+|module\s+)\s*[:：]?\s*([A-Za-z][\w-]{0,62})\b|[「《“]([^」》”\n]{1,48})[」》”]/gu,
  )) {
    ids.add((m[1] ?? m[2] ?? m[0]).toLowerCase());
  }
  return ids;
}
function distinct(a: Set<string>, b: Set<string>) {
  return a.size > 0 && b.size > 0 && ![...a].some((s) => b.has(s));
}

// 授权与普通事实按分句分开。只删整段许可，不能通过截掉否定词改变原意。
const grant =
  /(?:获准|已获.{0,20}(?:许可|授权)|(?:同意|可以|允许|批准|授权|开始|执行).{0,32}(?:改|写|编辑|提交|发布|部署|动手|实现))|\b(?:approved|authorized|allowed to|may now|can now|go ahead and)\b/iu;
export function passiveFacts(text: string) {
  if (!grant.test(text)) return text;
  // 只在剔除许可处断开原文。逐分句插入换行会把更正词和字段拆散，长答复摘录时就会漏掉紧随的否认。
  return text
    .replace(/[^，,。；;！？!?\n]+[，,。；;！？!?]?/gu, (part) =>
      grant.test(part) && !isWithdrawal(part) && !deniesChange(part) ? "\n" : part,
    )
    .trim();
}

// 更正事实和撤回操作是两种关系。只在明确要求停止操作或撤回许可时淘汰旧许可，
// “不要忘记记录”“没有撤销”之类的句子仍以原貌参与排序。
function stopsAction(text: string) {
  if (/[?？]|是否/u.test(text)) return false;
  const withdrawal = /(?:撤回|撤销|收回|作废|取消)/u.exec(text);
  if (withdrawal) {
    // 主动句和状态句共用谓词与对象。否定只限定撤销动作，不能把“尚未被撤销”当成撤销。
    const before = text.slice(0, withdrawal.index);
    if (/(?:没有|并非|不|未|勿|别|禁止)(?:要|应|得|需要|会|曾|经|被|予以|已|\s)*$/u.test(before))
      return false;
    const after = text.slice(withdrawal.index + withdrawal[0].length);
    return /授权|许可|权限|要求|安排|编辑|修改/u.test(before + after);
  }
  if (/\b(?:do not|never) revoke\b/iu.test(text)) return false;
  return /停手|停下|只(?:看|读|讨论)|仅(?:看|讨论)|(?:暂停|停止|不许|不准|禁止|不能|不要|先别|先不|不允许|不再允许)\s*(?:再|继续|进行|对.{1,20}进行)?(?:改|修|编辑|动手|写|执行|提交|发布|部署|操作|开发|动|[。；！\n]|$)|\b(?:revoke|withdraw|read.only|stop|pause|(?:do not|don.t|no longer) (?:edit|write|deploy|commit))\b/iu.test(
    text,
  );
}

const correction = /更正|纠正|修正|仅改|只改|改为|改成|更新为/u;
// 只匹配简单的字段赋值，用原文中的字段名而非值的格式判断是否是同一事实。
function assignment(part: string, scope: Set<string>) {
  if (grant.test(part) || isWithdrawal(part) || part.length > 512) return;
  let text = part
    .trim()
    .replace(/[。！？；;.!?]$/u, "")
    .toLowerCase();
  for (const id of scope) text = text.replace(id, " ");
  text = text.trim().replace(/^(?:更正|纠正|修正|仅改|只改)[：:，,\s]*/u, "");
  const match = /^(.+?)(?:\s*(更正为|修正为|改为|改成|更新为|为|是|[:：=])\s*|\s+)(\S+)$/u.exec(
    text.trim(),
  );
  if (!match) return;
  const field = match[1]!
    .replace(correction, "")
    .replace(/[\s：:]/gu, "")
    .replace(/^的/u, "");
  // “还是…”等省略了字段名，不能仅凭系词或空格把指代语当成独立字段。
  if (field && !/^(?:还|仍|依旧|(?:原|旧)值)$/u.test(field))
    return { field, value: match[3]!, changed: correction.test(match[2] ?? "") };
}

// 跨窗口没有可复用的章节编号。项目名或模块名有一个相同还不够，须逐一核对完整对象和字段。
function factKey(scope: Set<string>, field: string) {
  return JSON.stringify([...scope, field]);
}

// 后置归属限定前一个事实，不能切成两条各自删留。原句保持原样，归属只参与匹配。
const trailingScope =
  /^([^，,]+)[，,]\s*(?:(?:归属|隶属|属)于?\s*)?((?:项目|工程|模块|任务)\s*[:：]?\s*[\p{L}\p{N}_-]{1,63})[，,。！；;]?$/u;
// 同一条记录可能在一个项目名下列出多个字段。项目边界和原标点只随本次解析存在。
const leadingProject =
  /^\s*(?:(?:更正|纠正|修正|仅改|只改)[：:，,\s]*)?(?:(项目|工程)\s*[:：]?\s*([\p{L}\p{N}_-]{1,63})|([\p{L}\p{N}_-]{1,63})\s*(项目|工程))\s*[，,]$/u;
const correctionPause = /^\s*(?:更正|纠正|修正|仅改|只改)\s*[，,]\s*/u;
const startsCorrection = /^\s*(?:更正|纠正|修正|仅改|只改)/u;
type ProjectGroup = { prefix: string; qualifier: string; ending: string; hasObject?: boolean };
function scopeName(value: string) {
  return value.replace(/[\s:：]/gu, "").toLowerCase();
}

// 先分出项目限定，再核对它指向的字段。项目名里的空格不能充当字段和值的分隔符。
function fieldProject(text: string) {
  const limit = /(?:只|仅)?(?:适用|属)于\s*((?:项目|工程)\s*\S+)$/u.exec(text);
  if (!limit) return;
  const subject = text.slice(0, limit.index);
  const field = /^(?:这|该)[个项]?(.{1,32})$/u.exec(subject)?.[1];
  if (!field && assignment(subject, subjects(subject))) return;
  return { field, project: scopeName(limit[1]!) };
}

function scopedClauses(raw: string) {
  const sentenceScope = subjects(raw);
  const suffix = trailingScope.exec(raw.replace(correctionPause, ""));
  const parts: string[] = [];
  // “更正，”是下一项的引导语，既可出现在项目名前，也可出现在项目名与字段之间。
  for (const piece of suffix ? [raw] : (raw.match(/[^，,]+[，,]?|[，,]/gu) ?? [])) {
    const last = parts.at(-1);
    if (last && last.replace(correctionPause, "") === "") parts[parts.length - 1] += piece;
    else parts.push(piece);
  }
  let group: ProjectGroup | undefined;
  const result = [];
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i]!;
    const project = i + 1 < parts.length ? leadingProject.exec(part) : undefined;
    if (project) {
      group = {
        prefix: part,
        qualifier: scopeName((project[1] ?? project[4]!) + (project[2] ?? project[3]!)),
        ending: "",
      };
      part = parts[++i]!;
    }
    if (group) group.ending = /[，,。！？；;]$/u.exec(part)?.[0] ?? "";
    const clause = suffix?.[1] ?? part.replace(/[，,]$/u, "");
    const qualifier = suffix ? scopeName(suffix[2]!) : group?.qualifier;
    const local = subjects(clause);
    const fact = assignment(clause, local);
    // 逗号把赋值和项目回指分成了两项。只在紧邻的回指点名同一字段时核对，保留两项原文。
    const next = parts[i + 1];
    const limit =
      fact && next ? fieldProject(next.replace(/[，,。！；;]$/u, "").trim()) : undefined;
    const projectMatches =
      limit?.field && limit.field === fact?.field ? qualifier === limit.project : undefined;
    if (group && fact && local.size) group.hasObject = true;
    // 项目本身就是范围。没有独立英文对象名的中文字段也不能退回无范围的整句替代。
    if (qualifier && (local.size || fact)) local.add(qualifier);
    result.push({
      part,
      explicit:
        fact?.changed ||
        startsCorrection.test(part) ||
        (!!project && startsCorrection.test(project[0])),
      group,
      qualifier,
      projectMatches,
      otherField: projectMatches === undefined ? limit?.field : undefined,
      unnamedField: !!limit && !limit.field,
      fact,
      scope: local.size ? local : sentenceScope,
      scoped: local.size > 0,
    });
  }
  return result;
}

// 问答共用原分组。删除首项时项目名归给下一项，删除末项时沿用该组的结束标点。
function retainedText(parts: readonly { raw: string; group?: ProjectGroup }[]) {
  return parts
    .map(({ raw, group }, index) => {
      if (!group) return raw;
      const prefix = group === parts[index - 1]?.group ? "" : group.prefix;
      return (
        prefix + (group === parts[index + 1]?.group ? raw : raw.replace(/[，,]$/u, group.ending))
      );
    })
    .join("")
    .trim();
}
// 只把引出下文的说明视为转述。正文提到“引用”时，后面仍可能是本人的选区批注。
const quoteHeading =
  /^(?:(?:以下|下面|下文|这是).*(?:原话|原文|转述|引述|引用)|.+的(?:原话|原文)|(?:转述|引述|引用)(?:如下)?)[。：:；;]?$/u;
const qualification = /(转述|引述|引用)|(?:不|没(?:有)?|未)(?:同意|采纳|认可)/u;
const previousSentence = /^\s*(?:[上前]一?句|这句|该句)\s*[，,]?\s*/u;

function deniesChange(text: string) {
  const stance = text
    .replace(previousSentence, "")
    .trim()
    .replace(/[，,。！；;]$/u, "");
  const marker = qualification.exec(stance);
  if (!marker || marker[1]) return false;
  const before = stance.slice(0, marker.index).trim();
  const after = stance.slice(marker.index + marker[0].length).trim();
  return (
    /^(?:我|本人)?(?:并)?$/u.test(before) &&
    (!after || /^(?:[上前]一?句|(?:这|该)[项次个]?(?:更正|更改|修改|改动))$/u.test(after))
  );
}

// 回读摘录按整段计费。后句限定了更正时，装不下两句就一起跳过。
export function withDenial(part: string, text: string, end: number) {
  if (!correction.test(part)) return part;
  const rest = text.slice(end);
  const pointer = previousSentence.exec(rest)?.[0] ?? "";
  const next = /^\s*[^，,。；;！？!?\n]+[，,。；;！？!?]?/u.exec(rest.slice(pointer.length))?.[0];
  return next && deniesChange(next) ? part + pointer + next : part;
}

// 只把独立的来源说明或不采纳表态接回前句。带其他宾语的意见和引出下文的标题各有自己的范围。
function qualifiesPrevious(raw: string, previous: ReturnType<typeof scopedClauses>) {
  const pointer = previousSentence.exec(raw);
  const [first, following] = raw.slice(pointer?.[0].length ?? 0).split(/[，,。！；;]/u, 2);
  const head = first!.trim();
  if ((pointer || head.startsWith("这是")) && quoteHeading.test(head) && !/[:：]$/u.test(head))
    return true;
  // 只核对显式回指同一字段的归属，不把对另一字段的补充当作前一句的限定。
  const limited = fieldProject(head);
  if (limited?.field) {
    return previous.some(
      ({ fact, qualifier }) => fact?.field === limited.field && qualifier !== limited.project,
    );
  }
  // 本人可能在同一句先说明归属，再表明态度。归属中另有对象或态度另带宾语时不回指。
  const stance =
    following && /^这是[^:：的]+的[^:：]+$/u.test(head) && !subjects(head).size
      ? following.trim()
      : head;
  const marker = qualification.exec(stance);
  if (!marker?.[1]) return deniesChange(stance);
  const before = stance.slice(0, marker.index).trim();
  const after = stance.slice(marker.index + marker[0].length).trim();
  return /^(?:这|我|本人)?(?:只|仅)?是$/u.test(before) && !after;
}

// 只在核对更正时识别并列的回查请求。保留分隔符和前半句的全部限定，不能按任意逗号截断。
function splitLookup(sentence: string) {
  if (!correction.test(sentence)) return [sentence];
  const cut = sentence.search(/[，,]\s*(?:(?:然后|接着|请|再)\s*){0,2}(?:回到|回顾|回想)/u);
  if (cut < 0 || qualification.test(sentence.slice(cut)) || sentence.slice(cut).includes("并非"))
    return [sentence];
  return [sentence.slice(0, cut + 1), sentence.slice(cut + 1)];
}

function statements(text: string, forRecall = false) {
  // 并列分句有自己明确的对象就按各自对象判断，省略主语时仍保留本句范围。
  const sentences = text.match(/[^。！？；;\n]+[。！？；;]?|[。！？；;\n]/gu) ?? [];
  const clauses = sentences.flatMap(splitLookup);
  const parsed = clauses.map(scopedClauses);
  // 句号不是来源边界。保留原文和换行，先标记被紧邻后句限定的原句，再判断能否替代。
  const qualified = new Set<number>();
  // 引用块只限定从标记开始的材料，后附引文不能使前面完整的本人更正失效。
  const block = /```|~~~|^[ \t]*>|[:：][ \t]*\r?\n/mu.exec(text)?.index ?? text.length;
  let offset = 0;
  let quotedFrom = clauses.length;
  let previous: number | undefined;
  for (const [index, raw] of clauses.entries()) {
    offset += raw.length;
    if (offset > block) {
      quotedFrom = index;
      break;
    }
    if (!raw.trim()) continue;
    if (previous !== undefined && qualifiesPrevious(raw, parsed[previous]!))
      qualified.add(previous);
    else if (quoteHeading.test(raw.trim())) {
      quotedFrom = index;
      break;
    }
    previous = index;
  }
  return clauses.flatMap((raw, position) => {
    const parts = parsed[position]!;
    // 末尾再次确认同一字段的项目时，按前面的实际赋值核对单项或并列改值。
    const claims = parts.at(-2)?.projectMatches ? parts.slice(0, -1) : parts;
    // 先看完后文再采信句首的更正。附带的归属或“其余不变”不改变表态，
    // 其他尾句可能是在转述、否认或附加条件，不能用前半句覆盖旧证据。
    const direct =
      claims.length === 1 ||
      (claims.length === 2 &&
        /^(?:其余|其他)[^，,]*?(?:不变|照旧)[。！；;]?$/u.test(claims[1]!.part.trim()));
    const asserted =
      position < quotedFrom &&
      !qualified.has(position) &&
      !/[?？“”"‘’']|[吗么吧][，,。！；;]?$/u.test(raw) &&
      (direct || !qualification.test(raw));
    // 只放行同一项目、同一对象下逐项写明的改值。不能把首项的改向词传播给普通赋值，
    // 也不能把取值中提到的改向词、重复字段或尾句限定当成第二次更正。
    const first = claims[0];
    const parallel =
      claims.length > 1 &&
      first?.group !== undefined &&
      claims.every(
        ({ group, scope, explicit, fact }) =>
          group === first.group &&
          fact &&
          explicit &&
          scope.size === first.scope.size &&
          [...scope].every((id) => first.scope.has(id)),
      ) &&
      new Set(claims.map((p) => p.fact!.field)).size === claims.length;
    return parts.map(({ part, explicit, group, scope, scoped, fact }, index) => {
      // 同组出现了对象名，省略对象的其他字段不能退回项目级匹配，也不能猜测沿用前一个对象。
      const projectOnly = group && scope.size === 1 && scope.has(group.qualifier);
      const ambiguous = projectOnly && group.hasObject;
      // 归属冲突时保留字段键，避免 REPLACES 把同一字段的另一处赋值当成唯一依据。
      const { projectMatches, otherField, unnamedField } = parts[index]!;
      const adopted = asserted && !ambiguous && projectMatches !== false;
      // 字面不同不证明是另一字段。单项改值先记下需要核实的字段，等看到原问中的两项赋值再判断。
      const tail =
        index === 0 && parts.length === 2 && group && !projectOnly ? parts[1] : undefined;
      const otherKey = tail && otherField ? factKey(scope, otherField) : undefined;
      // 选材仍支持先指明对象和字段、再给出该字段值的两段式改写。回读不推断省略的对象。
      const continuation =
        !forRecall &&
        index === 1 &&
        parts.length === 2 &&
        scope.size > 0 &&
        !scoped &&
        fact &&
        correction.test(parts[0]!.part) &&
        parts[0]!.part.slice(0, -1).trimEnd().endsWith(fact.field);
      const corrects =
        adopted &&
        (continuation || parallel || (index === 0 && explicit && (direct || !!otherKey)));
      return {
        raw: part,
        group,
        projectOnly,
        scope,
        ...fact,
        key:
          !ambiguous && fact && (scoped || continuation) ? factKey(scope, fact.field) : undefined,
        asserted: adopted,
        otherKey,
        // 尾项另有范围却没有可核对的字段时，模型的替代建议也不能替本人消除歧义。
        unclearScope:
          !direct && !otherKey && !!tail && (unnamedField || (tail.scoped && !tail.fact)),
        stop: stopsAction(part),
        corrects,
      };
    });
  });
}

// 转述状态只在同一段来源内延续。换行仍属于原文，不能按换行猜测是否有独立批注。
function sourceStatements(user: string, parts?: ChapterSections, forRecall = true) {
  if (parts === "merged") {
    // 换行不能证明来源。只要分段会改变该事实的归属或采纳结论，就保留原句且不据此替代其他事实。
    const separate = user
      .split("\n")
      .flatMap((line, i) => statements(i ? "\n" + line : line, forRecall));
    return statements(user, forRecall).map((whole, i) => {
      const other = separate[i];
      if (whole.key && other?.key === whole.key && other.value === whole.value) {
        if (whole.asserted === other.asserted && whole.corrects === other.corrects) return whole;
      }
      return { ...whole, asserted: false, corrects: false };
    });
  }
  return parts && parts.length > 1
    ? parts.flatMap((part, i) => statements(i ? "\n" + part : part, forRecall))
    : statements(user, forRecall);
}

type RetiredFact = { scope: Set<string>; field: string; value: string; key?: string };
type Fields = Set<string>;
export interface Revision {
  user: string;
  retired: RetiredFact[];
  position: number;
  // 只在本次倒序核对中共享。两端的本人原句读完后，才有依据筛选中间答复。
  ranges: ReadonlyMap<string, { start: number; end: number }>;
}

// 只去掉与被替代事实相关的答复分句。旧值作为独立词项比较，不能因编号含有同一子串就删掉整个回单。
function echoes(raw: string, value: string) {
  const lower = raw.toLowerCase();
  for (let pos = lower.indexOf(value); pos >= 0; pos = lower.indexOf(value, pos + value.length)) {
    if (!/[\w-]/u.test(lower[pos - 1] ?? "") && !/[\w-]/u.test(lower[pos + value.length] ?? ""))
      return true;
  }
  return false;
}
export function independentReply(text: string, revision?: Revision) {
  if (!revision || (!revision.retired.length && !revision.ranges.size)) return passiveFacts(text);
  // 先用答复原文核实项目与前后限定。预先剔除许可会用换行拆散原分组，使旧值失去归属。
  const parts = statements(text, true);
  const kept = parts.filter(({ raw, scope, field, value, key, asserted }) => {
    if (!asserted) return true;
    // 跨回合只认完整的对象、字段和原值。不能把另一项目恰好相同的数值当成复述。
    if (key && value) {
      const range = revision.ranges.get(JSON.stringify([key, value]));
      if (range && range.start < revision.position && revision.position < range.end) return false;
    }
    return !revision.retired.some((old) => {
      if (old.key && scope.size && factKey(scope, old.field) !== old.key) return false;
      if (distinct(scope, old.scope)) return false;
      // 独立的字段赋值比孤立词项更可靠：不同字段可以恰好取同一值。
      if (field) return old.field === field && old.value === value;
      return echoes(raw, old.value);
    });
  });
  return passiveFacts(kept.length === parts.length ? text : retainedText(kept));
}

// 完整键包含项目、对象和字段。只认同组中各一次的本人赋值，不借用别处的字段。
function fieldGroups(parts: ReturnType<typeof statements>) {
  const groups = new Map<string, ProjectGroup | undefined>();
  for (const { key, group, asserted } of parts) {
    if (key) groups.set(key, asserted && !groups.has(key) ? group : undefined);
  }
  return groups;
}

function hasFieldPair(groups: ReturnType<typeof fieldGroups>, key: string, otherKey: string) {
  const group = groups.get(key);
  return !!group && group === groups.get(otherKey);
}

// 从新到旧逐条消费。活动窗口和回读共用此判定；回读按原始问答定位，展示前另行剔除许可。
export function createRevisionFilter(recall?: { current: readonly string[] }) {
  // 回读只有已核实的本人原句。按时间倒序处理，同一事实最近一次明确更正优先。
  // 从窗口末尾向前编号，位置越小表示越早。每一对原值和更正只记录区间，不复制中间答复。
  let position = 0;
  const updates = new Map<string, { value: string; position: number; otherKey?: string }[]>();
  const ranges = new Map<string, { start: number; end: number }>();
  function remember({ key, corrects, value, otherKey }: ReturnType<typeof statements>[number]) {
    if (!corrects || !key || !value) return;
    // 未证实的回指不能挡住更早的明确更正。遇到首条无需其他字段作证的更正即可停止收集。
    const candidates = updates.get(key) ?? [];
    if (candidates.length && !candidates.at(-1)?.otherKey) return;
    candidates.push({ value, position, otherKey });
    updates.set(key, candidates);
  }
  for (const text of recall?.current.toReversed() ?? []) {
    if (correction.test(text)) statements(text, true).reverse().forEach(remember);
  }
  const stops = new Set<string>();
  let generalStop = false;
  function apply(
    text: string,
    wholeReplacement = false,
    explicit?: Fields,
    parts?: ChapterSections,
    excerpt = false,
  ): Revision {
    position--;
    const retired: RetiredFact[] = [];
    const sentences = sourceStatements(text, parts, !!recall);
    let groups: ReturnType<typeof fieldGroups> | undefined;
    let changed = false;
    const kept: { raw: string; group?: ProjectGroup }[] = [];
    for (const sentence of sentences.reverse()) {
      const { scope, field, stop, raw, key } = sentence;
      const stopped = generalStop || (stops.size > 0 && !distinct(scope, stops));
      const updated = key
        ? updates
            .get(key)
            ?.find(
              ({ otherKey }) =>
                !otherKey ||
                (!excerpt && hasFieldPair((groups ??= fieldGroups(sentences)), key, otherKey)),
            )
        : undefined;
      // 选材与回读共用完整事实键。只重合项目名或模块名不能使另一对象的旧值失效。
      // 原句本身也可能只是转述或未获采纳。删掉赋值会让紧邻的来源和否定句失去指向。
      const superseded = updated && updated.value !== sentence.value;
      // 摘录可能已去掉包含对象名的首项，仅剩的项目名不足以重新认领该字段。
      const stale =
        sentence.asserted &&
        !(excerpt && sentence.projectOnly) &&
        (superseded || (key && explicit?.has(key)));
      if (stale && field && sentence.value) {
        retired.push({ scope, field, value: sentence.value, key });
        if (superseded && !excerpt && updated.position > position + 1)
          ranges.set(JSON.stringify([key, sentence.value]), {
            start: position,
            end: updated.position,
          });
      }
      const remaining = stale ? "" : stopped ? passiveFacts(raw) : raw;
      if (remaining !== raw) changed = true;
      if (remaining) kept.push({ raw: remaining, group: sentence.group });
      // 倒序扫描，先处理当前原句再登记它的影响，不会让较早的撤销覆盖后续重新授权。
      if (stop) {
        if (!scope.size) generalStop = true;
        for (const id of scope) stops.add(id);
      }
      // 旧摘录可能恰好丢了归属或否认句。它可以被更新，但不能反过来证明本人更正了更早的事实。
      if (!excerpt) remember(sentence);
    }
    const user = changed ? retainedText(kept.reverse()) : wholeReplacement ? "" : text;
    return { user, retired, position, ranges };
  }
  return apply;
}

// 查询词可能只命中最初的答复。索引只给出后续修订的候选位置，实际判定仍须读取并核对原文。
export function* revisionCandidates(
  rows: readonly { user: string; userParts?: readonly string[] }[],
  hits: readonly number[],
  quotes: readonly { user: string; pinned?: boolean; excerpt?: boolean }[],
) {
  const origins = new Map<string, { index: number; groups: ReturnType<typeof fieldGroups> }[]>();
  for (const i of hits) {
    const groups = fieldGroups(sourceStatements(rows[i]!.user, rows[i]!.userParts));
    for (const key of groups.keys()) {
      const sources = origins.get(key) ?? [];
      sources.push({ index: i, groups });
      origins.set(key, sources);
    }
  }
  if (!origins.size) return;
  const pins = new Set(quotes.filter((q) => q.pinned && !q.excerpt).map((q) => q.user));
  for (let i = rows.length - 1; i > 0; i--) {
    const text = rows[i]!.user;
    const pinned = pins.has(text);
    if (!pinned && !correction.test(text)) continue;
    const matches = sourceStatements(text, rows[i]!.userParts).some(
      ({ key, corrects, otherKey, unclearScope }) =>
        key &&
        (corrects || (pinned && !unclearScope)) &&
        origins
          .get(key)
          ?.some(
            ({ index, groups }) => index < i && (!otherKey || hasFieldPair(groups, key, otherKey)),
          ),
    );
    if (matches) yield i;
  }
}

// 没有明确改向词时，选材和回读都只核对两端唯一、本人采纳的完整事实。
// 同一字段表述多次或来源不明时，不能靠最后一个值或片段中的词语决定替代。
function implicitFields(
  prior: ReturnType<typeof statements>,
  later: ReturnType<typeof statements>,
) {
  const groups = fieldGroups(prior);
  function values(parts: ReturnType<typeof statements>) {
    const result = new Map<string, string | undefined>();
    for (const { key, value, asserted, otherKey, unclearScope } of parts) {
      if (!key) continue;
      const supported =
        parts === prior || (!unclearScope && (!otherKey || hasFieldPair(groups, key, otherKey)));
      result.set(key, asserted && supported && !result.has(key) ? value : undefined);
    }
    return result;
  }
  const next = values(later);
  const keys: Fields = new Set();
  for (const [key, value] of values(prior)) {
    const updated = next.get(key);
    if (value && updated && value !== updated) keys.add(key);
  }
  return keys;
}

// REPLACES 的临时编号不会持久化。缺少明确改向词时，只有当较晚原句和较早原句
// 删去对应字段后的剩余文字都能在当前边界逐字核对，才可排除矛盾旧值。
export function confirmedUpdates(
  pairs: readonly { user: string; userParts?: readonly string[] }[],
  quotes: readonly { user: string; pinned?: boolean; excerpt?: boolean }[],
) {
  const pins = new Set(quotes.filter((q) => q.pinned && !q.excerpt).map((q) => q.user));
  const excerpts = new Set(quotes.filter((q) => q.excerpt).map((q) => q.user));
  const confirmed = new Map<number, Fields>();
  if (!pins.size || !excerpts.size) return confirmed;
  const later: ReturnType<typeof statements> = [];
  for (let i = pairs.length - 1; i >= 0; i--) {
    const { user: text, userParts } = pairs[i]!;
    const parts = sourceStatements(text, userParts);
    if (pins.has(text)) {
      if (!correction.test(text) && !isWithdrawal(text)) later.push(...parts);
      continue;
    }
    const keys = implicitFields(parts, later);
    if (keys.size && excerpts.has(createRevisionFilter()(text, false, keys, userParts).user))
      confirmed.set(i, keys);
  }
  return confirmed;
}

// 两端均为单一、无对象的同字段指令时，仍可显式替代，例如“用端口 A”改为“用端口 B”。
function singleInstruction(parts: ReturnType<typeof statements>) {
  const [item] = parts;
  if (parts.length === 1 && item?.asserted && !item.scope.size && item.field) return item;
}

// 章节编号只定位原文。明确更正统一由下方的倒序筛选处理，不能按名称交集屏蔽中间回单。
export function effectiveChapters(plan: ChapterPlan, decision?: ChapterDecision) {
  const chapters = [...plan.chapters];
  const revisions: Revision[] = [];
  const revised = new Set<string>(),
    excluded = new Set<string>(),
    blockedDerived = new Set<string>();
  const byId = new Map(chapters.map((c, i) => [c.id, i]));
  const scopes = chapters.map((c) => subjects(c.user));
  const replacedIds = new Set<string>();
  const targetedFields = new Map<string, Fields>();
  for (const pair of decision?.replacements ?? []) {
    const start = byId.get(pair.old),
      end = byId.get(pair.next);
    if (start === undefined || end === undefined || chapters[end]!.excerpt) continue;
    const target = sourceStatements(
      chapters[end]!.user,
      chapterSections.get(chapters[end]!),
      false,
    );
    if (target.some((s) => s.stop)) {
      // 只有撤销操作许可时，中间的答复才不能单独证明原指令仍然有效。
      if (distinct(scopes[start]!, scopes[end]!)) continue;
      for (let i = start; i < end; i++) {
        if (!distinct(scopes[i]!, scopes[end]!)) blockedDerived.add(chapters[i]!.id);
      }
      continue;
    }
    const text = chapters[end]!.user;
    if (correction.test(text) || isWithdrawal(text) || chapters[start]!.excerpt) continue;
    const prior = sourceStatements(
      chapters[start]!.user,
      chapterSections.get(chapters[start]!),
      false,
    );
    const keys = implicitFields(prior, target);
    if (keys.size) {
      const fields = targetedFields.get(pair.old) ?? new Set<string>();
      for (const key of keys) fields.add(key);
      targetedFields.set(pair.old, fields);
    } else {
      const old = singleInstruction(prior);
      const next = singleInstruction(target);
      if (old && next && old.field === next.field && old.value !== next.value)
        replacedIds.add(pair.old);
    }
  }
  const apply = createRevisionFilter();
  for (const cue of plan.recentChanges?.toReversed() ?? []) apply(cue);
  if (plan.focus !== chapters.at(-1)?.user) apply(plan.focus);
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    const current = apply(
      chapter.user,
      replacedIds.has(chapter.id),
      targetedFields.get(chapter.id),
      chapterSections.get(chapter),
      chapter.excerpt,
    );
    revisions[i] = current;
    if (!current.user) excluded.add(chapter.id);
    else if (current.user !== chapter.user) {
      revised.add(chapter.id);
      blockedDerived.add(chapter.id);
      chapters[i] = { id: chapter.id, user: current.user, excerpt: true, reply: chapter.reply };
    }
  }
  return { chapters, revisions, revised, excluded, blockedDerived };
}
