import assert from "node:assert/strict";
import { test } from "node:test";

import { monthlyListIndexes, scanParagraphs, scanText } from "../lib/mechanics.js";

/** 只取标点类命中：空格规则单独测，混在一起会把「标点用例应无命中」搞脏。 */
function punctRules(text, options) {
  return scanText(text, options).filter((entry) => entry.type === "punct").map((entry) => entry.rule);
}

function hasPunct(text, rule) {
  return punctRules(text).some((name) => name === rule || name.startsWith(rule));
}

test("mechanics：半角逗号混进中文句子", () => {
  const hits = scanText("他说,走吧。").filter((entry) => entry.type === "punct");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, "half-comma");
  assert.equal(hits[0].pos, 2);
  assert.equal(hits[0].sugg, "，");
});

test("mechanics：数字与英文里的半角不报", () => {
  assert.deepEqual(punctRules("版本3.5和ASP.NET很好"), []);
  assert.deepEqual(punctRules("时间12:30见"), []);
  assert.deepEqual(punctRules("学习.NET和PyQt5"), []);
  assert.deepEqual(punctRules("a, b 之间的逗号"), []);
  assert.deepEqual(punctRules("用 - 连接"), []);
});

test("mechanics：中文里的半角引号", () => {
  const hits = punctRules('他说"你好"就走了');
  assert.equal(hits.filter((name) => name === "half-quote").length, 2);
});

test("mechanics：未闭合的引号在段末补一个收尾引号", () => {
  const hits = scanText("他说：“走吧。").filter((entry) => entry.type === "punct");
  const pair = hits.find((entry) => entry.rule === "pair-双引号");
  assert.ok(pair, "应该报配对错误");
  assert.equal(pair.orig, "");
  assert.equal(pair.sugg, "”");
  assert.equal(pair.pos, Array.from("他说：“走吧。").length);
});

test("mechanics：多出一个后引号就删掉它", () => {
  const hits = punctRules("他说……」然后走了");
  assert.ok(hits.includes("pair-直角引号"));
});

test("mechanics：成对的括号不报", () => {
  assert.deepEqual(punctRules("（括号内的内容）"), []);
});

test("mechanics：连续标点与句末标点后跟逗号", () => {
  assert.ok(hasPunct("好吧，。那就这样", "repeat-mix"));
  assert.ok(hasPunct("再见！！", "repeat"));
});

test("mechanics：省略号与破折号的写法", () => {
  assert.ok(hasPunct("等等...", "ellipsis-dots"));
  assert.ok(hasPunct("2011--2014年", "dash"));
  assert.deepEqual(punctRules("等等……"), []);
});

test("mechanics：英文段落整段跳过", () => {
  assert.deepEqual(punctRules("Let me think... and then go"), []);
  assert.deepEqual(punctRules("This is an English sentence, with commas, and only 中文."), []);
});

test("mechanics：没有句末标点的段落不报段末缺标点", () => {
  assert.deepEqual(punctRules("今天很累"), []);
  assert.deepEqual(punctRules("我今天去了很多地方然后回家吃饭最后睡觉"), []);
  assert.deepEqual(punctRules("我今天去了很多地方，然后回家吃饭最后睡觉"), []);
});

test("mechanics：有句末标点却以文字结尾才报段末缺标点", () => {
  const hits = scanText("今天下雨了。然后我去了很多地方，最后回家").filter((entry) => entry.rule === "no-end");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].sugg, "。");
});

test("mechanics：数值范围和英文破折号不报", () => {
  assert.deepEqual(punctRules("温度 10—20 度之间"), []);
  assert.deepEqual(punctRules("他说 it doesn’t work"), []);
});

test("mechanics：代码与命令行里的省略号不报", () => {
  assert.deepEqual(punctRules("调用 netcdf.create(…,“nc”) 即可"), []);
  assert.deepEqual(punctRules("参数 --without-verbs 表示关闭"), []);
});

test("mechanics：英文引号里的省略号不报", () => {
  assert.deepEqual(punctRules("他说“To …”就走"), []);
});

test("mechanics：中文之间的空格报，段首标题行只算低优先级", () => {
  const body = scanText("今天天气不错我们一起去公园散步 结果下雨了。").filter((entry) => entry.type === "space");
  assert.equal(body.length, 1);
  assert.equal(body[0].rule, "space-R1");
  assert.equal(body[0].priority, "high");
  assert.equal(body[0].sugg, "");

  const head = scanText("眼睛 眼镜").filter((entry) => entry.type === "space");
  assert.equal(head.length, 1);
  assert.equal(head[0].rule, "space-head");
  assert.equal(head[0].priority, "low");
});

test("mechanics：英文与数字旁边的空格不报", () => {
  assert.deepEqual(
    scanText("temperature 20 度").filter((entry) => entry.type === "space"),
    [],
  );
});

test("mechanics：同一位置的不同规则都保留，高优先级那条不被吞", () => {
  const paragraphs = [
    { index: 0, text: "他说“今天天气不错。然后我们就一起出去玩了", style: "Normal", numId: null, inTable: false },
  ];
  const rules = scanParagraphs(paragraphs).hits.map((entry) => entry.rule);
  assert.ok(rules.includes("no-end"), "段末缺句号要报");
  assert.ok(rules.includes("pair-双引号"), "段末补收尾引号也要报，不能被去重吞掉");
});

test("mechanics：省略号整段跳过，第二个点不再报成半角句号", () => {
  const rules = scanText("今天天气不错..然后走了。").map((entry) => entry.rule);
  assert.ok(rules.includes("ellipsis-dots"));
  assert.ok(!rules.includes("half-dot"), `实际命中 ${rules.join(",")}`);
});

test("mechanics：月列表按同 numId 连续 20 段识别", () => {
  const paragraphs = Array.from({ length: 20 }, (_, index) => ({
    index,
    text: `第${index + 1}天，走了一些路`,
    style: "Normal",
    numId: "8",
    inTable: false,
  }));
  assert.equal(monthlyListIndexes(paragraphs).size, 20);

  const short = paragraphs.slice(0, 19);
  assert.equal(monthlyListIndexes(short).size, 0);
});

test("mechanics：月列表里不报段末缺标点，短列表照报", () => {
  const make = (count) =>
    Array.from({ length: count }, (_, index) => ({
      index,
      text: "今天去了学校。然后去了图书馆看书",
      style: "Normal",
      numId: "8",
      inTable: false,
    }));
  assert.equal(scanParagraphs(make(20)).hits.filter((entry) => entry.rule === "no-end").length, 0);
  assert.equal(scanParagraphs(make(19)).hits.filter((entry) => entry.rule === "no-end").length, 19);
});

test("mechanics：表格、标题、加密段、技术段整段跳过", () => {
  const paragraphs = [
    { index: 0, text: "他说,走吧。", style: "Normal", numId: null, inTable: true },
    { index: 1, text: "他说,走吧。", style: "Heading 1", numId: null, inTable: false },
    { index: 2, text: "他说,走吧。##乱码##", style: "Normal", numId: null, inTable: false },
    { index: 3, text: "调用 netcdf.create(文件) 读取数据，然后保存。", style: "Normal", numId: null, inTable: false },
  ];
  assert.equal(scanParagraphs(paragraphs).hits.length, 0);
});
