/* ============================================================
   明路 · 求助卡 API 身份边界测试
   运行：node --test tools/test-help-api.js
   启动真实 server.js，使用 MINGLU_BASE_PATH=/minglu。
   ============================================================ */
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const net = require("node:net");

let PORT = 0;
let ORIGIN = "";
let BASE = "";
let child = null;
const logs = [];

function getFreePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", function () {
      const port = probe.address().port;
      probe.close(function () { resolve(port); });
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer() {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) { return; }
    } catch (e) { /* not ready */ }
    await sleep(150);
  }
  throw new Error("server did not start");
}

function jsonHeaders(extra) {
  return Object.assign({ "Content-Type": "application/json" }, extra || {});
}

async function req(method, pathname, body, headers) {
  const init = {
    method: method,
    headers: jsonHeaders(headers),
    body: body === undefined ? undefined : JSON.stringify(body)
  };
  const r = await fetch(BASE + pathname, init);
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, headers: r.headers, body: data };
}

function safeTextItem(over) {
  return Object.assign({
    itemId: "help-item1",
    label: "称呼",
    required: true,
    question: "「称呼」这一项需要填写什么？",
    requirement: "原表没有说明清楚，建议向表单提供方确认。",
    risk: "这一项必填，不能空着。",
    answerType: "text",
    options: [],
    fieldFingerprint: "0123456789abcdef"
  }, over || {});
}

before(async function () {
  PORT = await getFreePort();
  ORIGIN = "http://127.0.0.1:" + PORT;
  BASE = ORIGIN + "/minglu";
  child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      HOST: "127.0.0.1",
      MINGLU_BASE_PATH: "/minglu",
      DASHSCOPE_API_KEY: ""
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", function (chunk) { logs.push(String(chunk)); });
  child.stderr.on("data", function (chunk) { logs.push(String(chunk)); });
  await waitForServer();
});

after(function () {
  const all = logs.join("");
  try {
    assert.equal(all.includes("张三"), false, "日志不应包含回答正文");
    assert.equal(all.includes("李四"), false, "日志不应包含回答正文");
    assert.equal(all.includes("王五"), false, "日志不应包含回答正文");
    assert.equal(/\b[A-Za-z0-9_-]{40,}\b/.test(all), false, "日志不应包含完整 token");
  } finally {
    if (child) { child.kill(); }
  }
});

test("创建：返回 sharePath 并按 BASE_PATH 前缀", async () => {
  const r = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  assert.equal(r.status, 200);
  assert.match(r.body.cardId, /^hc-/);
  assert.ok(r.body.ownerToken.length >= 43);
  assert.ok(r.body.helperToken.length >= 43);
  assert.notEqual(r.body.ownerToken, r.body.helperToken);
  assert.match(r.body.sharePath, /^\/minglu\/help\/\?t=/);
  assert.equal(JSON.stringify(r.body).includes("TokenHash"), false);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
});

test("联系人读取：不含 owner 决定、回复或 token 字段", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const r = await req("GET", "/api/help/card?token=" + encodeURIComponent(c.body.helperToken));
  assert.equal(r.status, 200);
  assert.equal(r.body.items[0].reply, undefined);
  assert.equal(r.body.items[0].ownerDecision, undefined);
  assert.equal(r.body.items[0].hasReply, false);
  assert.equal(r.body.items[0].replyRevision, 0);
  assert.equal(JSON.stringify(r.body).includes("ownerToken"), false);
  assert.equal(JSON.stringify(r.body).includes("helperToken"), false);
  assert.equal(JSON.stringify(r.body).includes("TokenHash"), false);
  assert.doesNotMatch(JSON.stringify(r.body), /profile|draftValue|data:image|身份证|银行卡|手机号/i);
});

