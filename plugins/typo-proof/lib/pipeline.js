/**
 * 编排：读文件 → 切句 → 三次采样 → 候选 → 盲复核 → 写副本 → 报告。
 *
 * 这里只管顺序与收敛，不直接碰 XML、也不直接调模型——那两个由 lib/docx-* 与传进来的
 * `llm` 负责。这样单测可以用假模型跑整条链路，不需要 LM Studio。
 */

import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import { cacheKey } from "./cache.js";
import { buildCandidates, sanitizeOutput } from "./candidates.js";
import { compare } from "./diff.js";
import { readDocument } from "./docx-read.js";
import { applyRevisions, writeRevisedCopy } from "./docx-write.js";
import { scanParagraphs } from "./mechanics.js";
import { PROMPT_VERSION, buildReviewMessages, buildSampleMessages } from "./prompts.js";
import { selectSentences } from "./segment.js";
import { readZip } from "./zip.js";

/** 「连续失败几次就停下」。本地模型根本没起时，别傻等几千次超时。 */
const MAX_CONSECUTIVE_FAILURES = 3;

/**
 * 用户点了停止时抛的那个错误。
 *
 * 要和其他失败分开：中止会打断正在跑的模型调用，那些调用抛出来的也是异常，
 * 混在一起就会把「你自己按了停止」报成「连不上本地模型」。
 * @returns {Error} 带 code 的异常。
 */
export function abortedError() {
  return Object.assign(new Error("已中断"), { code: "aborted" });
}

/**
 * 限并发地跑一组任务，保持结果顺序。
 *
 * 任何一个任务抛错就立刻收手：其余并发槽位在下一次循环时看到 stopped 就退出。
 * 少了这个标志，第一个任务失败后别的槽位还会把剩下的句子全送进模型——调用方已经
 * 拿到失败了，后台还在烧本地模型。
 * @param {object[]} items - 输入。
 * @param {number} limit - 并发上限。
 * @param {(item: object, index: number) => Promise<any>} worker - 单个任务。
 * @returns {Promise<any[]>} 按输入顺序的结果。
 */
export async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  let stopped = false;
  const size = Math.max(1, Math.min(limit, items.length));

  async function pump() {
    while (!stopped && cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        stopped = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: size }, () => pump()));
  return results;
}

/**
 * 把一条建议落到句子上。
 * @param {string} text - 原句。
 * @param {Array<{ pos: number, sugg: string }>} edits - 改动。
 * @returns {string} 改完的句子。
 */
export function applySuggestions(text, edits) {
  const chars = Array.from(text);
  // 从后往前改：先改前面的会让后面所有位置失效。
  const ordered = [...edits].sort((left, right) => right.pos - left.pos);
  for (const edit of ordered) {
    if (edit.pos < 0 || edit.pos > chars.length) continue;
    const kind = edit.kind ?? "replace";
    if (kind === "insert") {
      chars.splice(edit.pos, 0, ...Array.from(edit.sugg));
    } else if (kind === "delete") {
      chars.splice(edit.pos, Array.from(edit.orig).length);
    } else {
      // 机械类的替换可能一次换掉两三个字，按 orig 的长度切，不能当成单字。
      chars.splice(edit.pos, Array.from(edit.orig ?? "").length, ...Array.from(edit.sugg));
    }
  }
  return chars.join("");
}

/**
 * 文件名里用的时间戳。
 * @param {Date} date - 时间。
 * @returns {string} `yyyyMMdd-HHmm`。
 */
export function formatStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

/**
 * 复核一条候选。
 *
 * 判定只看「盲复核把这一句改成了什么」，不看模型怎么说。同一位置给出别的字，
 * 说明它也觉得这儿错、只是改法不同——记为 `redirected`，交给人定。
 * @param {{ client: object, candidate: object, context: object, signal?: AbortSignal }} input - 输入。
 * @returns {Promise<{ status: string, suggestion?: string, note: string }>} 结论。
 */
