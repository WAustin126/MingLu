"use strict";

/*
  浏览器端 E2E：个人端生成求助卡、联系人部分回答、个人端逐项确认。
  使用 Node 内置 WebSocket 直连 Chrome DevTools Protocol，避免引入 Playwright/Puppeteer 依赖。
  没有安装 Chrome 的环境会明确跳过浏览器场景，其余 unit/API 测试仍会运行。
*/

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
let server = null;
let serverPort = 0;
let base = "";
let chrome = null;
let chromeWs = "";
let profileDir = "";
let cdp = null;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer() {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    try {
      const r = await fetch(base + "/health");
      if (r.ok) { return; }
    } catch (e) { /* waiting */ }
    await sleep(100);
  }
  throw new Error("server did not start");
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  ].filter(Boolean);
  return candidates.find(p => fs.existsSync(p)) || "";
}

function launchChrome() {
  return new Promise((resolve, reject) => {
    const exe = findChrome();
    if (!exe) { return reject(new Error("未找到 Chrome/Edge")); }
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "minglu-e2e-"));
    const child = spawn(exe, [
      "--headless=new", "--no-sandbox", "--disable-gpu",
      "--remote-debugging-port=0", "--user-data-dir=" + profileDir,
      "about:blank"
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome 调试端口启动超时")), 15000);
    child.stderr.on("data", chunk => {
      buf += String(chunk);
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ child, ws: m[1] });
      }
    });
    child.once("error", reject);
  });
}

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.ready = new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve);
      ws.addEventListener("error", reject);
    });
    ws.addEventListener("message", event => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) { p.reject(new Error(msg.error.message)); }
        else { p.resolve(msg.result || {}); }
        return;
      }
      const arr = this.listeners.get(msg.method) || [];
      arr.forEach(fn => fn(msg));
    });
  }

  async send(method, params, sessionId) {
    await this.ready;
    const id = this.nextId++;
    const payload = { id, method, params: params || {} };
    if (sessionId) { payload.sessionId = sessionId; }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) { this.listeners.set(method, []); }
    this.listeners.get(method).push(fn);
  }

  async page(url) {
    const created = await this.send("Target.createTarget", { url: "about:blank" });
    const attached = await this.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
    const session = attached.sessionId;
    await this.send("Page.enable", {}, session);
    await this.send("Runtime.enable", {}, session);
    await this.send("Network.enable", {}, session);
    const p = {
      session,
      targetId: created.targetId,
      async eval(expression) {
        const r = await cdp.send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true
        }, session);
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.text || "browser eval failed");
        }
        return r.result ? r.result.value : undefined;
      },
      async navigate(target) {
        await cdp.send("Page.navigate", { url: target }, session);
        await p.waitFor("document.readyState === 'complete'", 15000);
        await sleep(150);
      },
      async bringToFront() {
        await cdp.send("Page.bringToFront", {}, session);
        await sleep(150);
      },
      async waitFor(expression, timeout) {
        const end = Date.now() + (timeout || 10000);
        while (Date.now() < end) {
          if (await p.eval("Boolean(" + expression + ")")) { return true; }
          await sleep(80);
        }
        throw new Error("等待超时：" + expression);
      },
      async click(selector) {
        const ok = await p.eval("(() => { const e = document.querySelector(" + JSON.stringify(selector) + "); if (!e) return false; e.click(); return true; })()");
        assert.equal(ok, true, "找不到可点击元素：" + selector);
      },
      async input(selector, value) {
        const ok = await p.eval("(() => { const e = document.querySelector(" + JSON.stringify(selector) + "); if (!e) return false; e.value = " + JSON.stringify(value) + "; e.dispatchEvent(new Event('input', {bubbles:true})); e.dispatchEvent(new Event('change', {bubbles:true})); return true; })()");
        assert.equal(ok, true, "找不到输入元素：" + selector);
      },
      on(method, fn) {
        cdp.on(method, msg => {
          if (!msg.sessionId || msg.sessionId === session) { fn(msg); }
        });
      },
      async close() {
        try { await cdp.send("Target.closeTarget", { targetId: created.targetId }); } catch (e) { /* ignore */ }
      }
    };
    if (url) { await p.navigate(url); }
    return p;
  }
}

