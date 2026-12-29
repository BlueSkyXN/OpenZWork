import type { ChapterDecision, ChapterPlan } from "./contract.js";
import { isWithdrawal } from "./content.js";

// 只用可辨认的对象判断两条要求互不相干。版本号、流水号不能证明它们属于不同项目。
function subjects(text: string) {
  const ids = new Set<string>();
  for (const m of text.matchAll(
    /\b[A-Z][a-z]+(?:[A-Z][a-zA-Z]*)+\b|\b[A-Z][a-zA-Z]*\b(?=\s*\p{Script=Han})|(?:项目|任务|模块|工程|project\s+|module\s+)\s*[:：]?\s*([A-Za-z][\w-]{0,62})\b|[「《“]([^」》”\n]{1,48})[」》”]/gu,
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
  return (text.match(/[^，,。；;！？!?\n]+[，,。；;！？!?]?/gu) ?? [])
    .filter((part) => !grant.test(part) || isWithdrawal(part))
    .map((part) => part.trim())
    .filter(Boolean)
    .join("\n");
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
  text = text.trim().replace(/^(?:更正|纠正|修正|仅改|只改)[：:\s]*/u, "");
  const match = /^(.+?)(?:改为|改成|更新为|为|是|[:：=]|\s+)\s*(\S+)$/u.exec(text.trim());
  if (!match) return;
  const field = match[1]!
    .replace(correction, "")
    .replace(/[\s：:]/gu, "")
    .replace(/^的/u, "");
  // “还是…”等省略了字段名，不能仅凭系词或空格把指代语当成独立字段。
  if (field && !/^(?:还|仍|依旧|(?:原|旧)值)$/u.test(field)) return { field, value: match[2]! };
}

// 跨窗口没有可复用的章节编号。项目名或模块名有一个相同还不够，须逐一核对完整对象和字段。
function factKey(scope: Set<string>, field: string) {
  return JSON.stringify([...scope, field]);
}

// 后置归属限定前一个事实，不能切成两条各自删留。原句保持原样，归属只参与匹配。
const trailingScope =
  /^([^，,]+)[，,]\s*(?:(?:归属|隶属|属)于?\s*)?((?:项目|工程|模块|任务)\s*[:：]?\s*[\p{L}\p{N}_-]{1,63})[，,。！；;]?$/u;
// 只把引出下文的说明视为转述。正文提到“引用”时，后面仍可能是本人的选区批注。
const quoteHeading =
  /^(?:(?:以下|下面|下文|这是).*(?:原话|原文|转述|引述|引用)|.+的(?:原话|原文)|(?:转述|引述|引用)(?:如下)?)[。：:；;]?$/u;

// 只在核对更正时识别并列的回查请求。保留分隔符和前半句的全部限定，不能按任意逗号截断。
function splitLookup(sentence: string) {
  if (!correction.test(sentence)) return [sentence];
  const cut = sentence.search(/[，,]\s*(?:(?:然后|接着|请|再)\s*){0,2}(?:回到|回顾|回想)/u);
  if (cut < 0 || /转述|引述|引用|不同意|不采纳|不认可|没有同意|并非/u.test(sentence.slice(cut)))
    return [sentence];
  return [sentence.slice(0, cut + 1), sentence.slice(cut + 1)];
}

function statements(text: string, forRecall = false) {
  let quotedBlock = forRecall && /```|~~~|^\s*>|[:：][ \t]*\r?\n/mu.test(text);
  // 并列分句有自己明确的对象就按各自对象判断，省略主语时仍保留本句范围。
  const sentences = text.match(/[^。！？；;\n]+[。！？；;]?|[。！？；;\n]/gu) ?? [];
  const clauses = forRecall ? sentences.flatMap(splitLookup) : sentences;
  return clauses.flatMap((raw) => {
    if (forRecall && quoteHeading.test(raw.trim())) quotedBlock = true;
    const sentenceScope = subjects(raw);
    const qualifier = forRecall ? trailingScope.exec(raw) : null;
    const parts = qualifier ? [raw] : (raw.match(/[^，,]+[，,]?|[，,]/gu) ?? []);
    // 先看完后文再采信句首的更正。附带的归属或“其余不变”不改变表态，
    // 其他尾句可能是在转述、否认或附加条件，不能用前半句覆盖旧证据。
    const direct =
      parts.length === 1 ||
      (parts.length === 2 &&
        /^(?:其余|其他)[^，,]*?(?:不变|照旧)[。！；;]?$/u.test(parts[1]!.trim()));
    return parts.map((part, index) => {
      const clause = qualifier?.[1] ?? part.replace(/[，,]$/u, "");
      const local = subjects(clause);
      if (qualifier && local.size) local.add(qualifier[2]!.replace(/[\s:：]/gu, "").toLowerCase());
      const scope = local.size ? local : sentenceScope;
      const fact = assignment(clause, scope);
      // 回读只采信独立、明确的更正。后接说明不能让改向词扩散到其他字段，
      // 也不能把逗号后的转述、疑问、引文或含有“更正”的字段值当成改向。
      const corrects = forRecall
        ? index === 0 &&
          direct &&
          !quotedBlock &&
          !/[?？“”"‘’']|[吗么吧][，,。！；;]?$/u.test(raw) &&
          /^(?:更正|纠正|修正|仅改|只改)|(?:更正为|修正为|改为|改成|更新为)\s*\S+$/u.test(
            clause.trim(),
          )
        : correction.test(raw);
      return {
        raw: part,
        scope,
        ...fact,
        key: forRecall && local.size && fact ? factKey(local, fact.field) : undefined,
        stop: stopsAction(part),
        corrects,
      };
    });
  });
}

// 转述状态只在同一段来源内延续。换行仍属于原文，不能按换行猜测是否有独立批注。
function recallStatements(user: string, parts?: readonly string[]) {
  return parts && parts.length > 1
    ? parts.flatMap((part, i) => statements(i ? "\n" + part : part, true))
    : statements(user, true);
}

type RetiredFact = { scope: Set<string>; field: string; value: string; key?: string };
type Fields = Map<string, Set<string>>;
export interface Revision {
  user: string;
  retired: RetiredFact[];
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
  const passive = passiveFacts(text);
  if (!revision?.retired.length) return passive;
  return statements(
    passive,
    revision.retired.some((fact) => fact.key !== undefined),
  )
    .filter(
      ({ raw, scope, field, value }) =>
        !revision.retired.some((old) => {
          if (old.key && scope.size && factKey(scope, old.field) !== old.key) return false;
          if (distinct(scope, old.scope)) return false;
          // 独立的字段赋值比孤立词项更可靠：不同字段可以恰好取同一值。
          if (field) return old.field === field && old.value === value;
          return echoes(raw, old.value);
        }),
    )
    .map((part) => part.raw)
    .join("")
    .trim();
}

// 从新到旧逐条消费。活动窗口和回读共用此判定；回读按原始问答定位，展示前另行剔除许可。
export function createRevisionFilter(recall?: { current: readonly string[] }) {
  // 回读只有已核实的本人原句。按时间倒序处理，同一事实最近一次明确更正优先。
  const updates = new Map<string, string>();
  function remember({ key, corrects, value }: ReturnType<typeof statements>[number]) {
    if (corrects && key && value && !updates.has(key)) updates.set(key, value);
  }
  for (const text of recall?.current.toReversed() ?? []) {
    if (correction.test(text)) statements(text, true).reverse().forEach(remember);
  }
  const stops = new Set<string>();
  let generalStop = false;
  const edits = new Map<string, Set<string>>();
  function apply(
    text: string,
    wholeReplacement = false,
    explicit?: Fields,
    parts?: readonly string[],
  ): Revision {
    const retired: RetiredFact[] = [];
    const sentences = recall ? recallStatements(text, parts) : statements(text);
    let changed = false;
    const kept: string[] = [];
    for (const sentence of sentences.reverse()) {
      const { scope, field, stop, corrects, raw, key } = sentence;
      const stopped = generalStop || (stops.size > 0 && !distinct(scope, stops));
      const replacement = field && explicit?.get(field);
      const targets = field && edits.get(field);
      const updated = key && updates.get(key);
      const stale =
        (updated !== undefined && updated !== sentence.value) ||
        (replacement && !distinct(scope, replacement)) ||
        (targets && scope.size > 0 && !distinct(scope, targets));
      if (stale && field && sentence.value)
        retired.push({ scope, field, value: sentence.value, key });
      const remaining = stale ? "" : stopped ? passiveFacts(raw) : raw;
      if (remaining !== raw) changed = true;
      if (remaining) kept.push(remaining);
      // 倒序扫描，先处理当前原句再登记它的影响，不会让较早的撤销覆盖后续重新授权。
      if (stop) {
        if (!scope.size) generalStop = true;
        for (const id of scope) stops.add(id);
      }
      if (recall) remember(sentence);
      else if (corrects && scope.size && field) {
        const targets = edits.get(field) ?? new Set<string>();
        for (const id of scope) targets.add(id);
        edits.set(field, targets);
      }
    }
    const user = changed ? kept.reverse().join("").trim() : wholeReplacement ? "" : text;
    return { user, retired };
  }
  return apply;
}

// 查询词可能只命中最初的答复。索引只给出后续修订的候选位置，实际判定仍须读取并核对原文。
export function* revisionCandidates(
  rows: readonly { user: string; userParts?: readonly string[] }[],
  hits: readonly number[],
  quotes: readonly { user: string; pinned?: boolean; excerpt?: boolean }[],
) {
  const first = new Map<string, number>();
  for (const i of hits) {
    for (const { key } of recallStatements(rows[i]!.user, rows[i]!.userParts)) {
      if (key) first.set(key, Math.min(i, first.get(key) ?? i));
    }
  }
  if (!first.size) return;
  const pins = new Set(quotes.filter((q) => q.pinned && !q.excerpt).map((q) => q.user));
  for (let i = rows.length - 1; i > 0; i--) {
    const text = rows[i]!.user;
    const pinned = pins.has(text);
    if (!pinned && !correction.test(text)) continue;
    const matches = recallStatements(text, rows[i]!.userParts).some(
      ({ key, corrects }) => key && (corrects || pinned) && (first.get(key) ?? i) < i,
    );
    if (matches) yield i;
  }
}

// REPLACES 的临时编号不会持久化。缺少明确改向词时，只有当较晚原句和较早原句
// 删去对应字段后的剩余文字都能在当前边界逐字核对，才可排除矛盾旧值。
export function confirmedUpdates(
  pairs: readonly { user: string }[],
  quotes: readonly { user: string; pinned?: boolean; excerpt?: boolean }[],
) {
  const pins = new Set(quotes.filter((q) => q.pinned && !q.excerpt).map((q) => q.user));
  const excerpts = new Set(quotes.filter((q) => q.excerpt).map((q) => q.user));
  const confirmed = new Map<number, Fields>();
  if (!pins.size || !excerpts.size) return confirmed;
  const later: ReturnType<typeof statements> = [];
  for (let i = pairs.length - 1; i >= 0; i--) {
    const text = pairs[i]!.user;
    const parts = statements(text);
    if (pins.has(text)) {
      later.push(...parts);
      continue;
    }
    const keys: Fields = new Map();
    for (const { scope, field, value } of parts) {
      if (!field || scope.size !== 1) continue;
      const matching = later.filter(
        (s) => s.field === field && s.scope.size === 1 && !distinct(s.scope, scope),
      );
      if (matching.length !== 1 || matching[0]!.value === value) continue;
      const selected = keys.get(field) ?? new Set<string>();
      for (const name of scope) selected.add(name);
      keys.set(field, selected);
    }
    if (keys.size && excerpts.has(createRevisionFilter()(text, false, keys).user))
      confirmed.set(i, keys);
  }
  return confirmed;
}

// 查明替代关系后，旧要求和更正之间的模型答复不能独立证明原要求仍有效。
// 章节编号只定位原文；存在明确局部更正时，不能据此删除整个章节。
export function effectiveChapters(plan: ChapterPlan, decision?: ChapterDecision) {
  const chapters = [...plan.chapters];
  const retainedFacts = new Map<string, Revision>(),
    excluded = new Set<string>(),
    blockedDerived = new Set<string>();
  const byId = new Map(chapters.map((c, i) => [c.id, i]));
  const scopes = chapters.map((c) => subjects(c.user));
  const replacedIds = new Set<string>(decision?.replacements ? [] : decision?.replaced);
  const targetedFields = new Map<string, Map<string, Set<string>>>();
  for (const pair of decision?.replacements ?? []) {
    const start = byId.get(pair.old),
      end = byId.get(pair.next);
    if (start === undefined || end === undefined || distinct(scopes[start]!, scopes[end]!))
      continue;
    const target = statements(chapters[end]!.user);
    if (!target.some((s) => s.stop || s.corrects || isWithdrawal(s.raw))) {
      // 无改向词的显式替代，只有两端字段确实相交才缩小替代范围。
      const keys = targetedFields.get(pair.old) ?? new Map<string, Set<string>>();
      for (const { scope, field } of target) {
        if (!field) continue;
        const targets = keys.get(field) ?? new Set<string>();
        for (const name of scope) targets.add(name);
        keys.set(field, targets);
      }
      const matches = statements(chapters[start]!.user).some(
        ({ scope, field }) => field && keys.has(field) && !distinct(scope, keys.get(field)!),
      );
      if (matches) targetedFields.set(pair.old, keys);
      else replacedIds.add(pair.old);
    }
    for (let i = start; i < end; i++) {
      if (!distinct(scopes[i]!, scopes[end]!)) blockedDerived.add(chapters[i]!.id);
    }
  }
  const apply = createRevisionFilter();
  for (const cue of plan.recentChanges ?? []) apply(cue);
  if (plan.focus !== chapters.at(-1)?.user) apply(plan.focus);
  for (let i = chapters.length - 1; i >= 0; i--) {
    const chapter = chapters[i]!;
    const current = apply(
      chapter.user,
      replacedIds.has(chapter.id),
      targetedFields.get(chapter.id),
    );
    if (!current.user) excluded.add(chapter.id);
    else if (current.user !== chapter.user) {
      retainedFacts.set(chapter.id, current);
      blockedDerived.add(chapter.id);
      chapters[i] = { id: chapter.id, user: current.user, excerpt: true, reply: chapter.reply };
    }
  }
  return { chapters, retainedFacts, excluded, blockedDerived };
}