async function reviewCandidate(input) {
  const { client, candidate, context, signal } = input;
  const { system, messages } = buildReviewMessages(context);
  try {
    const raw = await client.complete({ system, messages, temperature: 0, signal });
    // 复核这一步同样要清洗：模型回「改正后：“……”」，引号会把位置整体挤偏一个字，
    // 于是每条候选都对不上位置、全被判成否决。
    const output = sanitizeOutput(raw, context.text);
    const { edits } = compare(context.text, output);
    // 补字和删字要和同类型的复核结果比：复核把「补一个字」改成「换一个字」，不是同一件事。
    const samePosition = edits.find((edit) => edit.pos === candidate.pos && edit.kind === candidate.kind);
    if (samePosition === undefined) {
      const elsewhere =
        edits.length === 0
          ? "模型认为这句没有错别字"
          : `模型改的是别处（${edits.map((edit) => `第 ${edit.pos + 1} 字 ${edit.orig}→${edit.sugg}`).join("，")}）`;
      return { status: "rejected", note: elsewhere };
    }
    if (samePosition.sugg === candidate.sugg) {
      // 删字的 sugg 恒为空串：只比 sugg 等于「删几个字都算确认」，必须连删掉的原文一起比。
      if (candidate.kind === "delete" && samePosition.orig !== candidate.orig) {
        return { status: "rejected", note: `复核删掉的是“${samePosition.orig}”，与候选的“${candidate.orig}”不是同一段` };
      }
      return { status: "confirmed", note: "复核模型独立得出了同样的改法" };
    }
    return {
      status: "redirected",
      suggestion: samePosition.sugg,
      note: `复核模型也认为这里错，但改成“${samePosition.sugg}”`,
    };
  } catch (error) {
    return { status: "failed", note: String(error?.message ?? error) };
  }
}

/**
 * 一条候选最终会写进文档的字。
 *
 * 分歧项写的是复核模型的建议，不是采样给的那个——面板、CSV、副本必须同一口径，
 * 否则 CSV 里的「新字」和 Word 里看到的不是一个字。
 * @param {object} candidate - 候选。
 * @returns {string} 实际采用的建议。
 */
export function finalSuggestion(candidate) {
  return candidate.review?.status === "redirected" && typeof candidate.review.suggestion === "string"
    ? candidate.review.suggestion
    : candidate.sugg;
}

/**
 * 合并时「留哪一条」的优先级：确认 > 分歧 > 否决 > 复核失败。
 * 同一处位置两条候选都被确认时，比票数，再按 id 稳定。
 */
const REVIEW_RANK = { confirmed: 3, redirected: 2, rejected: 1 };

/**
 * 把机械命中挂到句子上，直接成为「已确认」的规则类候选。
 *
 * 机械通道不投票、不复核：半角逗号是不是错，不需要模型点头。
 * 低优先级（段末缺标点、连续标点、段首标题行空格）只报告，不写进副本。
 * @param {object[]} hits - `scanParagraphs` 的命中。
 * @param {object[]} sentences - 切好的句子。
 * @returns {{ candidates: object[], dropped: number }} 规则类候选，以及没落到任何句子上的命中数。
 */
export function mechanicalCandidates(hits, sentences) {
  const list = Array.isArray(hits) ? hits : [];
  const pieces = Array.isArray(sentences) ? sentences : [];
  const out = [];
  let dropped = 0;
  for (const entry of list) {
    const sentence = pieces.find(
      (item) => item.paraIndex === entry.paraIndex && entry.pos >= item.start && entry.pos <= item.end,
    );
    if (sentence === undefined) {
      // 短句没进 selectSentences：命中在报告里计数，但不构成候选，单独记账免得口径对不上。
      dropped += 1;
      continue;
    }
    const kind = entry.orig === "" ? "insert" : entry.sugg === "" ? "delete" : "replace";
    out.push({
      // id 前缀 rule: 与语义候选分开，同一段同一位置也不会撞 key。
      id: `rule:${entry.paraIndex}:${sentence.index}:${entry.rule}:${entry.pos}`,
      kind,
      type: entry.type,
      source: "rule",
      paraIndex: entry.paraIndex,
      sentenceIndex: sentence.index,
      pos: entry.pos - sentence.start,
      paragraphPos: entry.pos,
      orig: entry.orig,
      sugg: entry.sugg,
      votes: 0,
      rule: entry.rule,
      note: entry.note,
      priority: entry.priority,
      reportOnly: entry.priority === "low",
      sentence: sentence.text,
      context: { before: sentence.before, text: sentence.text, after: sentence.after },
      samples: [],
      review: { status: "confirmed", note: entry.priority === "low" ? "规则检出（仅报告）" : "规则检出" },
    });
  }
  return { candidates: out, dropped };
}