before(async () => {
  if (!findChrome()) { return; }
  serverPort = await freePort();
  base = "http://127.0.0.1:" + serverPort;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(serverPort), HOST: "127.0.0.1",
      MINGLU_BASE_PATH: "", DASHSCOPE_API_KEY: "",
      MINGLU_LOGIN_USER: "minglu", MINGLU_LOGIN_PASS: "minglu2026"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  server.stdout.on("data", () => {});
  server.stderr.on("data", () => {});
  await waitForServer();
  const launched = await launchChrome();
  chrome = launched.child;
  chromeWs = launched.ws;
  cdp = new CDP(new WebSocket(chromeWs));
  await cdp.ready;
});

after(async () => {
  if (cdp) { try { await cdp.send("Browser.close"); } catch (e) { /* ignore */ } }
  if (chrome) { try { chrome.kill(); } catch (e) { /* ignore */ } }
  if (server) { try { server.kill(); } catch (e) { /* ignore */ } }
  if (profileDir) { try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
});

test("场景 A+B：个人端生成、helper 部分回答、逐项确认", async () => {
  const user = await cdp.page(base + "/user/");
  const createBodies = [];
  user.on("Network.requestWillBeSent", msg => {
    if (msg.params && msg.params.request && /\/api\/help\/create$/.test(msg.params.request.url)) {
      createBodies.push(msg.params.request.postData || "");
    }
  });
await user.waitFor("document.querySelector('#pickerSample')");
  // 入口语音问候会主动弹窗；测试显式选择“不需要”，不跳过核心流程。
  for (let i = 0; i < 4; i++) {
    const dismissed = await user.eval("(() => { const d = document.querySelector('dialog.greet-dlg[open]'); if (!d) return false; const b = Array.from(d.querySelectorAll('button')).find(x => x.textContent.indexOf('不需要') >= 0 || x.textContent.indexOf('保持现状') >= 0); if (!b) return false; b.click(); return true; })()");
    if (!dismissed) { break; }
    await sleep(120);
  }
  assert.equal(await user.eval("Boolean(document.querySelector('dialog[open]'))"), false, "入口问候应可显式关闭");

  await user.click("#pickerSample");
  await user.waitFor("!document.querySelector('#fillFlow').hidden");
  await user.click("#startFill");
  await user.waitFor("!document.querySelector('#panel-2').hidden");
  const idx0 = await user.eval("window.__ml.idx");
  await user.click("#nextField");
  await sleep(150);
  assert.equal(await user.eval("window.__ml.idx"), idx0, "空必填项不能直接下一项");
  assert.match(await user.eval("document.querySelector('#fieldAlert').textContent"), /不能为空|还没有填写/);

  for (let i = 0; i < 3; i++) {
    await user.click("#deferField");
    await sleep(180);
  }
  assert.match(await user.eval("document.querySelector('#deferChip').textContent"), /待问 3 项/);

  await user.click("#deferChip");
  await user.waitFor("!document.querySelector('#deferPanel').hidden");
  await user.click("#deferAskAll");
  await user.waitFor("!document.querySelector('#deferCreateConfirm').hidden");
  await user.click("#deferCreateBtn");
  await user.waitFor("!document.querySelector('#deferSharePanel').hidden", 15000);

  assert.equal(createBodies.length, 1, "应只发出一次 create 请求");
  const createBody = JSON.parse(createBodies[0]);
  const createText = JSON.stringify(createBody);
  assert.equal(Array.isArray(createBody.items), true);
  assert.equal(createBody.items.length, 3);
  for (const banned of ["answers", "profile", "draftValue", "ownerToken", "helperToken", "data:image"]) {
    assert.equal(createText.includes(banned), false, "create 请求不得包含 " + banned);
  }

  await user.eval("window.__copied = ''; Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: function (t) { window.__copied = t; return Promise.resolve(); } } });");
  await user.click("#deferCopyBtn");
  await user.waitFor("typeof window.__copied === 'string' && window.__copied.indexOf('http') === 0");
  const helperUrl = await user.eval("window.__copied");
  assert.match(helperUrl, /\/help\/\?t=/);
  assert.equal(helperUrl.includes("ownerToken"), false);

  const helper = await cdp.page(helperUrl);
  await helper.waitFor("document.querySelectorAll('#helpItems .help-item').length === 3");
  const setAnswer = async (index, value) => {
    await helper.eval("(() => { const item = document.querySelectorAll('#helpItems .help-item')[" + index + "]; const input = item.querySelector('input,textarea'); if (!input) return false; input.value = " + JSON.stringify(value) + "; input.dispatchEvent(new Event('input', {bubbles:true})); input.dispatchEvent(new Event('change', {bubbles:true})); return true; })()");
    await helper.eval("document.querySelectorAll('#helpItems .help-item')[" + index + "].querySelector('.help-item-actions button').click()");
  };
  await setAnswer(0, "张阿姨");
  await helper.waitFor("document.querySelectorAll('#helpItems .help-item')[0].querySelector('.help-item-status').textContent.indexOf('已发回') >= 0");
  await helper.eval("document.querySelectorAll('#helpItems .help-item')[2].querySelector('input[type=radio]').click()");
  await helper.eval("document.querySelectorAll('#helpItems .help-item')[2].querySelector('.help-item-actions button').click()");
  await helper.waitFor("document.querySelectorAll('#helpItems .help-item')[2].querySelector('.help-item-status').textContent.indexOf('已发回') >= 0");

  await user.bringToFront();
  await user.waitFor("document.querySelector('#deferCardStatus').textContent.indexOf('已答 2/3') >= 0", 12000);
  assert.equal(await user.eval("Object.keys(window.__ml.answers || {}).length"), 0, "未确认前 state.answers 不应变化");

  const answerTexts = await user.eval("Array.from(document.querySelectorAll('#deferConfirmQueue button')).map(b => b.textContent)");
  assert.ok(answerTexts.some(t => t.indexOf("填进去") >= 0));
  await user.eval("Array.from(document.querySelectorAll('#deferConfirmQueue button')).find(b => b.textContent.indexOf('填进去') >= 0).click()");
  await user.waitFor("Object.keys(window.__ml.answers || {}).length === 1", 10000);
  await sleep(250);
  const afterAccept = await user.eval("({ count: Object.keys(window.__ml.answers || {}).length, pending: Object.values(window.__ml.defer.pendingByKey || {}).map(x => x.state) })");
  assert.equal(afterAccept.count, 1, "只写入本人接受的第 1 项");
  assert.ok(afterAccept.pending.includes("replied"), "第 3 项仍应为待确认");

  await user.eval("Array.from(document.querySelectorAll('#deferConfirmQueue button')).find(b => b.textContent.indexOf('这不是我要的') >= 0).click()");
  await sleep(400);
  const afterReject = await user.eval("({ count: Object.keys(window.__ml.answers || {}).length, rejected: Object.values(window.__ml.defer.pendingByKey || {}).some(x => x.state === 'rejected') })");
  assert.equal(afterReject.count, 1, "拒绝第 3 项不应写入答案");
  assert.equal(afterReject.rejected, true, "第 3 项应记为拒绝");

  await helper.close();
  await user.close();
});

test("场景 C：旧 revision 冲突后才能重新确认", async () => {
  const created = await fetch(base + "/api/help/create", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      formTitle: "revision 测试表",
      items: [{
        itemId: "help-revision", label: "称呼", required: true,
        question: "怎么称呼？", requirement: "原表没有更多说明。", risk: "必填。",
        answerType: "text", options: [], fieldFingerprint: "0123456789abcdef"
      }]
    })
  }).then(r => r.json());
  const answer = async (expected) => fetch(base + "/api/help/answer", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      helperToken: created.helperToken, itemId: "help-revision",
      answer: "新答案", sourceLabel: "家人", expectedRevision: expected
    })
  });
  assert.equal((await answer(0)).status, 200);
  assert.equal((await answer(1)).status, 200);
  const stale = await fetch(base + "/api/help/decide", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + created.ownerToken },
    body: JSON.stringify({ itemId: "help-revision", decision: "accepted", expectedReplyRevision: 1 })
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "REVISION_CONFLICT");
  const fresh = await fetch(base + "/api/help/decide", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + created.ownerToken },
    body: JSON.stringify({ itemId: "help-revision", decision: "accepted", expectedReplyRevision: 2 })
  });
  assert.equal(fresh.status, 200);
});

