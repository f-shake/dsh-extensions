import assert from "node:assert/strict";
import { test } from "node:test";

import { buildCandidates, evaluateSample, sanitizeOutput } from "../lib/candidates.js";

const SENTENCE = { text: "我睡的很晚，他也睡的很晚。" };

test("candidates：三次都改同一处，票数为 3", () => {
  const { candidates, changedVotes } = buildCandidates(SENTENCE, [
    "我睡得很晚，他也睡的很晚。",
    "我睡得很晚，他也睡的很晚。",
    "我睡得很晚，他也睡的很晚。",
  ]);
  assert.equal(changedVotes, 3);
  assert.deepEqual(candidates, [{ kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 3 }]);
});

test("candidates：三次里只有两次改，仍然进候选", () => {
  const { candidates } = buildCandidates(SENTENCE, [
    "我睡得很晚，他也睡的很晚。",
    "我睡得很晚，他也睡的很晚。",
    "我睡的很晚，他也睡的很晚。",
  ]);
  assert.deepEqual(candidates, [{ kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 2 }]);
});

test("candidates：三次只改一次的不进候选", () => {
  const { candidates, changedVotes } = buildCandidates(SENTENCE, [
    "我睡得很晚，他也睡的很晚。",
    "我睡的很晚，他也睡的很晚。",
    "我睡的很晚，他也睡的很晚。",
  ]);
  assert.equal(changedVotes, 1);
  assert.deepEqual(candidates, []);
});

test("candidates：不同位置都进并集，各自带票数", () => {
  const { candidates } = buildCandidates(SENTENCE, [
    "我睡得很晚，他也睡的很晚。",
    "我睡得很晚，他也睡得很晚。",
    "我睡的很晚，他也睡的很晚。",
  ]);
  assert.deepEqual(candidates, [
    { kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 2 },
    { kind: "replace", pos: 9, orig: "的", sugg: "得", votes: 1 },
  ]);
});

test("candidates：三次都补同一个字，给出补字候选", () => {
  const sentence = { text: "我们一起去吃饭吧" };
  const { candidates, changedVotes } = buildCandidates(sentence, [
    "我们一起去吃饭了吧",
    "我们一起去吃饭了吧",
    "我们一起去吃饭了吧",
  ]);
  assert.equal(changedVotes, 3);
  assert.deepEqual(candidates, [{ kind: "insert", pos: 7, orig: "", sugg: "了", votes: 3 }]);
});

test("candidates：三次里两次补同一个字，补字也进候选", () => {
  const sentence = { text: "我们一起去吃饭吧" };
  const { candidates } = buildCandidates(sentence, [
    "我们一起去吃饭了吧",
    "我们一起去吃饭了吧",
    "我们一起去吃饭吧",
  ]);
  assert.deepEqual(candidates, [{ kind: "insert", pos: 7, orig: "", sugg: "了", votes: 2 }]);
});

test("candidates：三次都删同一个字，给出删字候选", () => {
  const sentence = { text: "我们一起去吃饭吧" };
  const { candidates } = buildCandidates(sentence, [
    "我们一起去吃吧",
    "我们一起去吃吧",
    "我们一起去吃吧",
  ]);
  assert.deepEqual(candidates, [{ kind: "delete", pos: 6, orig: "饭", sugg: "", votes: 3 }]);
});

test("candidates：删三个字仍然成立（结构闸替相似度兜底）", () => {
  const sentence = { text: "我昨天去了北京天安门" };
  const { candidates } = buildCandidates(sentence, [
    "我昨天去了北京",
    "我昨天去了北京",
    "我昨天去了北京",
  ]);
  assert.deepEqual(candidates, [{ kind: "delete", pos: 7, orig: "天安门", sugg: "", votes: 3 }]);
});

test("candidates：删四个字超出单次上限，该采样按改写作废", () => {
  const result = evaluateSample("一二三四五六七八", "一二七八");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "rewritten");
});

test("candidates：替换与增删混在一次采样里，只留替换", () => {
  const result = evaluateSample("我睡的很晚，我们一起走吧", "我睡得很晚，我们一起走吧啊");
  assert.equal(result.ok, true);
  assert.deepEqual(result.edits, [{ kind: "replace", pos: 2, orig: "的", sugg: "得" }]);
});

test("candidates：一句里错两处仍然成立", () => {
  const result = evaluateSample("我睡的很晚，他也睡的很晚。", "我睡得很晚，他也睡得很晚。");
  assert.equal(result.ok, true);
  assert.equal(result.edits.length, 2);
});