/**
 * 按「段:句:句内位置」把候选合并成一条。
 *
 * 三次采样在同一处可能给出两种改法（「行→算」「行→走」），`buildCandidates` 是
 * 按「位置 + 原字 + 改字」记账的，于是同一处会挂两条。复核之后两条可能同时成立
 * （比如都被重定向成「醒」），面板上就是两张一模一样的卡；写入层也只认排在前面的那条。
 * 所以出报告之前先合并：
 *  - 留下优先级最高的那条（确认 > 分歧 > 否决，同档比票数，再按 id 稳定）；
 *  - `votes` 不动，仍是「支持这个最终改法的采样票数」；该位置被改动过的总次数另存
 *    `changedVotes`——两者合成一个数，面板的 2/3 就会被读成「三次采样都支持这个字」；
 *  - 落选的改法记进 alternatives（带复核状态与分歧落点），报告、CSV、面板都还能看到
 *    模型当时提过什么、复核怎么看它。
 * @param {object[]} candidates - 复核后的候选。
 * @returns {object[]} 合并后的候选，按段/句/位置排序。
 */
export function mergeByPosition(candidates) {
  const list = Array.isArray(candidates) ? candidates.filter((item) => item !== null && typeof item === "object") : [];
  const groups = new Map();
  for (const candidate of list) {
    // 替换与补字/删字可以落在同一个位置，语义不同，不能合并。
    const key = `${candidate.paraIndex}:${candidate.sentenceIndex}:${candidate.kind}:${candidate.pos}`;
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [candidate]);
    else bucket.push(candidate);
  }

  const merged = [];
  for (const bucket of groups.values()) {
    if (bucket.length === 1) {
      merged.push(bucket[0]);
      continue;
    }
    const ordered = [...bucket].sort(
      (left, right) =>
        // 只报告的条目永远排在后面：它当 winner 会把同位置真正要写进副本的那条一起吞掉，
        // 结果变成「一条都不写」，而不是「只写一条」。
        Number(right.reportOnly !== true) - Number(left.reportOnly !== true) ||
        (REVIEW_RANK[right.review?.status] ?? 0) - (REVIEW_RANK[left.review?.status] ?? 0) ||
        (Number(right.votes) || 0) - (Number(left.votes) || 0) ||
        String(left.id ?? "").localeCompare(String(right.id ?? "")),
    );
    const winner = ordered[0];
    merged.push({
      ...winner,
      // votes 不改语义：它始终是「支持这个最终改法的票数」，面板的 2/3、CSV 的投票数都是这个意思。
      // 该位置被改动过的总次数另存 changedVotes——两者混成一个数，3/3 就会被读成
      // 「三次采样都支持这个字」，而实际可能只有一次。
      changedVotes: bucket.reduce((sum, item) => sum + (Number(item.votes) || 0), 0),
      alternatives: [
        ...(Array.isArray(winner.alternatives) ? winner.alternatives : []),
        ...ordered.slice(1).map((item) => ({
          id: item.id,
          sugg: item.sugg,
          votes: Number(item.votes) || 0,
          status: item.review?.status ?? "",
          // 分歧项复核给的是另一个字；记下来，免得把复核建议误当成模型原始建议。
          suggestion: item.review?.status === "redirected" ? String(item.review.suggestion ?? "") : "",
        })),
      ],
    });
  }

  merged.sort((left, right) => left.paraIndex - right.paraIndex || left.sentenceIndex - right.sentenceIndex || left.pos - right.pos);
  return merged;
}

/**
 * 备选改法的复核结论，用面板上同一个说法。
 * 放在这里而不是各自的展示层：CSV、面板、以后别的出口都得同一套说法。
 */
const ALTERNATIVE_STATE = { confirmed: "已确认", redirected: "分歧", rejected: "已否决", failed: "复核失败" };

/**
 * 把备选改法写成一行人话。
 *
 * 只给一个字是不够的：被否决的改法会被人当成可选答案照着改；分歧项真正被采纳的
 * 是复核给的那个字，也得写出来。所以每条都带上复核结论，分歧再加「→落点」。
 * @param {object[]} alternatives - 合并时落选的候选。
 * @returns {string[]} 形如 `算（已否决）`、`走（分歧→醒）` 的标签。
 */
export function alternativeLabels(alternatives) {
  const list = Array.isArray(alternatives) ? alternatives : [];
  return list
    .map((item) => {
      const word = String(item?.sugg ?? "");
      if (word === "") return "";
      const label = ALTERNATIVE_STATE[String(item?.status ?? "")] ?? "";
      const redirectedTo = String(item?.suggestion ?? "");
      if (label === "分歧" && redirectedTo !== "") return `${word}（${label}→${redirectedTo}）`;
      return label === "" ? word : `${word}（${label}）`;
    })
    .filter((text) => text !== "");
}

