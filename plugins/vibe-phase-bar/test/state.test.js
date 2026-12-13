import test from "node:test";
import assert from "node:assert/strict";
import {
  applyEnter,
  applyRequest,
  createState,
  emptyVerify,
  enterMessage,
  isValidPhase,
  normalizeOptions,
  planConfirm,
  phaseName,
  publicState,
  verifyLabels,
} from "../index.js";

const START = 1_000_000;

test("新建状态停在阶段一，没有挂起项", () => {
  const state = createState(START);
  assert.equal(state.phase, 1);
  assert.equal(state.pending, null);
  assert.deepEqual(state.skipped, []);
  assert.equal(state.precommit, false);
  assert.equal(state.authorized, false);
});

test("阶段名覆盖 1~5，越界回退为阶段N", () => {
  assert.equal(phaseName(1), "计划");
  assert.equal(phaseName(5), "提交");
  assert.equal(phaseName(6), "阶段6");
});

test("isValidPhase 只接受 1~5 的整数", () => {
  for (const value of [1, 2, 3, 4, 5]) assert.equal(isValidPhase(value), true);
  for (const value of [0, 6, -1, 2.5, "2", null, undefined]) assert.equal(isValidPhase(value), false);
});

test("enter 推进当前阶段并清掉挂起项", () => {
  let state = applyRequest(createState(START), 2, START);
  assert.equal(state.pending, 2);
  state = applyEnter(state, 2, START + 10);
  assert.equal(state.phase, 2);
  assert.equal(state.pending, null);
  assert.equal(state.version, 3);
});

test("离开阶段五时清掉预提交与授权标记，进入阶段五时保留", () => {
  let state = { ...createState(START), phase: 5, precommit: true, authorized: true, precommitAt: START };
  state = applyEnter(state, 5, START + 10);
  assert.equal(state.precommit, true);
  assert.equal(state.authorized, true);

  state = applyEnter(state, 2, START + 20);
  assert.equal(state.precommit, false);
  assert.equal(state.authorized, false);
  assert.equal(state.precommitAt, 0);
});

test("request 只挂起不推进；对不晚于当前阶段的请求不做任何事", () => {
  const base = applyEnter(createState(START), 2, START);
  const pending = applyRequest(base, 3, START + 5);
  assert.equal(pending.pending, 3);
  assert.equal(pending.phase, 2);
  assert.equal(applyRequest(base, 2, START + 5), base);
  assert.equal(applyRequest(base, 1, START + 5), base);
});

test("确认相邻阶段：发一句普通的进入消息", () => {
  const state = applyEnter(createState(START), 1, START);
  const result = planConfirm(state, 2, START + 10);
  assert.equal(result.state.phase, 2);
  assert.equal(result.state.pending, null);
  assert.equal(result.message, "确认进入阶段 2（开发）。");
  assert.deepEqual(result.state.skipped, []);
});

test("确认同一阶段（非阶段五）等于没点", () => {
  const state = applyEnter(createState(START), 2, START);
  const result = planConfirm(state, 2, START + 10);
  assert.equal(result.message, null);
  assert.equal(result.reason, "same-phase");
  assert.equal(result.state, state);
});

test("前跳只记录没走到的阶段，消息里不提", () => {
  const state = applyEnter(createState(START), 2, START);
  const result = planConfirm(state, 4, START + 10);
  assert.equal(result.state.phase, 4);
  assert.deepEqual(result.state.skipped, [3]);
  assert.equal(result.message, "确认进入阶段 4（验证）。");
});

test("直接点到阶段五：进入预提交，消息只说进入预提交", () => {
  const state = applyEnter(createState(START), 2, START);
  const result = planConfirm(state, 5, START + 10);
  assert.equal(result.state.phase, 5);
  assert.equal(result.state.precommit, true);
  assert.equal(result.state.authorized, false);
  assert.deepEqual(result.state.skipped, [3, 4]);
  assert.equal(
    result.message,
    "确认进入阶段 5（提交）。进入预提交：列出计划提交的文件和提交信息，不要执行 git commit。",
  );
});

