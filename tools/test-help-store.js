/* ============================================================
   明路 · 求助卡服务端领域逻辑测试
   运行：node --test tools/test-help-store.js
   ============================================================ */
"use strict";

const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const Help = require("../lib/help-store.js");

const FP = "0123456789abcdef";
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

beforeEach(function () { Help.resetStore(); });

function textItem(over) {
  return Object.assign({
    itemId: "help-item1",
    label: "称呼",
    required: true,
    question: "「称呼」这一项需要填写什么？",
    requirement: "原表没有说明清楚，建议向表单提供方确认。",
    risk: "这一项必填，不能空着。",
    answerType: "text",
    options: [],
    fieldFingerprint: FP
  }, over || {});
}

function choiceItem(over) {
  return Object.assign(textItem({
    itemId: "help-choice1",
    label: "办理事项",
    answerType: "singleChoice",
    options: [
      { optionId: "o1", label: "高龄津贴" },
      { optionId: "o2", label: "残疾人补贴" }
    ]
  }), over || {});
}

function multiItem(over) {
  return Object.assign(textItem({
    itemId: "help-multi1",
    label: "需要的服务",
    answerType: "multiChoice",
    options: [
      { optionId: "o1", label: "上门服务" },
      { optionId: "o2", label: "电话回访" }
    ]
  }), over || {});
}

function numberItem(over) {
  return Object.assign(textItem({
    itemId: "help-number1",
    label: "人数",
    answerType: "number",
    min: 0,
    max: 10,
    step: 1
  }), over || {});
}

function dateItem(over) {
  return Object.assign(textItem({
    itemId: "help-date1",
    label: "出生日期",
    answerType: "date"
  }), over || {});
}

function create(items, opts) {
  return Help.createCard({
    formTitleSafe: "一张表",
    items: items || [textItem()]
  }, Object.assign({ now: Date.now() }, opts || {}));
}

function expectCode(fn, code) {
  assert.throws(fn, function (e) { return e && e.code === code; });
}

test("创建：返回一次明文 token，视图不泄露 token/哈希", () => {
  const c = create([textItem()], { now: 1000 });
  assert.match(c.cardId, /^hc-/);
  assert.ok(c.ownerToken.length >= 43);
  assert.ok(c.helperToken.length >= 43);
  assert.notEqual(c.ownerToken, c.helperToken);
  assert.equal(c.status, "pending");
  assert.equal(c.revision, 1);
  assert.equal(c.expiresAt, 1000 + DAY);

  const owner = Help.getForOwner(c.ownerToken, { now: 1000 });
  const helper = Help.getForHelper(c.helperToken, { now: 1000 });
  const ownerJson = JSON.stringify(owner);
  const helperJson = JSON.stringify(helper);

  assert.equal(ownerJson.includes(c.ownerToken), false);
  assert.equal(ownerJson.includes(c.helperToken), false);
  assert.equal(helperJson.includes(c.ownerToken), false);
  assert.equal(helperJson.includes(c.helperToken), false);
  assert.equal(ownerJson.includes("TokenHash"), false);
  assert.equal(helperJson.includes("TokenHash"), false);
  assert.equal(owner.items[0].reply, null);
  assert.equal(helper.items[0].reply, undefined);
  assert.equal(helper.items[0].ownerDecision, undefined);
});

test("权限：owner/helper 令牌不可互换，未知令牌拒绝", () => {
  const c = create();
  expectCode(() => Help.getForHelper(c.ownerToken), "CARD_NOT_FOUND");
  expectCode(() => Help.getForOwner(c.helperToken), "CARD_NOT_FOUND");
  expectCode(() => Help.getForOwner("not-a-token"), "CARD_NOT_FOUND");
  expectCode(() => Help.getForHelper("not-a-token"), "CARD_NOT_FOUND");
  expectCode(() => Help.submitReply(c.ownerToken, "help-item1", "张三", "家人", 0), "CARD_NOT_FOUND");
  expectCode(() => Help.closeCard(c.helperToken, { now: 2000 }), "CARD_NOT_FOUND");
  expectCode(() => Help.rotateHelperToken(c.helperToken), "CARD_NOT_FOUND");
});