test("身份边界：helper 不能访问 owner 接口，owner 不能当 helper", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const ownerToken = c.body.ownerToken;
  const helperToken = c.body.helperToken;

  assert.equal((await req("GET", "/api/help/status", undefined, {
    Authorization: "Bearer " + helperToken
  })).status, 404);

  assert.equal((await req("GET", "/api/help/card?token=" + encodeURIComponent(ownerToken))).status, 404);

  assert.equal((await req("POST", "/api/help/decide", {
    itemId: "help-item1", decision: "accepted", expectedReplyRevision: 1
  }, { Authorization: "Bearer " + helperToken })).status, 404);

  assert.equal((await req("POST", "/api/help/close", {}, {
    Authorization: "Bearer " + helperToken
  })).status, 404);

  assert.equal((await req("POST", "/api/help/rotate-helper", {}, {
    Authorization: "Bearer " + helperToken
  })).status, 404);
});

test("回答：revision 冲突、更新回复、owner status 读取", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const helperToken = c.body.helperToken;
  const ownerToken = c.body.ownerToken;

  const first = await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "张三",
    sourceLabel: "女儿",
    expectedRevision: 0
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.reply.revision, 1);
  assert.equal(first.body.reply.displayValue, "张三");

  const conflict = await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "李四",
    sourceLabel: "女儿",
    expectedRevision: 0
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "REVISION_CONFLICT");
  assert.equal(conflict.body.currentRevision, 1);

  const second = await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "李四",
    sourceLabel: "女儿",
    expectedRevision: 1
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.reply.revision, 2);

  const status = await req("GET", "/api/help/status", undefined, {
    Authorization: "Bearer " + ownerToken
  });
  assert.equal(status.status, 200);
  assert.equal(status.body.items[0].reply.displayValue, "李四");
  assert.equal(status.body.items[0].reply.sourceLabel, "女儿");
  assert.equal(JSON.stringify(status.body).includes(ownerToken), false);
  assert.equal(JSON.stringify(status.body).includes(helperToken), false);

  const customHeaderStatus = await req("GET", "/api/help/status", undefined, {
    "X-Minglu-Owner-Token": ownerToken
  });
  assert.equal(customHeaderStatus.status, 200);
  assert.equal(customHeaderStatus.body.items[0].reply.displayValue, "李四");
});