test("发给模型的话里不出现「跳过」「跳到」「未做」", () => {
  const cases = [
    [2, 4, {}, "确认进入阶段 4（验证）。"],
    [2, 5, {}, "确认进入阶段 5（提交）。进入预提交"],
    [1, 4, { verify: ["release"] }, "确认进入阶段 4（验证）。验证方式"],
    [1, 3, {}, "确认进入阶段 3（复核）。"],
  ];
  for (const [from, to, options, prefix] of cases) {
    const state = applyEnter(createState(START), from, START);
    const result = planConfirm(state, to, START + 10, 2000, options);
    for (const word of ["跳过", "跳到", "未做"]) {
      assert.ok(!result.message.includes(word), `${word}: ${result.message}`);
    }
    assert.ok(result.message.startsWith(prefix), result.message);
  }
});

test("从阶段四正常进入阶段五同样先进预提交", () => {
  const state = applyEnter(createState(START), 4, START);
  const result = planConfirm(state, 5, START + 10);
  assert.equal(result.state.precommit, true);
  assert.equal(result.message, "确认进入阶段 5（提交）。进入预提交：列出计划提交的文件和提交信息，不要执行 git commit。");
});

test("预提交后的冷却期内再点一次不会授权", () => {
  let state = applyEnter(createState(START), 4, START);
  state = planConfirm(state, 5, START + 10).state;
  const result = planConfirm(state, 5, START + 10 + 1999);
  assert.equal(result.message, null);
  assert.equal(result.reason, "cooldown");
  assert.equal(result.state.authorized, false);
});

test("冷却到期后再点一次才授权，第三次点击无事发生", () => {
  let state = applyEnter(createState(START), 4, START);
  state = planConfirm(state, 5, START + 10).state;
  const authorized = planConfirm(state, 5, START + 10 + 2000);
  assert.equal(authorized.message, "授权提交：按上面的提交信息执行 git commit。");
  assert.equal(authorized.state.authorized, true);

  const again = planConfirm(authorized.state, 5, START + 10 + 4000);
  assert.equal(again.message, null);
  assert.equal(again.reason, "already-authorized");
});

test("已在阶段五但还没预提交时，第一次点击进入预提交", () => {
  const state = applyEnter(createState(START), 5, START);
  const result = planConfirm(state, 5, START + 10);
  assert.equal(result.state.precommit, true);
  assert.match(result.message, /进入预提交/);
});

test("回退清掉目标阶段之后的跳过标记", () => {
  let state = applyEnter(createState(START), 2, START);
  state = planConfirm(state, 4, START + 10).state;
  assert.deepEqual(state.skipped, [3]);
  const back = planConfirm(state, 2, START + 20);
  assert.equal(back.state.phase, 2);
  assert.equal(back.message, "确认进入阶段 2（开发）。");
  assert.deepEqual(back.state.skipped, []);
});

test("非法阶段号不改变任何状态", () => {
  const state = applyEnter(createState(START), 2, START);
  for (const target of [0, 6, 2.5, "3", null]) {
    const result = planConfirm(state, target, START + 10);
    assert.equal(result.reason, "invalid-phase");
    assert.equal(result.state, state);
  }
});

test("publicState 不泄露内部字段", () => {
  const state = applyEnter(createState(START), 3, START);
  const view = publicState(state);
  assert.deepEqual(Object.keys(view).sort(), [
    "authorized",
    "autoPush",
    "devMode",
    "devStep",
    "markUntested",
    "pending",
    "phase",
    "precommit",
    "skipped",
    "verify",
    "version",
  ]);
  assert.equal(view.precommitAt, undefined);
  assert.equal(view.updatedAt, undefined);
});