test("状态：pending → partial → answered → resolved 由服务端派生", () => {
  const c = create([textItem(), textItem({ itemId: "help-item2", label: "备注" })]);

  assert.equal(Help.getForOwner(c.ownerToken, { now: 1000 }).status, "pending");

  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  assert.equal(Help.getForOwner(c.ownerToken, { now: 2000 }).status, "partial");

  Help.submitReply(c.helperToken, "help-item2", "乙", "家人", 0, { now: 3000 });
  assert.equal(Help.getForOwner(c.ownerToken, { now: 3000 }).status, "answered");

  Help.decide(c.ownerToken, "help-item1", "accepted", 1, { now: 4000 });
  assert.equal(Help.getForOwner(c.ownerToken, { now: 4000 }).status, "answered");

  Help.decide(c.ownerToken, "help-item2", "accepted", 1, { now: 5000 });
  assert.equal(Help.getForOwner(c.ownerToken, { now: 5000 }).status, "resolved");
});

test("创建：客户端传入的 status 不被信任", () => {
  const c = Help.createCard({
    formTitleSafe: "一张表",
    status: "resolved",
    items: [textItem()]
  }, { now: 1000 });
  assert.equal(c.status, "pending");
  assert.equal(Help.getForOwner(c.ownerToken, { now: 1000 }).status, "pending");
});

test("单选：只能提交卡片内存在的 optionId", () => {
  const c = create([choiceItem()]);
  expectCode(() => Help.submitReply(c.helperToken, "help-choice1", "o9", "家人", 0), "INVALID_OPTION");
  const r = Help.submitReply(c.helperToken, "help-choice1", "o1", "家人", 0, { now: 2000 });
  assert.equal(r.reply.value, "o1");
  assert.equal(r.reply.displayValue, "高龄津贴");
});

test("多选：不重复、不超集、只允许卡片内 optionId", () => {
  const c = create([multiItem()]);
  expectCode(() => Help.submitReply(c.helperToken, "help-multi1", ["o1", "o1"], "家人", 0), "INVALID_ANSWER");
  expectCode(() => Help.submitReply(c.helperToken, "help-multi1", ["o1", "o9"], "家人", 0), "INVALID_OPTION");
  const r = Help.submitReply(c.helperToken, "help-multi1", ["o1", "o2"], "家人", 0, { now: 2000 });
  assert.deepEqual(r.reply.value, ["o1", "o2"]);
  assert.equal(r.reply.displayValue, "上门服务、电话回访");
});

test("数字：有限数字 + min/max/step", () => {
  const c = create([numberItem()]);
  expectCode(() => Help.submitReply(c.helperToken, "help-number1", "abc", "家人", 0), "INVALID_ANSWER");
  expectCode(() => Help.submitReply(c.helperToken, "help-number1", "11", "家人", 0), "INVALID_ANSWER");
  expectCode(() => Help.submitReply(c.helperToken, "help-number1", "1.5", "家人", 0), "INVALID_ANSWER");
  const r = Help.submitReply(c.helperToken, "help-number1", "5", "家人", 0, { now: 2000 });
  assert.equal(r.reply.value, "5");
  assert.equal(r.reply.displayValue, "5");
});

test("日期：必须合法 YYYY-MM-DD", () => {
  const c = create([dateItem()]);
  expectCode(() => Help.submitReply(c.helperToken, "help-date1", "2026-02-30", "家人", 0), "INVALID_ANSWER");
  expectCode(() => Help.submitReply(c.helperToken, "help-date1", "2026/02/03", "家人", 0), "INVALID_ANSWER");
  const r = Help.submitReply(c.helperToken, "help-date1", "2026-02-03", "家人", 0, { now: 2000 });
  assert.equal(r.reply.value, "2026-02-03");
});

