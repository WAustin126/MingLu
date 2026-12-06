"use strict";

/*
  三感体验浏览器 E2E：
  - 触觉反馈、字段校验与保存
  - 材料雷达 mock 全流程：确认前不写入、确认后写入、可撤销
  - 摄像头拒绝/永久拒绝/不支持时的降级与“先放着”
  - 刷新后从真实草稿恢复
  使用 Node 内置 WebSocket 直连 Chrome DevTools Protocol，不引入新依赖。
*/

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const MOCK_VALUE = ["110105", "19491231", "002X"].join("");

let server = null;
let serverPort = 0;
let base = "";
let chrome = null;
let chromeWs = "";
let profileDir = "";
let cdp = null;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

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
  return candidates.find((p) => fs.existsSync(p)) || "";
}

function launchChrome() {
  return new Promise((resolve, reject) => {
    const exe = findChrome();
    if (!exe) { return reject(new Error("未找到 Chrome/Edge")); }
    profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "minglu-three-senses-"));
    const child = spawn(exe, [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--remote-debugging-port=0",
      "--user-data-dir=" + profileDir,
      "about:blank"
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let buf = "";
    const timer = setTimeout(() => reject(new Error("Chrome 调试端口启动超时")), 15000);
    child.stderr.on("data", (chunk) => {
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
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) { p.reject(new Error(msg.error.message)); }
        else { p.resolve(msg.result || {}); }
        return;
      }
      const arr = this.listeners.get(msg.method) || [];
      arr.forEach((fn) => fn(msg));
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
        await sleep(180);
      },
      async bringToFront() {
        await cdp.send("Page.bringToFront", {}, session);
        await sleep(120);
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
      async close() {
        try { await cdp.send("Target.closeTarget", { targetId: created.targetId }); } catch (e) { /* ignore */ }
      }
    };
    if (url) { await p.navigate(url); }
    return p;
  }
}

async function dismissGreet(page) {
  for (let i = 0; i < 4; i++) {
    const dismissed = await page.eval("(() => { const d = document.querySelector('dialog.greet-dlg[open]'); if (!d) return false; const b = Array.from(d.querySelectorAll('button')).find(x => x.textContent.indexOf('不需要') >= 0 || x.textContent.indexOf('保持现状') >= 0); if (!b) return false; b.click(); return true; })()");
    if (!dismissed) { break; }
    await sleep(120);
  }
  assert.equal(await page.eval("Boolean(document.querySelector('dialog[open]'))"), false, "入口问候应可显式关闭");
}

async function openFirstPublishedForm(page) {
  const dpVisible = await page.eval("Boolean(document.querySelector('#digitalPath') && !document.querySelector('#digitalPath').hidden)");
  if (dpVisible) {
    await page.click("#dpStart");
    await page.waitFor("!document.querySelector('#formPicker').hidden", 6000);
  }
  await page.waitFor("document.querySelector('.form-card-hit[data-pick=\"0\"]')", 10000);
  await page.click('.form-card-hit[data-pick="0"]');
  await page.waitFor("!document.querySelector('#fillFlow').hidden");
  await page.waitFor("!document.querySelector('#startFill').disabled", 6000);
  await page.click("#startFill");
  await page.waitFor("!document.querySelector('#panel-2').hidden && window.__ml.fields.length > 0");
}

async function prepareIdCardField(page) {
  // 称呼
  await page.input("#answer", "张三");
  await page.click("#nextField");
  await sleep(160);
  // 性别
  await page.eval("document.querySelector('#fieldStage input[type=radio]').click()");
  await page.click("#nextField");
  await sleep(160);
  // 出生日期
  await page.input("#answer", "1990-01-01");
  await page.click("#nextField");
  await page.waitFor("window.__ml.fields[window.__ml.idx].key === 'idNo'", 6000);
}

async function stubHaptics(page) {
  await page.eval("window.__vib = []; Object.defineProperty(navigator, 'vibrate', { configurable: true, value: function (p) { window.__vib.push(p); return true; } });");
}