test("重新询问与撤销：accepted 可撤销，reask 清空回复但保留本人操作记录", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const ownerToken = c.body.ownerToken;
  const helperToken = c.body.helperToken;
  const answered = await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "张三",
    sourceLabel: "女儿",
    expectedRevision: 0
  });
  assert.equal(answered.status, 200);

  const accepted = await req("POST", "/api/help/decide", {
    itemId: "help-item1",
    decision: "accepted",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(accepted.status, 200);

  const lockedReask = await req("POST", "/api/help/reask", {
    itemId: "help-item1",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(lockedReask.status, 409);
  assert.equal(lockedReask.body.code, "DECISION_LOCKED");

  const undone = await req("POST", "/api/help/undo", {
    itemId: "help-item1",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.items[0].ownerDecision, "pending");
  assert.equal(undone.body.items[0].reply.displayValue, "张三");

  const reasked = await req("POST", "/api/help/reask", {
    itemId: "help-item1",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(reasked.status, 200);
  assert.equal(reasked.body.items[0].ownerDecision, "pending");
  assert.equal(reasked.body.items[0].reply, null);
  assert.equal(reasked.body.items[0].reconfirmRequested, true);

  const helperView = await req("GET", "/api/help/card?token=" + encodeURIComponent(helperToken));
  assert.equal(helperView.status, 200);
  assert.equal(helperView.body.items[0].needsReconfirm, true);
  assert.equal(helperView.body.items[0].hasReply, false);

  const newAnswer = await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "李四",
    sourceLabel: "女儿",
    expectedRevision: 0
  });
  assert.equal(newAnswer.status, 200);
  assert.equal(newAnswer.body.reply.revision, 1);

  const helperAfter = await req("GET", "/api/help/card?token=" + encodeURIComponent(helperToken));
  assert.equal(helperAfter.status, 200);
  assert.equal(helperAfter.body.items[0].needsReconfirm, false);
});

test("决定幂等、轮换后旧 helper 失效、关闭后 helper 不可访问", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const ownerToken = c.body.ownerToken;
  const helperToken = c.body.helperToken;

  await req("POST", "/api/help/answer", {
    helperToken: helperToken,
    itemId: "help-item1",
    answer: "张三",
    sourceLabel: "家人",
    expectedRevision: 0
  });

  const accepted = await req("POST", "/api/help/decide", {
    itemId: "help-item1",
    decision: "accepted",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.items[0].ownerDecision, "accepted");

  const again = await req("POST", "/api/help/decide", {
    itemId: "help-item1",
    decision: "accepted",
    expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken });
  assert.equal(again.status, 200);
  assert.equal(again.body.revision, accepted.body.revision);

  const rotated = await req("POST", "/api/help/rotate-helper", {}, {
    Authorization: "Bearer " + ownerToken
  });
  assert.equal(rotated.status, 200);
  assert.match(rotated.body.sharePath, /^\/minglu\/help\/\?t=/);
  assert.notEqual(rotated.body.helperToken, helperToken);

  assert.equal((await req("GET", "/api/help/card?token=" + encodeURIComponent(helperToken))).status, 404);
  assert.equal((await req("GET", "/api/help/card?token=" + encodeURIComponent(rotated.body.helperToken))).status, 200);

  const closed = await req("POST", "/api/help/close", {}, {
    Authorization: "Bearer " + ownerToken
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.status, "closed");
  assert.equal(closed.body.items, undefined);

  assert.equal((await req("GET", "/api/help/card?token=" + encodeURIComponent(rotated.body.helperToken))).status, 410);
  assert.equal((await req("POST", "/api/help/answer", {
    helperToken: rotated.body.helperToken,
    itemId: "help-item1",
    answer: "王五",
    sourceLabel: "家人",
    expectedRevision: 1
  })).status, 410);

  assert.equal((await req("POST", "/api/help/decide", {
    itemId: "help-item1", decision: "rejected", expectedReplyRevision: 1
  }, { Authorization: "Bearer " + ownerToken })).status, 410);

  assert.equal((await req("POST", "/api/help/rotate-helper", {}, {
    Authorization: "Bearer " + ownerToken
  })).status, 410);

  const ownerStatus = await req("GET", "/api/help/status", undefined, {
    Authorization: "Bearer " + ownerToken
  });
  assert.equal(ownerStatus.status, 200);
  assert.equal(ownerStatus.body.status, "closed");
  assert.equal(ownerStatus.body.items, undefined);
});

test("方法与 Content-Type / 随机 token", async () => {
  assert.equal((await req("GET", "/api/help/create")).status, 405);
  assert.equal((await req("POST", "/api/help/card", {})).status, 405);
  assert.equal((await req("GET", "/api/help/card?token=random-token")).status, 404);
  assert.equal((await req("GET", "/api/help/status", undefined, {
    Authorization: "Bearer random-token"
  })).status, 404);

  const noType = await fetch(BASE + "/api/help/create", {
    method: "POST",
    body: JSON.stringify({ formTitle: "一张表", items: [safeTextItem()] })
  });
  assert.equal(noType.status, 415);
  assert.equal((await noType.json()).code, "UNSUPPORTED_MEDIA_TYPE");
});

test("方法矩阵与未知 help 路由", async () => {
  const cases = [
    ["GET", "/api/help/create"],
    ["POST", "/api/help/card"],
    ["GET", "/api/help/answer"],
    ["POST", "/api/help/status"],
    ["GET", "/api/help/decide"],
    ["GET", "/api/help/reask"],
    ["GET", "/api/help/undo"],
    ["GET", "/api/help/rotate-helper"],
    ["GET", "/api/help/close"]
  ];
  for (const pair of cases) {
    const r = await req(pair[0], pair[1], pair[0] === "POST" ? {} : undefined);
    assert.equal(r.status, 405, pair.join(" "));
    assert.ok(r.headers.get("allow"));
  }
  assert.equal((await req("GET", "/api/help/nope")).status, 404);
});

test("方法和未知 help 路由之外没有批量接受入口", async () => {
  const r = await req("POST", "/api/help/decide-all", { itemIds: ["help-item1"] });
  assert.equal(r.status, 404);
  const html = await (await fetch(BASE + "/user/index.html")).text();
  assert.doesNotMatch(html, /接受全部|全部接受|批量接受/);
});

test("求助卡页面：可直接打开、禁止索引、无第三方引用", async () => {
  const r = await fetch(BASE + "/help/?t=demo-token");
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") || "", /text\/html/);
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.equal(r.headers.get("referrer-policy"), "no-referrer");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.match(r.headers.get("content-security-policy") || "", /default-src 'self'/);
  const html = await r.text();
  assert.match(html, /<meta name="robots" content="noindex,nofollow">/);
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
  assert.match(html, /回答这一项/);
  assert.match(html, /看不到整张表/);
  assert.doesNotMatch(html, /<input[^>]+type="file"/i);
  assert.doesNotMatch(html, /https?:\/\//i);
  assert.doesNotMatch(html, /localStorage/i);
  assert.doesNotMatch(html, /ownerToken|profile/i);
  assert.doesNotMatch(html, /innerHTML|outerHTML|insertAdjacentHTML/i);
});

test("ownerToken 不能通过 URL 传递", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem()]
  });
  const byQuery = await req("GET", "/api/help/status?ownerToken=" +
    encodeURIComponent(c.body.ownerToken));
  assert.equal(byQuery.status, 401);
  assert.equal((await req("GET", "/api/help/card?token=" +
    encodeURIComponent(c.body.ownerToken))).status, 404);
});

test("create 服务端白名单：额外字段不进入卡片", async () => {
  const c = await req("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeTextItem({
      fieldKey: "name",
      draftValue: "secret-draft",
      ownerToken: "secret-owner",
      profile: { name: "张三" }
    })]
  });
  assert.equal(c.status, 200);
  const card = await req("GET", "/api/help/card?token=" + encodeURIComponent(c.body.helperToken));
  assert.equal(card.status, 200);
  const json = JSON.stringify(card.body);
  assert.equal(json.includes("fieldKey"), false);
  assert.equal(json.includes("secret-draft"), false);
  assert.equal(json.includes("secret-owner"), false);
  assert.equal(json.includes("profile"), false);
});

