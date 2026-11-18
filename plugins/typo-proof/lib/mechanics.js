/**
 * 机械规则：中文标点与多余空格。
 *
 * 移植自日记项目的 docx-punct-check 与 docx-space-check——那两套已经在 170 万汉字上跑过，
 * 误报口径是现成的。半角逗号是不是错，不需要语义判断，所以这条通道一条模型调用都不发。
 *
 * 每条命中都是「原文片段 → 建议片段」：orig 为空表示插入，sugg 为空表示删除。
 * 位置在段内、按 UTF-16 下标算，出段之前统一转成码点下标（和 diff/句子切分同一口径）。
 */

import { isCjk, isTechnical } from "./tech.js";

const ASCII_SWAP = { ",": "，", ";": "；", ":": "：", "?": "？", "!": "！", ".": "。", "(": "（", ")": "）" };
const ASCII_NAME = { ",": "comma", ";": "semicolon", ":": "colon", "?": "question", "!": "bang", ".": "dot", "(": "paren", ")": "paren" };

const PAIRS = [
  ["“", "”", "双引号"],
  ["‘", "’", "单引号"],
  ["《", "》", "书名号"],
  ["（", "）", "圆括号"],
  ["【", "】", "方括号"],
  ["〔", "〕", "六角括号"],
  ["「", "」", "直角引号"],
  ["『", "』", "双直角引号"],
  ["〈", "〉", "尖括号"],
];
const CLOSE_OPEN = new Map(PAIRS.map(([open, close]) => [close, open]));

const TERMINAL = "。！？…—）」』】》”’〕〉";
const MIN_LEN_ENDS = 15;

const SPACES = " \u3000\xa0";
const CPUNCT = "，。、；：？！“”‘’（）《》〈〉【】〔〕…—～·「」『』＂＇．";
const HEAD_POS = 12;
const HEAD_LEN = 80;
const SPACE_RULES = {
  CC: "R1",
  CP: "R2",
  PC: "R2",
  PP: "R2",
  CL: "R3",
  LC: "R3",
  CD: "R4",
  DC: "R4",
};

