/* ============================================================
   明路 · 原接口回归与根路径测试
   运行：node --test tools/test-server-regression.js
   启动真实 server.js，MINGLU_BASE_PATH 为空。
   ============================================================ */
"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");
const net = require("node:net");

let PORT = 0;
let BASE = "";
let child = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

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

async function jsonRequest(method, pathname, body, headers) {
  const r = await fetch(BASE + pathname, {
    method: method,
    headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, headers: r.headers, body: data };
}

function safeItem() {
  return {
    itemId: "help-item1",
    label: "称呼",
    required: true,
    question: "「称呼」这一项需要填写什么？",
    requirement: "原表没有说明清楚，建议向表单提供方确认。",
    risk: "这一项必填，不能空着。",
    answerType: "text",
    options: [],
    fieldFingerprint: "0123456789abcdef"
  };
}

before(async function () {
  PORT = await getFreePort();
  BASE = "http://127.0.0.1:" + PORT;
  child = spawn(process.execPath, ["server.js"], {
    cwd: path.join(__dirname, ".."),
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      HOST: "127.0.0.1",
      MINGLU_BASE_PATH: "",
      DASHSCOPE_API_KEY: "",
      MINGLU_LOGIN_USER: "minglu",
      MINGLU_LOGIN_PASS: "minglu2026"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", function () {});
  child.stderr.on("data", function () {});
  await waitForServer();
});

after(function () {
  if (child) { child.kill(); }
});

test("健康检查、AI 状态与静态页面", async () => {
  assert.equal((await jsonRequest("GET", "/health")).body.configured, false);
  const info = await jsonRequest("GET", "/api/ai-info");
  assert.equal(info.status, 200);
  assert.equal(info.body.configured, false);

  const page = await fetch(BASE + "/user/index.html");
  assert.equal(page.status, 200);
  assert.equal((await page.text()).includes("deferField"), true);

  const schema = await fetch(BASE + "/data/form.schema.json");
  assert.equal(schema.status, 200);
  assert.equal((await schema.json()).form.title.length > 0, true);
});

test("登录、会话与退出登录回归", async () => {
  const login = await jsonRequest("POST", "/api/login", {
    user: "minglu",
    pass: "minglu2026"
  });
  assert.equal(login.status, 200);
  assert.equal(login.body.loggedIn, true);
  const setCookie = login.headers.get("set-cookie") || "";
  const match = setCookie.match(/ml_session=[^;]+/);
  assert.ok(match);
  const cookie = match[0];

  const me = await jsonRequest("GET", "/api/me", undefined, { Cookie: cookie });
  assert.equal(me.status, 200);
  assert.equal(me.body.loggedIn, true);

  const logout = await jsonRequest("POST", "/api/logout", {}, { Cookie: cookie });
  assert.equal(logout.status, 200);
  const afterLogout = await jsonRequest("GET", "/api/me", undefined, { Cookie: cookie });
  assert.equal(afterLogout.body.loggedIn, false);
});

test("公告与无模型凭据时的原接口不会被 404 截断", async () => {
  assert.equal((await jsonRequest("GET", "/api/announce/public")).status, 200);
  assert.equal((await jsonRequest("GET", "/api/announce")).status, 200);

  const cases = [
    ["/api/explain", { question: "这一项怎么填" }],
    ["/api/asr", { audio: "AAAA" }],
    ["/api/voice-fill", { transcript: "张三" }],
    ["/api/parse-form", { text: "姓名" }],
    ["/api/build-form", { instruction: "做一张表" }]
  ];
  for (const item of cases) {
    const r = await jsonRequest("POST", item[0], item[1]);
    assert.equal(r.status, 503, item[0]);
  }
});

test("根路径部署时 help sharePath 不带 /minglu", async () => {
  const created = await jsonRequest("POST", "/api/help/create", {
    formTitle: "一张表",
    items: [safeItem()]
  });
  assert.equal(created.status, 200);
  assert.match(created.body.sharePath, /^\/help\/\?t=/);

  const card = await jsonRequest("GET", "/api/help/card?token=" +
    encodeURIComponent(created.body.helperToken));
  assert.equal(card.status, 200);
});