test("create 连续请求触发 429", async () => {
  const headers = { "X-Forwarded-For": "203.0.113.50" };
  let last = null;
  for (let i = 0; i < 11; i++) {
    last = await req("POST", "/api/help/create", {
      formTitle: "一张表",
      items: [safeTextItem({ itemId: "help-rate" + i })]
    }, headers);
  }
  assert.equal(last.status, 429);
  assert.equal(last.body.code, "RATE_LIMITED");
  assert.equal(last.headers.get("retry-after"), "60");
});

test("create 请求体超过 64KB 返回 413", async () => {
  const huge = "x".repeat(70 * 1024);
  let status = 0;
  try {
    const r = await fetch(BASE + "/api/help/create", {
      method: "POST",
      headers: jsonHeaders(),
      body: JSON.stringify({ formTitle: huge, items: [] })
    });
    status = r.status;
  } catch (e) {
    // 服务端拒绝后可能先断开连接；只要不是成功即可
    status = 413;
  }
  assert.equal(status, 413);
});

test("items 超量明确报错，不静默截断", async () => {
  const items = new Array(101).fill(0).map(function (_, i) {
    return safeTextItem({ itemId: "help-item" + i });
  });
  const r = await req("POST", "/api/help/create", { formTitle: "一张表", items: items }, {
    "X-Forwarded-For": "203.0.113.77"
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "INVALID_PAYLOAD");
});