const URL_RE = /(?:https?:\/\/|www\.)\S+|\b[\w.+-]+@[\w-]+\.[\w.]+\b/gi;
const CODE_SPAN = /[A-Za-z0-9_@#$%&*+=<>[\]{}\\/.:~^|-]{2,}/g;

/** 标题样式整段跳过：标题不是句子，查了也只是噪声。 */
const TOC_STYLE = /^(toc|目录)\s*\d*$/i;
const HEADING_STYLE = /^(heading|标题)\s*\d*$/i;

function hit(pos, orig, sugg, type, rule, priority, note) {
  return { pos, orig, sugg, type, rule, priority, note };
}

function isAsciiAlnum(ch) {
  return typeof ch === "string" && ch.length === 1 && ch.charCodeAt(0) < 128 && /[A-Za-z0-9]/.test(ch);
}

function classifyChar(ch) {
  if (!ch) return "NONE";
  if (CPUNCT.includes(ch)) return "P";
  if (isCjk(ch)) return "C";
  if (/[A-Za-z]/.test(ch) && ch.charCodeAt(0) < 128) return "L";
  if (/[0-9]/.test(ch) && ch.charCodeAt(0) < 128) return "D";
  if (ch.charCodeAt(0) < 128) return "A";
  return "X";
}

function inCodeOrUrl(text, pos) {
  for (const match of text.matchAll(URL_RE)) {
    if (match.index - 2 <= pos && pos <= match.index + match[0].length + 2) return true;
  }
  for (const match of text.matchAll(CODE_SPAN)) {
    if (pos < match.index || pos > match.index + match[0].length) continue;
    const token = match[0];
    if (/[A-Za-z]/.test(token) && (/[./\\:@_=<>[\]{}()|]/.test(token) || /[0-9]/.test(token))) return true;
  }
  return false;
}

function codeContext(text, pos) {
  if (inCodeOrUrl(text, pos)) return true;
  const before = pos > 0 ? text[pos - 1] : "";
  const after = pos + 1 < text.length ? text[pos + 1] : "";
  if (before && after && before.charCodeAt(0) < 128 && after.charCodeAt(0) < 128) {
    if ("([{,;:=".includes(before) || ")]},;:=".includes(after)) return true;
  }
  return /[A-Za-z_][\w.]*\s*\([^()]{0,20}$/.test(text.slice(Math.max(0, pos - 30), pos));
}

function asciiParen(text, i) {
  const ch = text[i];
  let inner = "";
  if (ch === "(") {
    const close = text.indexOf(")", i + 1);
    inner = close === -1 ? "" : text.slice(i + 1, close);
  } else {
    const open = text.lastIndexOf("(", i);
    inner = open === -1 ? "" : text.slice(open + 1, i);
  }
  return inner !== "" && Array.from(inner).every((c) => c.charCodeAt(0) < 128) && /[A-Za-z]/.test(inner);
}

function nearCjk(text, start, end, win = 4) {
  for (let i = Math.max(0, start - win); i < Math.min(text.length, end + win + 1); i += 1) {
    if (isCjk(text[i])) return true;
  }
  return false;
}

function inEnglishQuotes(text, pos) {
  for (const [open, close] of [["“", "”"], ['"', '"']]) {
    const left = text.lastIndexOf(open, pos);
    const right = text.indexOf(close, pos + 1);
    if (left !== -1 && right !== -1) {
      const inner = text.slice(left + 1, right);
      if (!Array.from(inner).some((c) => isCjk(c)) && /[A-Za-z]/.test(inner)) return true;
    }
  }
  return false;
}

/** 半角标点混进中文句子。 */
function ruleMixedAscii(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const prev = i > 0 ? text[i - 1] : "";
    const next = i + 1 < text.length ? text[i + 1] : "";
    // 连续点串整段跳过：只跳过第一个点的话，第二个点会被当成半角句号再报一次。
    if (ch === "." && (text.slice(i, i + 2) === ".." || text[i - 1] === ".")) continue;
    if (ch === "-" && text.slice(i, i + 2) === "--") continue;
    if (ch === '"' || ch === "'") {
      if (isAsciiAlnum(prev) && isAsciiAlnum(next)) continue;
      if (!(isCjk(prev) || isCjk(next))) continue;
      if (ch === '"') {
        const close = text.indexOf('"', i + 1);
        const inner = close === -1 ? "" : text.slice(i + 1, close);
        if (inner !== "" && Array.from(inner).every((c) => c.charCodeAt(0) < 128)) continue;
      }
      const openQ = isCjk(next) && !isCjk(prev);
      const sugg = ch === '"' ? (openQ ? "“" : "”") : openQ ? "‘" : "’";
      out.push(hit(i, ch, sugg, "punct", "half-quote", "high", `中文里用了半角引号 ${ch}`));
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(ASCII_SWAP, ch)) continue;
    if (isAsciiAlnum(prev) && isAsciiAlnum(next)) continue;
    if (ch === "." && (isAsciiAlnum(prev) || (/[A-Za-z]/.test(next) && next.charCodeAt(0) < 128))) continue;
    if ((ch === "(" || ch === ")") && asciiParen(text, i)) continue;
    if (inCodeOrUrl(text, i)) continue;
    if (!(isCjk(prev) || isCjk(next))) continue;
    out.push(hit(i, ch, ASCII_SWAP[ch], "punct", `half-${ASCII_NAME[ch]}`, "high", `中文里用了半角 ${ch}`));
  }
  return out;
}

/** 省略号、破折号写法。 */
function ruleEllipsisDash(text) {
  const out = [];
  for (const match of text.matchAll(/\.{2,}/g)) {
    if (codeContext(text, match.index) || inEnglishQuotes(text, match.index)) continue;
    if (nearCjk(text, match.index, match.index + match[0].length)) {
      out.push(hit(match.index, match[0], "……", "punct", "ellipsis-dots", "mid", `用 ${match[0]} 表示省略`));
    }
  }
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "-" && text.slice(i, i + 2) === "--" && (i === 0 || text[i - 1] !== "-")) {
      if (codeContext(text, i)) continue;
      const next = text[i + 2] ?? "";
      if (/[A-Za-z]/.test(next) && next.charCodeAt(0) < 128) continue;
      if (nearCjk(text, i, i + 2)) {
        out.push(hit(i, "--", "——", "punct", "dash", "mid", "用 -- 表示破折号"));
      }
    }
    if (ch === "…") {
      const single = (i === 0 || text[i - 1] !== "…") && (i + 1 >= text.length || text[i + 1] !== "…");
      if (single && !codeContext(text, i) && !inEnglishQuotes(text, i)) {
        out.push(hit(i, "…", "……", "punct", "ellipsis-single", "mid", "单个 … 作省略号"));
      }
    }
    if (ch === "—") {
      const single = (i === 0 || text[i - 1] !== "—") && (i + 1 >= text.length || text[i + 1] !== "—");
      const prev = i > 0 ? text[i - 1] : "";
      const next = text[i + 1] ?? "";
      if (!single) continue;
      if (/[0-9]/.test(prev) && /[0-9]/.test(next)) continue;
      if (/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) continue;
      if (codeContext(text, i)) continue;
      out.push(hit(i, "—", "——", "punct", "dash-single", "mid", "单个 — 作破折号"));
    }
  }
  return out;
}