test("candidates：改标点不算错别字，该次采样作废", () => {
  const result = evaluateSample("我睡的很晚。", "我睡的很晚,");
  assert.equal(result.ok, false);
  assert.equal(result.reason, "illegal-edit");
});

test("candidates：整句翻新的采样作废", () => {
  const result = evaluateSample("我睡的很晚。", "他昨天很早就上床睡觉了。");
  assert.equal(result.ok, false);
  assert.ok(["rewritten", "too-long"].includes(result.reason), `实际原因 ${result.reason}`);
});

test("candidates：空输出、超长输出都给明确原因", () => {
  assert.equal(evaluateSample("我睡的很晚。", "   ").reason, "empty");
  assert.equal(evaluateSample("我睡的很晚。", `${"我睡的很晚。".repeat(6)}`).reason, "too-long");
});

test("candidates：剥掉模型爱加的前缀、引号与代码围栏", () => {
  assert.equal(sanitizeOutput("改正后的句子：我睡得很晚。", "我睡的很晚。"), "我睡得很晚。");
  assert.equal(sanitizeOutput("“我睡得很晚。”", "我睡的很晚。"), "我睡得很晚。");
  assert.equal(sanitizeOutput("```\n我睡得很晚。\n```", "我睡的很晚。"), "我睡得很晚。");
});

test("candidates：多行输出取与原句最像的那一行", () => {
  const raw = "原句：我睡的很晚。\n改正后：我睡得很晚。\n说明：把“的”改成“得”。";
  assert.equal(sanitizeOutput(raw, "我睡的很晚。"), "我睡得很晚。");
});

test("candidates：一次采样改动超过 5 处作废（相似度还没跌破线）", () => {
  // 三十二个字里分开改六处：相似度 0.81 仍在线上，只能靠「改动处数」拦下来。
  const chars = Array.from("天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳");
  const replacement = Array.from("甲乙丙丁戊己庚辛壬癸");
  const changed = chars.slice();
  for (let index = 0; index < 6; index += 1) changed[index * 2] = replacement[index];
  const result = evaluateSample(chars.join(""), changed.join(""));
  assert.equal(result.ok, false);
  assert.equal(result.reason, "too-many-edits");
});

test("candidates：门槛提到 3 时，四次采样里只有两次改的不进复核", () => {
  const { candidates, changedVotes } = buildCandidates(
    SENTENCE,
    [
      "我睡得很晚，他也睡的很晚。",
      "我睡得很晚，他也睡的很晚。",
      "我睡的很晚，他也睡的很晚。",
      "我睡的很晚，他也睡的很晚。",
    ],
    { minVotes: 3 },
  );
  assert.equal(changedVotes, 2);
  assert.deepEqual(candidates, []);
});

test("candidates：门槛配 1 时，一次改动也进复核", () => {
  const { candidates } = buildCandidates(
    SENTENCE,
    ["我睡得很晚，他也睡的很晚。", "我睡的很晚，他也睡的很晚。", "我睡的很晚，他也睡的很晚。"],
    { minVotes: 1 },
  );
  assert.deepEqual(candidates, [{ kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 1 }]);
});

test("candidates：门槛不会超过「采样次数 − 1」", () => {
  // 三次采样配 9：实际按 2 票要求，不会变成永远 0 条。
  const { candidates } = buildCandidates(
    SENTENCE,
    ["我睡得很晚，他也睡的很晚。", "我睡得很晚，他也睡的很晚。", "我睡的很晚，他也睡的很晚。"],
    { minVotes: 9 },
  );
  assert.equal(candidates.length, 1);
});

test("candidates：采样两次时门槛只能是 1（m-1 上限的必然结果）", () => {
  // 两次采样要求两次全改等于没有容错，所以 m=2 时 n 只能是 1。
  const { candidates } = buildCandidates(SENTENCE, ["我睡得很晚，他也睡的很晚。", "我睡的很晚，他也睡的很晚。"]);
  assert.deepEqual(candidates, [{ kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 1 }]);
});

test("candidates：只采样一次时门槛跟着降，不能永远 0 条", () => {
  // 门槛恒为 2 的话，samples=1 永远是「这本没有错别字」——比不检查更误导。
  const { candidates, changedVotes } = buildCandidates(SENTENCE, ["我睡得很晚，他也睡的很晚。"]);
  assert.equal(changedVotes, 1);
  assert.deepEqual(candidates, [{ kind: "replace", pos: 2, orig: "的", sugg: "得", votes: 1 }]);
});
