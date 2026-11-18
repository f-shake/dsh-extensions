import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_EDIT_LEN, compare, diffOps, extractEdits } from "../lib/diff.js";

test("diff：单字替换给出一个替换编辑，位置正确", () => {
  const { edits, similarity } = compare("我睡的很晚。", "我睡得很晚。");
  assert.deepEqual(edits, [{ kind: "replace", pos: 2, orig: "的", sugg: "得" }]);
  assert.ok(similarity > 0.8, `相似度 ${similarity} 应该还在阈值以上`);
});

test("diff：位置按码点算，前面有 emoji 也不错位", () => {
  const before = "😀我睡的很晚";
  const after = "😀我睡得很晚";
  const { edits } = compare(before, after);
  assert.deepEqual(edits, [{ kind: "replace", pos: 3, orig: "的", sugg: "得" }]);
});

test("diff：纯删除产出删字编辑", () => {
  const { edits } = compare("我们一起去吃饭吧", "我们一起去吃吧");
  assert.deepEqual(edits, [{ kind: "delete", pos: 6, orig: "饭", sugg: "" }]);
});

test("diff：纯插入产出补字编辑，插入点是「第 pos 个字之前」", () => {
  const { edits } = compare("我们一起去吃饭吧", "我们一起去吃饭了吧");
  assert.deepEqual(edits, [{ kind: "insert", pos: 7, orig: "", sugg: "了" }]);
});

test("diff：句末补字，插入点等于句长", () => {
  const before = "今天天气不错";
  const { edits } = compare(before, "今天天气不错啊");
  assert.deepEqual(edits, [{ kind: "insert", pos: Array.from(before).length, orig: "", sugg: "啊" }]);
});

test("diff：整词改写不产生单字编辑，但会拉低相似度", () => {
  const { edits, similarity } = compare("他慢慢地走过来", "他缓缓地走过来");
  assert.deepEqual(edits, []);
  assert.ok(similarity < 1);
});

test("diff：多处替换各自给出编辑，顺序按下标", () => {
  const { edits } = compare("我睡的很晚，他也睡的很晚。", "我睡得很晚，他也睡得很晚。");
  assert.deepEqual(edits, [
    { kind: "replace", pos: 2, orig: "的", sugg: "得" },
    { kind: "replace", pos: 9, orig: "的", sugg: "得" },
  ]);
});

test("diff：extractEdits 只认相邻的「删一字 + 加一字」", () => {
  const ops = diffOps("甲乙丙", "甲丁丙");
  assert.deepEqual(extractEdits(ops).edits, [{ kind: "replace", pos: 1, orig: "乙", sugg: "丁" }]);
});

test("diff：删三个字仍算一处编辑，上限是三个字", () => {
  const { edits } = compare("我昨天去了北京天安门", "我昨天去了北京");
  assert.deepEqual(edits, [{ kind: "delete", pos: 7, orig: "天安门", sugg: "" }]);
  assert.equal(MAX_EDIT_LEN, 3);
});

test("diff：删四个字超出上限，不产出编辑", () => {
  const { edits } = compare("一二三四五六七八", "一二七八");
  assert.deepEqual(edits, []);
});

test("diff：一处替换加一处补字混着来，只留替换", () => {
  const { edits } = compare("我睡的很晚，我们一起走吧", "我睡得很晚，我们一起走吧啊");
  assert.deepEqual(edits, [{ kind: "replace", pos: 2, orig: "的", sugg: "得" }]);
});

test("diff：一删一增同时出现（移动了一个字），两边都丢弃", () => {
  const { edits } = compare("甲乙丙丁", "乙丙丁戊");
  assert.deepEqual(edits, []);
});