test("文本：去控制字符、限长，不解析 HTML", () => {
  const c = create([textItem()]);
  const long = "甲".repeat(600);
  const r = Help.submitReply(c.helperToken, "help-item1", "张\u0000三<b>", "家人", 0, { now: 2000 });
  assert.equal(r.reply.value, "张 三<b>");
  assert.equal(r.reply.displayValue, "张 三<b>");

  const r2 = Help.submitReply(c.helperToken, "help-item1", long, "家人", 1, { now: 3000 });
  assert.equal(r2.reply.value.length, 500);
});

test("来源称呼：长度限制、去除尖括号、禁止伪装系统", () => {
  const c = create();
  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "张三", "系统通知", 0), "INVALID_SOURCE");
  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "张三", "官方客服", 0), "INVALID_SOURCE");
  const r = Help.submitReply(c.helperToken, "help-item1", "张三", "<社区志愿者>", 0, { now: 2000 });
  assert.equal(r.reply.sourceLabel, "社区志愿者");
});

test("并发 revision：联系人在旧版本上重复提交会冲突", () => {
  const c = create();
  const first = Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  assert.equal(first.reply.revision, 1);

  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "乙", "家人", 0, { now: 3000 }), "REVISION_CONFLICT");
  const second = Help.submitReply(c.helperToken, "help-item1", "乙", "家人", 1, { now: 4000 });
  assert.equal(second.reply.revision, 2);
  assert.equal(Help.getForOwner(c.ownerToken, { now: 4000 }).revision, 3);
});

test("本人确认：必须匹配 reply revision，旧 revision 冲突", () => {
  const c = create();
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  Help.submitReply(c.helperToken, "help-item1", "乙", "家人", 1, { now: 3000 });

  expectCode(() => Help.decide(c.ownerToken, "help-item1", "accepted", 1, { now: 4000 }), "REVISION_CONFLICT");
  const owner = Help.decide(c.ownerToken, "help-item1", "accepted", 2, { now: 5000 });
  assert.equal(owner.items[0].ownerDecision, "accepted");
  assert.equal(owner.items[0].reply.revision, 2);
});

test("重复相同决定幂等，不重复增加 revision", () => {
  const c = create();
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  const first = Help.decide(c.ownerToken, "help-item1", "accepted", 1, { now: 3000 });
  const firstRevision = first.revision;
  const firstDecisionAt = first.items[0].decisionAt;
  const second = Help.decide(c.ownerToken, "help-item1", "accepted", 1, { now: 4000 });
  assert.equal(second.revision, firstRevision);
  assert.equal(second.items[0].decisionAt, firstDecisionAt);
});

test("已确认采用后不能再改，也不再接受新回复", () => {
  const c = create();
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  Help.decide(c.ownerToken, "help-item1", "accepted", 1, { now: 3000 });

  expectCode(() => Help.decide(c.ownerToken, "help-item1", "rejected", 1, { now: 4000 }), "DECISION_LOCKED");
  assert.throws(
    () => Help.submitReply(c.helperToken, "help-item1", "乙", "家人", 1, { now: 4000 }),
    (e) => e.code === "DECISION_LOCKED" || e.code === "CARD_RESOLVED"
  );
});

test("没有回复不能确认；非法决定被拒绝", () => {
  const c = create();
  expectCode(() => Help.decide(c.ownerToken, "help-item1", "accepted", 1), "NO_REPLY");
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  expectCode(() => Help.decide(c.ownerToken, "help-item1", "pending", 1), "INVALID_DECISION");
});

test("过期：helper 拒绝，owner 只能读最小终态", () => {
  const c = create([textItem()], { now: 0, ttlMs: 1 });
  assert.equal(c.expiresAt, Help.MIN_TTL_MS);

  assert.equal(Help.expireCards(Help.MIN_TTL_MS), 1);
  expectCode(() => Help.getForHelper(c.helperToken, { now: Help.MIN_TTL_MS }), "CARD_EXPIRED");
  const owner = Help.getForOwner(c.ownerToken, { now: Help.MIN_TTL_MS });
  assert.equal(owner.status, "expired");
  assert.equal(owner.items, undefined);
  assert.equal(owner.closedAt, null);

  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0), "CARD_EXPIRED");
  expectCode(() => Help.decide(c.ownerToken, "help-item1", "accepted", 1), "CARD_EXPIRED");
  expectCode(() => Help.rotateHelperToken(c.ownerToken), "CARD_EXPIRED");
});