test("version 每次真实变更都前进", () => {
  const start = createState(START);
  const entered = applyEnter(start, 2, START);
  const requested = applyRequest(entered, 3, START);
  assert.equal(entered.version, start.version + 1);
  assert.equal(requested.version, entered.version + 1);
  assert.equal(applyRequest(entered, 2, START), entered);
});

test("重开进入阶段一：上一轮的验证方式与跳过项不跟着走", () => {
  let state = applyEnter(createState(START), 2, START);
  state = planConfirm(state, 4, START + 10, 2000, {
    verify: { unit: true, unitScope: "narrow", e2e: true },
  }).state;
  assert.deepEqual(state.skipped, [3]);
  assert.deepEqual(state.verify, { unit: true, unitScope: "narrow", e2e: true, release: false });
  const restarted = applyEnter(state, 1, START + 20);
  assert.equal(restarted.phase, 1);
  assert.deepEqual(restarted.skipped, []);
  assert.deepEqual(restarted.verify, emptyVerify());
});

test("新建状态默认一次性完成、没有验证方式", () => {
  const state = createState(START);
  assert.equal(state.devMode, "single");
  assert.equal(state.devStep, null);
  assert.deepEqual(state.verify, emptyVerify());
  assert.equal(state.markUntested, false);
  assert.equal(state.autoPush, false);
});

test("点开发选一次性完成：状态与消息都按单步走", () => {
  const state = applyEnter(createState(START), 1, START);
  const result = planConfirm(state, 2, START + 10, 2000, { devSplit: false });
  assert.equal(result.state.phase, 2);
  assert.equal(result.state.devMode, "single");
  assert.equal(result.state.devStep, null);
  assert.equal(result.message, "确认进入阶段 2（开发）。");
});

test("点开发选分两步：先进 2a，消息说明只做界面与演示数据", () => {
  const state = applyEnter(createState(START), 1, START);
  const result = planConfirm(state, 2, START + 10, 2000, { devSplit: true });
  assert.equal(result.state.phase, 2);
  assert.equal(result.state.devMode, "split");
  assert.equal(result.state.devStep, "a");
  assert.match(result.message, /确认进入阶段 2a/);
  assert.match(result.message, /演示数据/);
  assert.match(result.message, /留到 2b/);
});

test("停在 2a 再点开发：直接进 2b，不再要求选项", () => {
  let state = applyEnter(createState(START), 1, START);
  state = planConfirm(state, 2, START + 10, 2000, { devSplit: true }).state;
  const result = planConfirm(state, 2, START + 20);
  assert.equal(result.state.phase, 2);
  assert.equal(result.state.devStep, "b");
  assert.match(result.message, /确认进入阶段 2b/);
});

test("已在 2b 再点开发等于没点", () => {
  let state = applyEnter(createState(START), 1, START);
  state = planConfirm(state, 2, START + 10, 2000, { devSplit: true }).state;
  state = planConfirm(state, 2, START + 20).state;
  const result = planConfirm(state, 2, START + 30);
  assert.equal(result.reason, "same-phase");
  assert.equal(result.state, state);
});

test("从 2a 直接走复核：消息不提 2b，阶段二也不算没走到", () => {
  let state = applyEnter(createState(START), 1, START);
  state = planConfirm(state, 2, START + 10, 2000, { devSplit: true }).state;
  const result = planConfirm(state, 3, START + 20);
  assert.equal(result.state.phase, 3);
  assert.deepEqual(result.state.skipped, []);
  assert.equal(result.message, "确认进入阶段 3（复核）。");
  assert.equal(result.state.devMode, "single");
  assert.equal(result.state.devStep, null);
});

test("点验证选单元测试与端到端：状态记住选项，消息带上粒度", () => {
  const state = applyEnter(createState(START), 3, START);
  const result = planConfirm(state, 4, START + 10, 2000, {
    verify: { unit: true, unitScope: "narrow", e2e: true },
  });
  assert.equal(result.state.phase, 4);
  assert.deepEqual(result.state.verify, { unit: true, unitScope: "narrow", e2e: true, release: false });
  assert.equal(
    result.message,
    "确认进入阶段 4（验证）。验证方式：单元测试（窄范围）、端到端验证。按选定方式执行，不要再问我选哪种。",
  );
});