/**
 * 跑一次完整检查。
 * @param {object} options - 参数与依赖。
 * @returns {Promise<object>} 结果。
 */
export async function runCheck(options) {
  const startedAt = Date.now();
  const file = String(options.file);
  const client = options.llm;
  // 复核走单独一个客户端：本地模型只负责「三采样」，云端模型只负责「判对错」。
  // 只给一个客户端的话，配置里的 reviewModel 永远不会被调用，盲复核就成了本地模型自审。
  const reviewClient = options.reviewLlm ?? client;
  const cache = options.cache;
  // 「重新检查」要真的再看一遍，就不能拿上次的采样结果交差：
  // 读缓存跳过，但结果照样写回，下次「开始检查」还能接着用。
  const refresh = options.refresh === true;
  const samples = Number.isFinite(options.samples) ? Number(options.samples) : 3;
  const minVotes = Number.isFinite(options.minVotes) ? Number(options.minVotes) : 2;
  const minHanzi = Number.isFinite(options.minHanzi) ? Number(options.minHanzi) : 8;
  const checks = {
    replace: options.checks?.replace !== false,
    insert: options.checks?.insert !== false,
    delete: options.checks?.delete !== false,
    format: options.checks?.format !== false,
  };
  const keepKinds = new Set(["replace", "insert", "delete"].filter((kind) => checks[kind]));
  const concurrency = Number.isFinite(options.concurrency) ? Number(options.concurrency) : 3;
  const reviewConcurrency = Number.isFinite(options.reviewConcurrency) ? Number(options.reviewConcurrency) : 2;
  const localModel = String(options.localModel ?? "");
  const reviewModel = String(options.reviewModel ?? "");
  const signal = options.signal;
  // 暂停闸门：每处理一句之前等一次。放在这里而不是包住整个循环，
  // 是因为暂停要能让正在跑的并发任务先跑完，而不是被硬生生掐断。
  const gate = typeof options.gate === "function" ? options.gate : async () => {};
  const onProgress = typeof options.onProgress === "function" ? options.onProgress : () => {};
  const emit = (patch) => onProgress({ file, startedAt, ...patch });

  emit({ phase: "parsing", processed: 0, total: 0 });

  const buffer = await readFile(file);
  const fileHash = createHash("sha256").update(buffer).digest("hex");
  const entries = readZip(buffer);
  const documentEntry = entries.get("word/document.xml");
  if (documentEntry === undefined) throw new Error("这个 docx 里没有 word/document.xml，可能不是 .docx 文件");
  const documentXml = documentEntry.toString("utf8");
  const { paragraphs, stats: docStats } = readDocument(documentXml);
  const { sentences, skipped, stats: segmentStats } = selectSentences(paragraphs, { minHanzi });
  // 机械通道零成本，先跑：半角与空格不靠模型判，跑完直接是候选。
  const mechanical = checks.format
    ? scanParagraphs(paragraphs)
    : { hits: [], stats: { paragraphs: paragraphs.length, monthlyLists: 0, skipped: {}, byRule: {} } };

  // 段数与字数在整轮里不变，每次都带上：进度对象是整体替换的，
  // 只在第一次带的话，面板头部过几秒就变成「0 段 · 0 字」。
  const scope = { paragraphs: paragraphs.length, hanzi: docStats.hanzi };
  emit({ phase: "sampling", processed: 0, total: sentences.length, ...scope, skipped: segmentStats.skippedParagraphs });

  let consecutiveFailures = 0;
  let sampleFailures = 0;
  let found = 0;
  let processed = 0;
  let results;
  try {
    results = await mapLimit(sentences, concurrency, async (sentence) => {
    if (signal?.aborted === true) return { sentence, outputs: [], candidates: [], changedVotes: 0, error: "aborted" };
    await gate();
    // samples 要进键：改成 5 次之后命中 3 次的旧缓存，票数与报告口径都会错。
      const key = cacheKey({ model: `${localModel}#${samples}`, promptVersion: PROMPT_VERSION, text: sentence.text });
    const cached = refresh === true ? null : await cache.get(key);
    let outputs = cached !== null && Array.isArray(cached.outputs) ? cached.outputs : null;

    if (outputs === null) {
      const { system, messages } = buildSampleMessages(sentence.text);
      outputs = [];
      let allOk = true;
      for (let round = 0; round < samples; round += 1) {
        try {
          outputs.push(await client.complete({ system, messages, temperature: 0.7, signal }));
          consecutiveFailures = 0;
        } catch (error) {
          // 用户按了停止：这不是「连不上模型」，立刻按中断处理，别等凑满三次失败。
          if (signal?.aborted === true || error?.code === "aborted") throw abortedError();
          allOk = false;
          sampleFailures += 1;
          consecutiveFailures += 1;
          outputs.push("");
          if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES && sampleFailures >= MAX_CONSECUTIVE_FAILURES) {
            throw new Error(`连不上本地模型：${String(error?.message ?? error)}`);
          }
        }
      }
      // 有失败就不写缓存：否则这句在缓存活着的期间永远只有那几次空采样，
      // 模型恢复之后也不会再被重算。
      if (allOk) await cache.set(key, { outputs, at: Date.now() });
    }

    const built = buildCandidates(sentence, outputs, { keepKinds, minVotes });
    found += built.candidates.length;
    processed += 1;
    // 每 50 句落一次盘：全量要跑十几分钟，进程被关掉时不能把已经花掉的调用全丢掉。
    if (processed % 50 === 0) await cache.flush();
    emit({ phase: "sampling", processed, total: sentences.length, candidates: found, ...scope });
    return { sentence, outputs, candidates: built.candidates, changedVotes: built.changedVotes, error: null };
    });
  } catch (error) {
    // 采样中途失败（连不上模型、用户点了停止）也要把已经算出来的落盘，
    // 否则「中断后能续跑」在最常见的打断场景下就是一句空话。
    await cache.flush();
    throw error;
  }

  // 先落盘再判中断：中断那条路同样要留下已完成的句子。
  await cache.flush();
  if (signal?.aborted === true) throw abortedError();

  const candidates = [];
  for (const result of results) {
    for (const candidate of result.candidates) {
      candidates.push({
        id: `${result.sentence.paraIndex}:${result.sentence.index}:${candidate.kind}:${candidate.pos}:${candidate.sugg}`,
        kind: candidate.kind,
        type: candidate.kind,
        source: "llm",
        paraIndex: result.sentence.paraIndex,
        sentenceIndex: result.sentence.index,
        // pos 是句内偏移，diff 与面板显示都用它；
        // paragraphPos 才是写入用的段内偏移——两者差一个 sentence.start，
        // 少加这一项就会把字改到同一段的前一句里去。
        pos: candidate.pos,
        paragraphPos: result.sentence.start + candidate.pos,
        orig: candidate.orig,
        sugg: candidate.sugg,
        votes: candidate.votes,
        sentence: result.sentence.text,
        context: { before: result.sentence.before, text: result.sentence.text, after: result.sentence.after },
        samples: result.outputs,
        review: null,
      });
    }
  }
  const builtMechanical = mechanicalCandidates(mechanical.hits, sentences);
  candidates.push(...builtMechanical.candidates);
  candidates.sort((left, right) => left.paraIndex - right.paraIndex || left.sentenceIndex - right.sentenceIndex || left.pos - right.pos);

  const reviewable = candidates.filter((candidate) => candidate.source === "llm");
  emit({ phase: "reviewing", processed: 0, total: reviewable.length, ...scope });

  let reviewed = 0;
  await mapLimit(reviewable, reviewConcurrency, async (candidate) => {
    if (signal?.aborted === true) {
      candidate.review = { status: "failed", note: "已中断" };
      return;
    }
    await gate();
    candidate.review = await reviewCandidate({ client: reviewClient, candidate, context: candidate.context, signal });
    reviewed += 1;
    emit({
      phase: "reviewing",
      processed: reviewed,
      // 分母必须和 mapLimit 的输入一致：机械候选不送复核，算进总数会永远走不满。
      total: reviewable.length,
      confirmed: candidates.filter((item) => item.review?.status === "confirmed").length,
      ...scope,
    });
  });

  if (signal?.aborted === true) throw abortedError();

  // 同一处位置的两条候选在这里并成一条：面板、报告、CSV、写入都只用这一份。
  const merged = mergeByPosition(candidates);

  emit({ phase: "writing", processed: merged.length, total: merged.length, ...scope });

  const accepted = merged.filter(
    (candidate) =>
      (candidate.review?.status === "confirmed" || candidate.review?.status === "redirected") &&
      candidate.reportOnly !== true,
  );
  // 写入层遇到「同一位置两条建议」只取先到的那条，所以这里要先排好：
  // 票数高的在前，同票按 id（段号/句序/位置/字）稳定。排序放在这里而不是写入层，
  // 是为了让写入层不必知道 votes 这件事。
  accepted.sort((left, right) => right.votes - left.votes || left.id.localeCompare(right.id));
  const changes = accepted.map((candidate) => ({
    paraIndex: candidate.paraIndex,
    pos: candidate.paragraphPos,
    kind: candidate.kind,
    orig: candidate.orig,
    sugg: finalSuggestion(candidate),
    candidateId: candidate.id,
    // 语义类与机械类分开署名：Word 里可以只接受一类。
    author: candidate.source === "rule" ? "typo-format" : "typo-proof",
  }));

  const { xml: revisedXml, applied, skipped: writeSkipped } = applyRevisions({
    documentXml,
    paragraphs,
    changes,
    date: new Date().toISOString(),
  });

  const stamp = formatStamp(new Date());
  const dir = dirname(file);
  const base = basename(file, extname(file));
  const copyPath = join(dir, `${base}_校对副本_${stamp}.docx`);
  const reportPath = join(dir, `${base}_校对报告_${stamp}.json`);
  const csvPath = join(dir, `${base}_校对候选_${stamp}.csv`);
  const bytes = applied.length > 0 ? (await writeRevisedCopy({ sourcePath: file, targetPath: copyPath, documentXml: revisedXml })).bytes : 0;

  const durationMs = Date.now() - startedAt;
  const report = {
    file,
    fileHash,
    generatedAt: new Date().toISOString(),
    durationMs,
    models: { local: localModel, review: reviewModel },
    document: docStats,
    segments: segmentStats,
    skippedParagraphs: skipped,
    mechanical: { ...mechanical.stats, dropped: builtMechanical.dropped },
    counts: {
      sentences: sentences.length,
      // 这里是合并后的条数：一处位置只算一条，和面板上看到的卡片数一致。
      candidates: merged.length,
      mechanical: merged.filter((item) => item.source === "rule").length,
      reportOnly: merged.filter((item) => item.reportOnly === true).length,
      confirmed: merged.filter((item) => item.review?.status === "confirmed").length,
      redirected: merged.filter((item) => item.review?.status === "redirected").length,
      rejected: merged.filter((item) => item.review?.status === "rejected").length,
      failed: merged.filter((item) => item.review?.status === "failed").length,
      written: applied.length,
    },
    copyPath: applied.length > 0 ? copyPath : "",
    copyBytes: bytes,
    writeSkipped,
    candidates: merged,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  await writeFile(csvPath, toCsv(merged), "utf8");
  await cache.flush();

  emit({ phase: "done", processed: merged.length, total: merged.length, ...scope });

  return {
    file,
    documentXml,
    paragraphs,
    sentences,
    candidates: merged,
    report,
    reportPath,
    csvPath,
    copyPath: applied.length > 0 ? copyPath : "",
    bytes,
    durationMs,
    counts: report.counts,
  };
}