test("关闭：helper 立即失效，owner 读最小终态，写操作拒绝", () => {
  const c = create();
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  const closed = Help.closeCard(c.ownerToken, { now: 3000 });
  assert.equal(closed.status, "closed");
  assert.equal(closed.closedAt, 3000);
  assert.equal(closed.items, undefined);

  expectCode(() => Help.getForHelper(c.helperToken, { now: 3000 }), "CARD_CLOSED");
  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "乙", "家人", 1), "CARD_CLOSED");
  expectCode(() => Help.decide(c.ownerToken, "help-item1", "accepted", 1), "CARD_CLOSED");
  expectCode(() => Help.rotateHelperToken(c.ownerToken), "CARD_CLOSED");

  const again = Help.closeCard(c.ownerToken, { now: 4000 });
  assert.equal(again.revision, closed.revision);
});

test("token 轮换：旧 helper 立即失效，新人可读，owner 不受影响", () => {
  const c = create();
  const oldToken = c.helperToken;
  const rotated = Help.rotateHelperToken(c.ownerToken, { now: 2000 });
  assert.notEqual(rotated.helperToken, oldToken);

  expectCode(() => Help.getForHelper(oldToken, { now: 2000 }), "CARD_NOT_FOUND");
  const helper = Help.getForHelper(rotated.helperToken, { now: 2000 });
  assert.equal(helper.cardId, c.cardId);
  assert.equal(Help.getForOwner(c.ownerToken, { now: 2000 }).cardId, c.cardId);
});

test("联系人视图：提交后仍不返回回复与本人决定", () => {
  const c = create();
  Help.submitReply(c.helperToken, "help-item1", "张三", "女儿", 0, { now: 2000 });
  const helper = Help.getForHelper(c.helperToken, { now: 2000 });
  const owner = Help.getForOwner(c.ownerToken, { now: 2000 });
  assert.equal(helper.items[0].reply, undefined);
  assert.equal(helper.items[0].ownerDecision, undefined);
  assert.equal(helper.items[0].hasReply, true);
  assert.equal(helper.items[0].replyRevision, 1);
  assert.equal(owner.items[0].reply.displayValue, "张三");
  assert.equal(owner.items[0].reply.sourceLabel, "女儿");
});

test("TTL：环境/参数有上下限", () => {
  const short = create([textItem()], { now: 1000, ttlMs: 1 });
  assert.equal(short.expiresAt, 1000 + Help.MIN_TTL_MS);
  const long = create([textItem()], { now: 1000, ttlMs: Help.MAX_TTL_MS * 2 });
  assert.equal(long.expiresAt, 1000 + Help.MAX_TTL_MS);

  const old = process.env.MINGLU_HELP_TTL_MS;
  process.env.MINGLU_HELP_TTL_MS = String(2 * HOUR);
  try {
    const fromEnv = create([textItem()], { now: 1000 });
    assert.equal(fromEnv.expiresAt, 1000 + 2 * HOUR);
  } finally {
    if (old === undefined) { delete process.env.MINGLU_HELP_TTL_MS; }
    else { process.env.MINGLU_HELP_TTL_MS = old; }
  }
});

test("载荷校验：重复/缺失/非法选项/非法类型/超量都会被拒绝", () => {
  expectCode(() => create([]), "INVALID_PAYLOAD");
  expectCode(() => create([textItem(), textItem()]), "INVALID_PAYLOAD"); // 重复 itemId
  expectCode(() => create([textItem({ answerType: "unknown" })]), "INVALID_PAYLOAD");
  expectCode(() => create([textItem({ fieldFingerprint: "bad" })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({ options: [] })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({
    options: new Array(13).fill(0).map(function (_, i) {
      return { optionId: "o" + (i + 1), label: "选项" + (i + 1) };
    })
  })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({ answerType: "yesNo", options: [{ optionId: "o1", label: "是" }] })]), "INVALID_PAYLOAD");
  expectCode(() => create([textItem({ itemId: "x" })]), "INVALID_PAYLOAD");
  expectCode(() => Help.createCard({
    items: new Array(101).fill(0).map(function (_, i) {
      return textItem({ itemId: "help-item" + i });
    })
  }), "INVALID_PAYLOAD");
});