test("场景 D：撤销后恢复待确认，旧回复不能覆盖本人决定", async () => {
  const created = await fetch(base + "/api/help/create", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      formTitle: "撤销测试表",
      items: [{
        itemId: "help-undo", label: "称呼", required: true,
        question: "怎么称呼？", requirement: "原表没有更多说明。", risk: "必填。",
        answerType: "text", options: [], fieldFingerprint: "0123456789abcdef"
      }]
    })
  }).then(r => r.json());
  const answer = async (value, rev) => fetch(base + "/api/help/answer", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      helperToken: created.helperToken, itemId: "help-undo",
      answer: value, sourceLabel: "家人", expectedRevision: rev
    })
  });
  assert.equal((await answer("旧回复", 0)).status, 200);
  const accept = await fetch(base + "/api/help/decide", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + created.ownerToken },
    body: JSON.stringify({ itemId: "help-undo", decision: "accepted", expectedReplyRevision: 1 })
  });
  assert.equal(accept.status, 200);
  const undo = await fetch(base + "/api/help/undo", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + created.ownerToken },
    body: JSON.stringify({ itemId: "help-undo", expectedReplyRevision: 1 })
  });
  assert.equal(undo.status, 200);
  assert.equal((await undo.json()).items[0].ownerDecision, "pending");
  assert.equal((await answer("旧回复", 1)).status, 200);
  const acceptAgain = await fetch(base + "/api/help/decide", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + created.ownerToken },
    body: JSON.stringify({ itemId: "help-undo", decision: "accepted", expectedReplyRevision: 2 })
  });
  assert.equal(acceptAgain.status, 200);
});