before(async () => {
  if (!findChrome()) { return; }
  serverPort = await freePort();
  base = "http://127.0.0.1:" + serverPort;
  server = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(serverPort),
      HOST: "127.0.0.1",
      MINGLU_BASE_PATH: "",
      DASHSCOPE_API_KEY: "",
      MINGLU_RADAR_PROVIDER: "mock",
      MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE,
      MINGLU_RADAR_MOCK_SOURCE: "公民身份号码",
      MINGLU_RADAR_MOCK_LOCATION: "材料右上角"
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

test("数字盲道：信息架构、键盘主操作、320 布局与一次性动画", async (t) => {
  if (!cdp) { t.skip("未找到 Chrome/Edge，跳过浏览器场景"); return; }
  const page = await cdp.page(base + "/user/");
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "no-preference" }]
  }, page.session);
  await page.eval("sessionStorage.removeItem('minglu.digitalPath.seen.v1')");
  await page.navigate(base + "/user/");
  await page.waitFor("document.querySelector('#dpTitle')");
  await dismissGreet(page);

  assert.equal(await page.eval("!document.querySelector('#digitalPath').hidden"), true);
  assert.match(await page.eval("document.querySelector('#dpTitle').textContent"), /路已经铺好/);
  assert.equal(await page.eval("document.querySelectorAll('#dpPath .dp-step').length"), 4);
  assert.equal(await page.eval("document.querySelectorAll('#dpPath button').length"), 0);
  assert.equal(await page.eval("document.querySelector('.dp-brand').querySelectorAll('button').length"), 0);
  assert.equal(await page.eval("document.querySelectorAll('#digitalPath h1').length"), 1);

  // 动画只播放一次；结束后保持静态
  await page.waitFor("document.querySelector('#dpPath').getAttribute('data-animated') === 'done'", 6000);
  assert.equal(await page.eval("sessionStorage.getItem('minglu.digitalPath.seen.v1')"), "1");

  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 320, height: 800, deviceScaleFactor: 1, mobile: false
  }, page.session);
  await sleep(250);
  const layout = await page.eval("(() => { const d=document.documentElement; const b=document.querySelector('#dpStart').getBoundingClientRect(); const v=document.querySelector('#dpVoice').getBoundingClientRect(); return {scrollWidth:d.scrollWidth, innerWidth:window.innerWidth, top:Math.round(b.top), w:Math.round(b.width), h:Math.round(b.height), voiceH:Math.round(v.height)}; })()");
  assert.ok(layout.scrollWidth <= layout.innerWidth + 1, "320px 不应横向溢出：" + JSON.stringify(layout));
  assert.ok(layout.top < 800, "320px 首屏应能找到主按钮");
  assert.ok(layout.w >= 44 && layout.h >= 44, "主按钮至少 44×44");
  assert.ok(layout.voiceH >= 44, "语音入口至少 44 高");
  assert.equal(await page.eval("document.querySelector('#dpPath').getAttribute('data-animated')"), "done", "改变视口不能重播动画");

  for (const [w, h] of [[640, 900], [1280, 900], [640, 360]]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: w, height: h, deviceScaleFactor: 1, mobile: false
    }, page.session);
    await sleep(180);
    const sw = await page.eval("document.documentElement.scrollWidth");
    assert.ok(sw <= w + 1, w + "px 不应横向溢出，实际 " + sw);
  }
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width: 320, height: 800, deviceScaleFactor: 1, mobile: false
  }, page.session);
  await sleep(180);

  // 键盘 Enter 触发唯一主操作
  await page.eval("document.querySelector('#dpStart').focus()");
  assert.equal(await page.eval("document.activeElement && document.activeElement.id"), "dpStart");
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyDown", key: "Enter", code: "Enter",
    text: "\r", unmodifiedText: "\r",
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  }, page.session);
  await cdp.send("Input.dispatchKeyEvent", {
    type: "keyUp", key: "Enter", code: "Enter",
    windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13
  }, page.session);
  await page.waitFor("!document.querySelector('#formPicker').hidden", 6000);

  // 再次进入时动画不重播
  await page.navigate(base + "/user/");
  await dismissGreet(page);
  await page.waitFor("document.querySelector('#dpPath').getAttribute('data-animated') === 'done'", 4000);

  // 减少动态：清掉已播放标记后重新进入，仍直接静态显示
  await page.eval("sessionStorage.removeItem('minglu.digitalPath.seen.v1')");
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }]
  }, page.session);
  await page.navigate(base + "/user/");
  await dismissGreet(page);
  await page.waitFor("document.querySelector('#dpPath').getAttribute('data-animated') === 'done'", 4000);
  assert.equal(await page.eval("getComputedStyle(document.querySelector('.dp-spark')).display"), "none");
  await page.close();
});