test("原型污染：itemId/optionId 不允许 __proto__ 等键", () => {
  expectCode(() => create([textItem({ itemId: "__proto__" })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({ options: [{ optionId: "__proto__", label: "甲" }] })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({ options: [{ optionId: "constructor", label: "甲" }] })]), "INVALID_PAYLOAD");
  assert.equal(Object.prototype.polluted, undefined);
});

test("卡片隔离：一张卡的 token 不能读另一张卡", () => {
  const a = create([textItem({ label: "A" })]);
  const b = create([textItem({ label: "B" })]);
  const aView = Help.getForOwner(a.ownerToken, { now: 1000 });
  const bView = Help.getForOwner(b.ownerToken, { now: 1000 });
  assert.equal(aView.cardId, a.cardId);
  assert.equal(bView.cardId, b.cardId);
  assert.notEqual(a.cardId, b.cardId);
  expectCode(() => Help.getForOwner(a.helperToken, { now: 1000 }), "CARD_NOT_FOUND");
  expectCode(() => Help.getForHelper(a.ownerToken, { now: 1000 }), "CARD_NOT_FOUND");
});

test("缺少 expectedRevision / expectedReplyRevision 被拒绝", () => {
  const c = create();
  expectCode(() => Help.submitReply(c.helperToken, "help-item1", "甲", "家人"), "INVALID_REVISION");
  Help.submitReply(c.helperToken, "help-item1", "甲", "家人", 0, { now: 2000 });
  expectCode(() => Help.decide(c.ownerToken, "help-item1", "accepted"), "INVALID_REVISION");
});

test("关闭只增加一次 revision，重复关闭幂等", () => {
  const c = create();
  const before = Help.getForOwner(c.ownerToken, { now: 1000 });
  const closed = Help.closeCard(c.ownerToken, { now: 2000 });
  assert.equal(closed.revision, before.revision + 1);
  const again = Help.closeCard(c.ownerToken, { now: 3000 });
  assert.equal(again.revision, closed.revision);
  assert.equal(again.closedAt, closed.closedAt);
});

test("helper token 轮换不改变卡片 revision", () => {
  const c = create();
  const before = Help.getForOwner(c.ownerToken, { now: 1000 });
  Help.rotateHelperToken(c.ownerToken, { now: 2000 });
  const after = Help.getForOwner(c.ownerToken, { now: 2000 });
  assert.equal(after.revision, before.revision);
});

test("输入：data URL 和内嵌文件在创建与回答时都拒绝", () => {
  expectCode(() => create([textItem({ label: "资料 data:image/png;base64,AAAA" })]), "INVALID_PAYLOAD");
  expectCode(() => create([textItem({ question: "请看 data:image/png;base64,AAAA" })]), "INVALID_PAYLOAD");
  expectCode(() => create([choiceItem({
    options: [{ optionId: "o1", label: "data:text/html,<b>x</b>" }, { optionId: "o2", label: "正常" }]
  })]), "INVALID_PAYLOAD");

  const c = create();
  expectCode(() => Help.submitReply(
    c.helperToken,
    "help-item1",
    "data:image/png;base64,AAAA",
    "家人",
    0,
    { now: 2000 }
  ), "INVALID_ANSWER");
  expectCode(() => Help.submitReply(
    c.helperToken,
    "help-item1",
    "正常回答",
    "家人 data:image/png;base64,AAAA",
    0,
    { now: 2000 }
  ), "INVALID_SOURCE");
});

test("源码不输出日志，避免 token/回答进入 console", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "lib", "help-store.js"), "utf8");
  assert.equal(/console\.(log|info|warn|error|debug)/.test(src), false);
});

test("resetStore 清空演示内存", () => {
  create();
  assert.equal(Help.countCards(), 1);
  Help.resetStore();
  assert.equal(Help.countCards(), 0);
});