/**
 * 候选导成 CSV。Excel 打开中文需要 BOM。
 * @param {object[]} candidates - 候选。
 * @returns {string} CSV 文本。
 */
export function toCsv(candidates) {
  const escape = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
  // 新增的两列加在最后：前面十列的位置不变，按列号读的脚本不会错位。
  const lines = [
    ["段号", "句序", "原字", "新字", "投票数", "复核结论", "复核说明", "原句", "前一句", "后一句", "改动次数", "备选改法", "类型", "来源", "规则"]
      .map(escape)
      .join(","),
  ];
  for (const candidate of candidates) {
    const others = Array.isArray(candidate.alternatives) ? candidate.alternatives : [];
    lines.push(
      [
        candidate.paraIndex + 1,
        candidate.sentenceIndex + 1,
        candidate.orig,
        // 与副本实际写入的字保持一致（分歧项取复核建议）。
        finalSuggestion(candidate),
        // 投票数＝支持这个改法的采样次数；同一处位置的总改动次数在「改动次数」列。
        candidate.votes,
        candidate.review?.status ?? "",
        candidate.review?.note ?? "",
        candidate.context.text,
        candidate.context.before,
        candidate.context.after,
        Number(candidate.changedVotes) || candidate.votes,
        // 同一位置被合并掉的其它改法，带复核结论：顿号隔开，和面板上说法一致。
        alternativeLabels(others).join("、"),
        candidate.type ?? "",
        candidate.source ?? "",
        candidate.rule ?? "",
      ]
        .map(escape)
        .join(","),
    );
  }
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}