test("触觉错误/保存 → 材料雷达确认 → 撤销 → 刷新恢复", async (t) => {
  if (!cdp) { t.skip("未找到 Chrome/Edge，跳过浏览器场景"); return; }
  const page = await cdp.page(base + "/user/");
  await page.waitFor("document.querySelector('#title-picker')");
  await dismissGreet(page);
  await stubHaptics(page);

  // 数字盲道唯一主操作：进入原有选表流程
  await page.waitFor("document.querySelector('#digitalPath') && !document.querySelector('#digitalPath').hidden");
  await page.click("#dpStart");
  await page.waitFor("!document.querySelector('#formPicker').hidden");

  // 先用示例表验证“空必填项长震一次”；示例表带 non_empty 校验
  await page.click("#pickerSample");
  await page.waitFor("!document.querySelector('#fillFlow').hidden");
  await page.waitFor("!document.querySelector('#startFill').disabled", 6000);
  await page.click("#startFill");
  await page.waitFor("!document.querySelector('#panel-2').hidden");
  await page.click("#nextField");
  await sleep(150);
  assert.match(await page.eval("document.querySelector('#fieldAlert').textContent"), /不能为空/);
  await page.click("#nextField");
  await sleep(120);
  const longBuzzes = await page.eval("window.__vib.filter(p => Array.isArray(p) && p.length === 1 && p[0] === 220).length");
  assert.equal(longBuzzes, 1, "校验错误短时间重复点击只能长震一次");

  // 换到已发布的表单库表单，继续材料雷达流程
  await page.eval("document.querySelector('#switchForm').click()");
  await page.waitFor("!document.querySelector('#formPicker').hidden");
  await openFirstPublishedForm(page);
  await page.waitFor("window.__ml.source === 'published' && document.querySelector('#radarOpen')", 8000);
  await prepareIdCardField(page);
  assert.equal(await page.eval("window.__ml.answers.name"), "张三");
  const savedBuzzes = await page.eval("window.__vib.filter(p => JSON.stringify(p) === JSON.stringify([18,60,18])).length");
  assert.ok(savedBuzzes >= 1, "答案真正保存后才应有短震两次");

  // 让取景质量稳定通过（相机本身用 Chrome 的假设备）
  await page.eval("MingluRadarCore.metricsFromGrayscale = function () { return { present: true, brightness: 0.6, glare: 0, sharpness: 0.5, stability: 1, coverage: 0.7, centerX: 0, centerY: 0, tilt: 0, edgeDensity: 0.2 }; };");
  await page.click("#radarOpen");
  await page.waitFor("!document.querySelector('#radarStepIntro').hidden");
  await page.waitFor("!document.querySelector('#radarContinue').disabled", 6000);
  await page.click("#radarContinue");
  await page.waitFor("!document.querySelector('#radarStepCandidate').hidden", 20000);

  assert.equal(await page.eval("window.__ml.answers.idNo"), undefined, "候选未确认不能写入正式字段");
  assert.equal(await page.eval("document.querySelector('#radarCandValue').textContent"), MOCK_VALUE);
  assert.equal(await page.eval("document.querySelector('#radarApply').disabled"), false);

  await page.click("#radarApply");
  await page.waitFor("window.__ml.answers.idNo === " + JSON.stringify(MOCK_VALUE), 10000);
  await page.waitFor("!document.querySelector('#radarDialog').open", 5000);
  assert.equal(await page.eval("Boolean(document.querySelector('#radarUndo'))"), true, "写入后应提供撤销");

  await page.click("#radarUndo");
  await page.waitFor("window.__ml.answers.idNo === undefined", 5000);
  assert.equal(await page.eval("document.querySelector('#answer').value"), "", "撤销后恢复写入前的空值");

  // 刷新后应回到数字盲道，并显示“继续上次填写”
  await page.navigate(base + "/user/");
  await page.waitFor("document.querySelector('#dpResume') && !document.querySelector('#dpResume').hidden", 8000);
  assert.match(await page.eval("document.querySelector('#dpResumeText').textContent"), /上次填写的是/);
  await openFirstPublishedForm(page);
  assert.equal(await page.eval("window.__ml.answers.name"), "张三");
  assert.equal(await page.eval("window.__ml.answers.idNo === undefined"), true);
  await page.close();
});