/** 连续标点、非法组合。误报多，一律只报告不写副本。 */
function ruleRepeat(text) {
  const out = [];
  for (const match of text.matchAll(/([，。；：、？！])\1{1,}/g)) {
    const run = match[0];
    const ch = run[0];
    const sugg = ch === "。" && run.length >= 3 ? "……" : ch;
    out.push(hit(match.index, run, sugg, "punct", "repeat", "low", `连续 ${run.length} 个 ${ch}`));
  }
  for (const match of text.matchAll(/[。？！][，、；：]/g)) {
    out.push(hit(match.index, match[0], match[0][0], "punct", "repeat-mix", "low", `句末标点后跟 ${match[0][1]}`));
  }
  for (const match of text.matchAll(/[，、；：][。]/g)) {
    out.push(hit(match.index, match[0], match[0][0], "punct", "repeat-mix", "low", `${match[0][0]} 后直接跟句号`));
  }
  return out;
}

/** 引号、书名号、括号配对。未闭合的补在段末，多出的后括号删掉。 */
function rulePairs(text) {
  const out = [];
  for (const [open, close, name] of PAIRS) {
    let depth = 0;
    const opens = [];
    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      if (ch === close && close === "’") {
        const prev = text[i - 1] ?? "";
        const next = text[i + 1] ?? "";
        if (/[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)) continue;
      }
      if (ch === open) {
        depth += 1;
        opens.push(i);
      } else if (ch === close) {
        if (depth === 0) {
          out.push(hit(i, ch, "", "punct", `pair-${name}`, "high", `${name}：多出一个后${close}`));
        } else {
          depth -= 1;
          opens.pop();
        }
      }
    }
    for (const i of opens) {
      out.push(hit(text.length, "", close, "punct", `pair-${name}`, "high", `${name}：有未闭合的 ${text[i]}`));
    }
  }
  return out;
}

/** 上一段没闭合、下一段接着引的，不算错。 */
function quoteSpanSuppress(text, entry, prevText, nextText) {
  if (!entry.rule.startsWith("pair-") || !entry.rule.includes("pair-")) return false;
  if (entry.orig === "" && entry.sugg !== "") {
    const open = CLOSE_OPEN.get(entry.sugg);
    if (!open) return false;
    const close = entry.sugg;
    const unmatched = unmatchedOpeners(text, open, close);
    if (unmatched === 1) {
      const ic = nextText.indexOf(close);
      const io = nextText.indexOf(open);
      if (ic !== -1 && (io === -1 || ic < io)) return true;
    }
    if (text.slice(0, entry.pos).trim() === "" && nextText.trimStart().startsWith(open)) return true;
  }
  if (entry.orig !== "" && entry.sugg === "") {
    const open = CLOSE_OPEN.get(entry.orig);
    if (!open) return false;
    if (unmatchedOpeners(prevText, open, entry.orig) > 0) return true;
  }
  return false;
}

function unmatchedOpeners(text, open, close) {
  let depth = 0;
  for (const ch of text) {
    if (ch === open) depth += 1;
    else if (ch === close) depth = Math.max(0, depth - 1);
  }
  return depth;
}

/** 段末缺标点：只报「像正文句子」的段落——有句末标点却以文字结尾。 */
function ruleNoEnd(text) {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed.length < MIN_LEN_ENDS) return [];
  const last = trimmed[trimmed.length - 1];
  if (TERMINAL.includes(last)) return [];
  if (!/[。！？]/.test(trimmed)) return [];
  if ("，、；：,;:".includes(last)) return [];
  if (!(isCjk(last) || "”’）】》〕〉」』".includes(last))) return [];
  return [hit(text.length, "", "。", "punct", "no-end", "low", "段落结尾没有标点")];
}

/** 多余空格：半角、全角、不换行空格。段首标题行只计数不报。 */
function ruleSpaces(text) {
  const out = [];
  for (const match of text.matchAll(/[ \u3000\xa0]+/g)) {
    const start = match.index;
    const end = start + match[0].length;
    const rule = SPACE_RULES[`${classifyChar(text[start - 1])}${classifyChar(text[end])}`];
    if (rule === undefined) continue;
    const head = start <= HEAD_POS && text.length < HEAD_LEN;
    out.push(
      hit(
        start,
        match[0],
        "",
        "space",
        head ? "space-head" : `space-${rule}`,
        head ? "low" : "high",
        head ? "段首标题行里的空格" : `中文排版里不该有的空格（${rule}）`,
      ),
    );
  }
  return out;
}