test("场景 E：服务重启后旧 token 失效，本地草稿测试由 defer-store 覆盖", async () => {
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: "127.0.0.1", MINGLU_BASE_PATH: "", DASHSCOPE_API_KEY: ""
  });
  let proc = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  const wait = async () => {
    const end = Date.now() + 10000;
    while (Date.now() < end) {
      try { if ((await fetch(origin + "/health")).ok) { return; } } catch (e) { /* wait */ }
      await sleep(100);
    }
    throw new Error("restart server did not start");
  };
  try {
    await wait();
    const created = await fetch(origin + "/api/help/create", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        formTitle: "重启测试表",
        items: [{
          itemId: "help-restart", label: "称呼", required: true,
          question: "怎么称呼？", requirement: "原表没有更多说明。", risk: "必填。",
          answerType: "text", options: [], fieldFingerprint: "0123456789abcdef"
        }]
      })
    }).then(r => r.json());
    proc.kill();
    await sleep(300);
    proc = spawn(process.execPath, ["server.js"], { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
    await wait();
    const status = await fetch(origin + "/api/help/status", {
      headers: { Authorization: "Bearer " + created.ownerToken }
    });
    assert.equal(status.status, 404);
  } finally {
    try { proc.kill(); } catch (e) { /* ignore */ }
  }
});
