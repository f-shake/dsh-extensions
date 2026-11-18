import assert from "node:assert/strict";
import { test } from "node:test";

import { isCjk, isTechnical } from "../lib/tech.js";

test("tech：普通日记句子不是技术段落", () => {
  assert.equal(isTechnical("今天下雨了，我很难过。"), false);
});

test("tech：函数调用算技术段落", () => {
  assert.equal(isTechnical("调用 netcdf.create(文件) 读取数据"), true);
});

test("tech：全大写参数名算技术段落", () => {
  assert.equal(isTechnical("LONGWAVE_OUT 参数设为 0.5"), true);
});

test("tech：Windows 路径算技术段落", () => {
  assert.equal(isTechnical("结果保存在 C:\\data\\out.csv"), true);
});

test("tech：坐标串算技术段落", () => {
  assert.equal(isTechnical("坐标 (-1,-1) 附近"), true);
});

test("tech：化学式算技术段落", () => {
  assert.equal(isTechnical("NO3 和 PO4 浓度"), true);
});

test("tech：isCjk 认常用汉字与扩展区，不认英文字母", () => {
  assert.equal(isCjk("我"), true);
  assert.equal(isCjk("鿿"), true);
  assert.equal(isCjk("a"), false);
  assert.equal(isCjk("，"), false);
});