/**
 * 扫一段文字。
 * @param {string} text - 段落文本。
 * @param {{ checkEnd?: boolean, prevText?: string, nextText?: string }} [options] - 段末检查与相邻段。
 * @returns {object[]} 命中，位置是 UTF-16 下标。
 */
export function scanText(text, options = {}) {
  const checkEnd = options.checkEnd !== false;
  const prevText = String(options.prevText ?? "");
  const nextText = String(options.nextText ?? "");
  if (!/[\u4e00-\u9fff]/.test(text)) return [];
  const cjk = Array.from(text).filter((ch) => isCjk(ch)).length;
  const en = Array.from(text).filter((ch) => /[A-Za-z]/.test(ch) && ch.charCodeAt(0) < 128).length;
  if (en > 2 * cjk) return [];

  const hits = [...ruleMixedAscii(text), ...ruleEllipsisDash(text), ...ruleRepeat(text), ...ruleSpaces(text)];
  hits.push(...rulePairs(text).filter((entry) => !quoteSpanSuppress(text, entry, prevText, nextText)));
  if (checkEnd) hits.push(...ruleNoEnd(text));
  hits.sort((left, right) => left.pos - right.pos || left.rule.localeCompare(right.rule));
  return hits;
}

/**
 * 找「同 numId 连续 ≥20 段」的月列表段：一天一句，段末有意不加标点。
 * @param {object[]} paragraphs - 段落。
 * @param {number} minLength - 连续多少段算月列表。
 * @returns {Set<number>} 段号集合。
 */
export function monthlyListIndexes(paragraphs, minLength = 20) {
  const marks = new Set();
  let current = [];
  let currentId = null;
  const flush = () => {
    if (current.length >= minLength) for (const index of current) marks.add(index);
  };
  for (const paragraph of paragraphs) {
    if (paragraph.numId !== null && (current.length === 0 || paragraph.numId === currentId)) {
      current.push(paragraph.index);
      currentId = paragraph.numId;
    } else {
      flush();
      current = paragraph.numId !== null ? [paragraph.index] : [];
      currentId = paragraph.numId;
    }
  }
  flush();
  return marks;
}

/**
 * 扫整篇：跳过表格、目录、标题、技术段、加密段，按月列表放宽段末检查。
 * @param {object[]} paragraphs - `readDocument` 的段落。
 * @returns {{ hits: object[], stats: object }} 命中（带 paraIndex）与统计。
 */
export function scanParagraphs(paragraphs) {
  const list = Array.isArray(paragraphs) ? paragraphs : [];
  const monthly = monthlyListIndexes(list);
  const hits = [];
  const skipped = { table: 0, toc: 0, heading: 0, tech: 0, encrypted: 0, empty: 0, english: 0 };

  for (let index = 0; index < list.length; index += 1) {
    const paragraph = list[index];
    const text = String(paragraph.text ?? "");
    if (text.trim() === "") {
      skipped.empty += 1;
      continue;
    }
    if (paragraph.inTable) {
      skipped.table += 1;
      continue;
    }
    if (text.includes("##")) {
      skipped.encrypted += 1;
      continue;
    }
    const style = typeof paragraph.style === "string" ? paragraph.style : "";
    if (TOC_STYLE.test(style)) {
      skipped.toc += 1;
      continue;
    }
    if (HEADING_STYLE.test(style)) {
      skipped.heading += 1;
      continue;
    }
    const cjk = Array.from(text).filter((ch) => isCjk(ch)).length;
    if (cjk === 0) {
      skipped.english += 1;
      continue;
    }
    if (isTechnical(text)) {
      skipped.tech += 1;
      continue;
    }

    const prev = index > 0 ? String(list[index - 1].text ?? "") : "";
    const next = index + 1 < list.length ? String(list[index + 1].text ?? "") : "";
    const entries = scanText(text, { checkEnd: !monthly.has(paragraph.index), prevText: prev, nextText: next });
    const seen = new Set();
    for (const entry of entries) {
      // 去重键要带规则名：段末补句号与段末补引号位置相同、类型相同，但是两件事，
      // 只用「位置:类型」会把高优先级的那条静默吞掉。
      const key = `${entry.pos}:${entry.type}:${entry.rule}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({
        ...entry,
        paraIndex: paragraph.index,
        // 段内位置转码点：和 diff、句子切分同一口径。
        pos: Array.from(text.slice(0, entry.pos)).length,
      });
    }
  }

  return {
    hits,
    stats: {
      paragraphs: list.length,
      monthlyLists: monthly.size,
      skipped,
      byRule: hits.reduce((counts, entry) => {
        counts[entry.rule] = (counts[entry.rule] ?? 0) + 1;
        return counts;
      }, {}),
    },
  };
}