test("单元测试切到全量：状态与消息都带全量", () => {
  const state = applyEnter(createState(START), 3, START);
  const result = planConfirm(state, 4, START + 10, 2000, {
    verify: { unit: true, unitScope: "full", e2e: true },
  });
  assert.deepEqual(result.state.verify, { unit: true, unitScope: "full", e2e: true, release: false });
  assert.equal(
    result.message,
    "确认进入阶段 4（验证）。验证方式：单元测试（全量）、端到端验证。按选定方式执行，不要再问我选哪种。",
  );
});

test("前跳到阶段四时，消息只带验证方式，不提没走到的阶段", () => {
  const state = applyEnter(createState(START), 2, START);
  const result = planConfirm(state, 4, START + 10, 2000, { verify: { release: true } });
  assert.deepEqual(result.state.skipped, [3]);
  assert.equal(
    result.message,
    "确认进入阶段 4（验证）。验证方式：发布测试。按选定方式执行，不要再问我选哪种。",
  );
});

test("不带验证方式进阶段四：消息照旧，verify 保持原样", () => {
  const state = applyEnter(createState(START), 3, START);
  const result = planConfirm(state, 4, START + 10);
  assert.equal(result.message, "确认进入阶段 4（验证）。");
  assert.deepEqual(result.state.verify, emptyVerify());
});

test("进入阶段五清空验证方式", () => {
  let state = applyEnter(createState(START), 3, START);
  state = planConfirm(state, 4, START + 10, 2000, { verify: { unit: true } }).state;
  const result = planConfirm(state, 5, START + 20);
  assert.deepEqual(result.state.verify, emptyVerify());
  assert.equal(result.state.precommit, true);
});

test("回退到阶段二把走法复位为一次性、并清掉验证方式", () => {
  let state = applyEnter(createState(START), 3, START);
  state = planConfirm(state, 4, START + 10, 2000, {
    verify: { unit: true, e2e: true },
  }).state;
  const back = planConfirm(state, 2, START + 20);
  assert.equal(back.state.phase, 2);
  assert.equal(back.state.devMode, "single");
  assert.equal(back.state.devStep, null);
  assert.deepEqual(back.state.verify, emptyVerify());
});

test("工具 enter 一律按一次性完成记，弹框选过的走法不保留", () => {
  let state = applyEnter(createState(START), 1, START);
  state = planConfirm(state, 2, START + 10, 2000, { devSplit: true }).state;
  assert.equal(state.devStep, "a");
  const entered = applyEnter(state, 2, START + 20);
  assert.equal(entered.devMode, "single");
  assert.equal(entered.devStep, null);
});

test("normalizeOptions 接受合法组合并归一成验证方式状态", () => {
  assert.deepEqual(normalizeOptions(undefined), { ok: true, options: {} });
  assert.deepEqual(normalizeOptions({ devSplit: true }), { ok: true, options: { devSplit: true } });

  const basic = normalizeOptions({ verify: { unit: true, e2e: true } });
  assert.equal(basic.ok, true);
  assert.deepEqual(basic.options.verify, { unit: true, unitScope: "narrow", e2e: true, release: false });

  // 粒度跟着单元测试自己走，不额外占一个勾选项。
  const full = normalizeOptions({ verify: { unit: true, unitScope: "full" } });
  assert.equal(full.ok, true);
  assert.equal(full.options.verify.unitScope, "full");

  // 提交弹窗的两个开关原样透传。
  assert.deepEqual(normalizeOptions({ markUntested: true, autoPush: true }), {
    ok: true,
    options: { markUntested: true, autoPush: true },
  });
});