test("摄像头被拒绝时降级为手动填写/先放着，并把非敏感失败原因写进待问项", async (t) => {
  if (!cdp) { t.skip("未找到 Chrome/Edge，跳过浏览器场景"); return; }
  const page = await cdp.page(base + "/user/");
  await page.waitFor("document.querySelector('#title-picker')");
  await page.eval("localStorage.clear();");
  await dismissGreet(page);
  await openFirstPublishedForm(page);
  await page.waitFor("document.querySelector('#radarOpen')", 6000);

  await page.eval("(() => { Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: function () { return Promise.resolve({ state: 'prompt' }); } } }); const md = navigator.mediaDevices || {}; md.getUserMedia = function () { const e = new Error('denied'); e.name = 'NotAllowedError'; return Promise.reject(e); }; if (!navigator.mediaDevices) { Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: md }); } })()");
  await page.click("#radarOpen");
  await page.waitFor("!document.querySelector('#radarContinue').disabled", 6000);
  await page.click("#radarContinue");
  await page.waitFor("!document.querySelector('#radarStepFailure').hidden", 8000);
  assert.match(await page.eval("document.querySelector('#radarFailureTitle').textContent"), /摄像头|权限/);

  await page.click("#radarDefer3");
  await page.waitFor("document.querySelector('#deferChip').textContent.indexOf('待问 1 项') >= 0", 6000);
  await page.waitFor("window.__ml.defer.pendingByKey.name && window.__ml.defer.pendingByKey.name.radarContext", 6000);
  const context = await page.eval("window.__ml.defer.pendingByKey.name.radarContext");
  assert.equal(context.expectedMaterial, "id_card");
  assert.equal(context.failureCode, "CAMERA_DENIED");
  assert.equal(context.attemptStatus, "failed");
  assert.equal(await page.eval("Object.keys(window.__ml.answers).length"), 0, "先放着不能写入正式字段");
  await page.close();
});

test("永久拒绝与不支持摄像头都给出手动填写出口，不形成死路", async (t) => {
  if (!cdp) { t.skip("未找到 Chrome/Edge，跳过浏览器场景"); return; }
  const page = await cdp.page(base + "/user/");
  await page.waitFor("document.querySelector('#title-picker')");
  await page.eval("localStorage.clear();");
  await dismissGreet(page);
  await openFirstPublishedForm(page);
  await page.waitFor("document.querySelector('#radarOpen')", 6000);

  await page.eval("(() => { Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: function () { return Promise.resolve({ state: 'denied' }); } } }); if (navigator.mediaDevices) { navigator.mediaDevices.getUserMedia = function () { const e = new Error('denied'); e.name = 'NotAllowedError'; return Promise.reject(e); }; } })()");
  await page.click("#radarOpen");
  await page.waitFor("!document.querySelector('#radarContinue').disabled", 6000);
  await page.click("#radarContinue");
  await page.waitFor("!document.querySelector('#radarStepFailure').hidden", 6000);
  assert.match(await page.eval("document.querySelector('#radarFailureTitle').textContent"), /不允许|系统/);
  assert.equal(await page.eval("!document.querySelector('#radarManual2').hidden"), true);

  await page.click("#radarManual2");
  await page.waitFor("!document.querySelector('#radarDialog').open");
  assert.equal(await page.eval("document.activeElement && document.activeElement.id"), "answer");

  await page.eval("Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: undefined });");
  await page.click("#radarOpen");
  await page.waitFor("!document.querySelector('#radarContinue').disabled", 6000);
  await page.click("#radarContinue");
  await page.waitFor("!document.querySelector('#radarStepFailure').hidden", 6000);
  assert.match(await page.eval("document.querySelector('#radarFailureText').textContent"), /手动填写|先放着/);
  await page.close();
});