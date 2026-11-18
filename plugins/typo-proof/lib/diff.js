/**
 * 字符级比较：返回对齐后的操作序列，以及其中「可接受的编辑」。
 *
 * 模型只负责把句子改对，定位一律由这里的 LCS 算——不让模型自报位置，
 * 它给的偏移经常差一个字。
 *
 * 三类编辑的取舍是这套工具的口径核心：
 *  - replace：单字换单字，一句里可以有多处（「的/地/得」这类错常成对出现）；
 *  - insert / delete：补一个字、删一个字，整句只能有一处——两处以上的增删
 *    几乎都是模型在改写句子，不是笔误；
 *  - 增删一次最多 MAX_EDIT_LEN 个字，再长就是整词替换，归改写。
 */

/** 单次增删最多认几个字。再长就不是笔误，是模型在改句子。 */
export const MAX_EDIT_LEN = 3;

/**
 * 最长公共子序列，返回对齐后的操作序列。
 * @param {string} before - 原文。
 * @param {string} after - 模型输出。
 * @returns {Array<{ kind: 'same' | 'del' | 'ins', text: string }>} 操作序列。
 */
export function diffOps(before, after) {
  const a = Array.from(String(before));
  const b = Array.from(String(after));
  const rows = a.length;
  const cols = b.length;
  const table = Array.from({ length: rows + 1 }, () => new Uint16Array(cols + 1));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }

  const ops = [];
  const push = (kind, text) => {
    if (text === "") return;
    const last = ops.at(-1);
    if (last !== undefined && last.kind === kind) last.text += text;
    else ops.push({ kind, text });
  };

  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (a[i] === b[j]) {
      push("same", a[i]);
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      push("del", a[i]);
      i += 1;
    } else {
      push("ins", b[j]);
      j += 1;
    }
  }
  if (i < rows) push("del", a.slice(i).join(""));
  if (j < cols) push("ins", b.slice(j).join(""));
  return ops;
}

/**
 * 从操作序列里取出可接受的编辑。
 *
 * 形状判定：
 *  - `del` 一个字 + 紧邻 `ins` 一个字 → `replace`，一句里允许多处；
 *  - 只有 `ins`（前面没有配对的删除）→ `insert`，插入点是「第 pos 个字之前」；
 *  - 只有 `del`（后面没有配对的插入）→ `delete`，删的是第 pos 个字起的 orig。
 *
 * 除此之外的形状都只记账、不产出编辑：整词替换、删两个补一个字、一处替换加一处增删，
 * 这些多半是模型在改写句子，不是改错别字。
 * @param {Array<{ kind: string, text: string }>} ops - 操作序列。
 * @returns {{ edits: Array<{ kind: 'replace'|'insert'|'delete', pos: number, orig: string, sugg: string }>, changed: number }} 编辑与改动量。
 */
export function extractEdits(ops) {
  const edits = [];
  let position = 0;
  let pending = null;
  let stray = 0;

  for (const op of ops) {
    if (op.kind === "same") {
      // 删除后面跟着相同字：这不是替换，是纯删除，pending 必须在这里落地。
      // 少了这一步，句末之外的所有「多打了一个字」都会被静默吞掉。
      if (pending !== null) {
        edits.push({ kind: "delete", pos: pending.pos, orig: pending.chars.join(""), sugg: "" });
        pending = null;
      }
      position += Array.from(op.text).length;
      continue;
    }
    const chars = Array.from(op.text);
    if (op.kind === "del") {
      pending = { pos: position, chars };
      position += chars.length;
      continue;
    }
    // ins：前面紧挨着一次删除才算替换；pending 为 null 才是真正的纯插入。
    if (pending !== null && chars.length === 1 && pending.chars.length === 1) {
      edits.push({ kind: "replace", pos: pending.pos, orig: pending.chars[0], sugg: chars[0] });
    } else if (pending === null) {
      edits.push({ kind: "insert", pos: position, orig: "", sugg: op.text });
    } else {
      // 删几个补几个、或者删了又补不同长度：整词替换，按改写记账。
      stray += pending.chars.length + chars.length;
    }
    pending = null;
  }
  if (pending !== null) {
    edits.push({ kind: "delete", pos: pending.pos, orig: pending.chars.join(""), sugg: "" });
  }

  // 结构闸：增删必须「全句唯一」，且不能和替换混在一起。
  // 混着来就是「改一个字顺便补一个字」，那不是笔误，是改写。
  const replaces = edits.filter((edit) => edit.kind === "replace");
  const sideEdits = edits.filter((edit) => edit.kind !== "replace");
  let accepted = replaces;
  let dropped = [];
  if (sideEdits.length === 1 && replaces.length === 0) {
    const only = sideEdits[0];
    if (Array.from(only.sugg || only.orig).length <= MAX_EDIT_LEN) accepted = [only];
    else dropped = [only];
  } else if (sideEdits.length > 0) {
    dropped = sideEdits;
  }

  const droppedChars = dropped.reduce((sum, edit) => sum + Array.from(edit.sugg || edit.orig).length, 0);
  const sideChars = accepted
    .filter((edit) => edit.kind !== "replace")
    .reduce((sum, edit) => sum + Array.from(edit.sugg || edit.orig).length, 0);
  // 改动量按「字符动了多少」计：替换一处记 1，增删一个字记 1。
  // 记 2 的话，一句十二个字里错两个词就会被判成改写，而那正是最常见的输入。
  return { edits: accepted, changed: replaces.length + sideChars + stray + droppedChars };
}

/**
 * 一次比较的全部结果。
 * @param {string} before - 原文。
 * @param {string} after - 模型输出。
 * @returns {{ edits: object[], ops: object[], changed: number, similarity: number }} 结果。
 */
export function compare(before, after) {
  const ops = diffOps(before, after);
  const { edits, changed } = extractEdits(ops);
  const total = Math.max(Array.from(String(before)).length, Array.from(String(after)).length, 1);
  return { edits, ops, changed, similarity: 1 - changed / total };
}