test("normalizeOptions 拒绝非法组合", () => {
  for (const raw of [
    [],
    { devSplit: "yes" },
    { verify: "unit" },
    { verify: [] },
    { verify: ["unit", "unknown"] },
    { verify: [1] },
    { verify: { unit: "yes" } },
    { verify: { unitScope: "huge" } },
    { verify: { unit: false, e2e: false, release: false } },
    { markUntested: 1 },
    { autoPush: "yes" },
  ]) {
    assert.equal(normalizeOptions(raw).ok, false, JSON.stringify(raw));
  }
});

test("verifyLabels 按勾选取中文，单元测试带粒度", () => {
  assert.equal(verifyLabels({ unit: true, unitScope: "full", release: true }), "单元测试（全量）、发布测试");
  assert.equal(verifyLabels({ unit: true, unitScope: "narrow" }), "单元测试（窄范围）");
  assert.equal(verifyLabels({}), "");
  // 旧存档是字符串数组，读出来不该因为形状变了就显示成空。
  assert.equal(verifyLabels(["unit"]), "单元测试（全量）");
  assert.equal(verifyLabels(["unit-scope", "e2e"]), "单元测试（窄范围）、端到端验证");
});

test("阶段转移文案只由目标阶段决定：往前与往回是同一句", () => {
  const forward = planConfirm(applyEnter(createState(START), 1, START), 2, START + 10);
  const backwards = planConfirm(applyEnter(createState(START), 4, START), 2, START + 10);
  assert.equal(forward.message, backwards.message);
  assert.equal(forward.message, enterMessage(2));
  // 方向词一个都不能留：条上看到「进入阶段 2」就够，回退是流程概念，不是给用户的文案。
  for (const word of ["回到", "回退", "返回", "退回"]) {
    assert.ok(!backwards.message.includes(word), backwards.message);
  }
});

test("往前跳与往回跳落到的同一阶段，状态也一致", () => {
  const forward = planConfirm(applyEnter(createState(START), 1, START), 3, START + 10).state;
  const backwards = planConfirm(applyEnter(createState(START), 5, START), 3, START + 10).state;
  assert.equal(forward.phase, backwards.phase);
  // 跳过项只跟来路有关，与文案无关，这里只验证两者互不污染。
  assert.deepEqual(forward.skipped, [2]);
  assert.deepEqual(backwards.skipped, []);
});

test("进入阶段五时两个提交开关跟着状态走，授权那一跳不再弹窗", () => {
  const state = applyEnter(createState(START), 4, START);
  const precommit = planConfirm(state, 5, START + 10, 2000, { markUntested: true, autoPush: true });
  assert.equal(precommit.state.precommit, true);
  assert.equal(precommit.state.markUntested, true);
  assert.equal(precommit.state.autoPush, true);
  assert.match(precommit.message, /未人工测试：本次提交未经过人工验证/);

  const authorized = planConfirm(precommit.state, 5, START + 10 + 2000);
  assert.match(authorized.message, /git push/);
});

test("没勾开关时预提交与授权消息都不提它们", () => {
  const state = applyEnter(createState(START), 4, START);
  const precommit = planConfirm(state, 5, START + 10);
  assert.equal(precommit.state.markUntested, false);
  assert.equal(precommit.state.autoPush, false);
  assert.ok(!precommit.message.includes("未人工测试"));

  const authorized = planConfirm(precommit.state, 5, START + 10 + 2000);
  assert.equal(authorized.message, "授权提交：按上面的提交信息执行 git commit。");
});

test("离开阶段五去别的阶段会清掉提交开关", () => {
  const precommit = planConfirm(applyEnter(createState(START), 4, START), 5, START + 10, 2000, {
    markUntested: true,
    autoPush: true,
  }).state;
  const back = planConfirm(precommit, 3, START + 20);
  assert.equal(back.state.markUntested, false);
  assert.equal(back.state.autoPush, false);
});
