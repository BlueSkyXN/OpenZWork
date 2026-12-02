import type { SessionRow } from "@zcode-dev/plugin-api/sessions";

type PreviewRow = {
  kind: "turnHeader" | "userInput" | "assistantText";
  rowId: number;
  turnId: string;
  sourceCommandId?: string;
  text: string;
};
const MAX_ROWS = 200;
const ROW_CHARS = 8192;
const WINDOW_CHARS = 65536;

/** 视图只保存有界预览，完整工具输出和正文由原会话持有。 */
export class ConversationPreview {
  private rows = new Map<number, PreviewRow>();
  private chars = 0;
  clear() {
    this.rows.clear();
    this.chars = 0;
  }
  ordered() {
    return [...this.rows.values()].sort((a, b) => a.rowId - b.rowId);
  }
  update(incoming: readonly SessionRow[]) {
    for (const row of incoming) {
      if (row.kind !== "userInput" && row.kind !== "assistantText" && row.kind !== "turnHeader")
        continue;
      const previous = this.rows.get(row.rowId);
      if (previous) this.chars -= previous.text.length;
      let text = row.kind === "turnHeader" ? "" : row.text;
      if (text.length > ROW_CHARS) {
        // V8 的子串可能继续持有整条模型输出。只拷贝用于显示的前缀。
        let end = ROW_CHARS - 1;
        const last = text.charCodeAt(end - 1);
        if (last >= 0xd800 && last <= 0xdbff) end--;
        text = Buffer.from(text.slice(0, end), "utf8").toString("utf8") + "…";
      }
      this.rows.set(row.rowId, {
        rowId: row.rowId,
        turnId: row.turnId,
        kind: row.kind,
        text,
        ...("sourceCommandId" in row ? { sourceCommandId: row.sourceCommandId } : {}),
      });
      this.chars += text.length;
      if (this.rows.size > MAX_ROWS || this.chars > WINDOW_CHARS) {
        for (const oldest of this.ordered()) {
          if (this.rows.size <= MAX_ROWS && this.chars <= WINDOW_CHARS) break;
          this.rows.delete(oldest.rowId);
          this.chars -= oldest.text.length;
        }
      }
    }
  }
}
