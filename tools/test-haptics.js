"use strict";

const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const modulePath = path.join(__dirname, "..", "public", "shared", "haptics.js");

function fakeStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    _map: map
  };
}

function loadHaptics(options) {
  const opts = options || {};
  const calls = [];
  const listeners = {};
  const doc = {
    hidden: !!opts.hidden,
    addEventListener(name, fn) { listeners[name] = fn; },
    dispatchEvent() { return true; }
  };
  const fakeWindow = {
    navigator: opts.noVibrate ? {} : {
      vibrate(pattern) {
        calls.push(pattern);
        return true;
      }
    },
    localStorage: opts.storage || fakeStorage(),
    document: doc,
    addEventListener(name, fn) { listeners["win:" + name] = fn; },
    CustomEvent: class CustomEvent {
      constructor(name, init) { this.type = name; this.detail = init && init.detail; }
    }
  };
  global.window = fakeWindow;
  delete require.cache[require.resolve(modulePath)];
  const Haptics = require(modulePath);
  return { Haptics, calls, fakeWindow, doc, listeners };
}

const realNow = Date.now;
let clock = 1000000;

beforeEach(() => {
  clock = 1000000;
  Date.now = () => clock;
});

after(() => {
  Date.now = realNow;
  delete global.window;
});

test("七类语义事件都有固定且互不混淆的节奏", () => {
  const { Haptics } = loadHaptics();
  const events = Object.keys(Haptics.EVENTS);
  assert.deepEqual(events.sort(), [
    "ACTION_RECEIVED", "ANSWER_SAVED", "FINAL_SUBMIT_CONFIRMATION",
    "NEW_REPLY_RECEIVED", "RADAR_LOW_CONFIDENCE", "RADAR_TARGET_FOUND",
    "VALIDATION_ERROR"
  ].sort());
  const seen = new Set();
  for (const name of events) {
    const pattern = Haptics.PATTERNS[name];
    assert.ok(Array.isArray(pattern) && pattern.length > 0, name);
    const key = pattern.join(",");
    assert.equal(seen.has(key), false, "节奏不能重复：" + name);
    seen.add(key);
  }
  assert.deepEqual(Haptics.PATTERNS.ANSWER_SAVED, [18, 60, 18]);
  assert.deepEqual(Haptics.PATTERNS.VALIDATION_ERROR, [220]);
  assert.deepEqual(Haptics.PATTERNS.NEW_REPLY_RECEIVED, [15, 50, 15, 50, 15]);
  assert.deepEqual(Haptics.PATTERNS.FINAL_SUBMIT_CONFIRMATION, [180, 80, 45]);
});

test("同一业务事件 ID 去重，重复渲染不会连续震动", () => {
  const { Haptics, calls } = loadHaptics();
  assert.equal(Haptics.emit("ANSWER_SAVED", { id: "save-1" }), true);
  clock += 1000;
  assert.equal(Haptics.emit("ANSWER_SAVED", { id: "save-1" }), false);
  assert.equal(calls.length, 1);
  clock += 5000;
  assert.equal(Haptics.emit("ANSWER_SAVED", { id: "save-1" }), true);
  assert.equal(calls.length, 2);
});

test("校验错误按事件节流，长震不会跟着每个字符触发", () => {
  const { Haptics, calls } = loadHaptics();
  assert.equal(Haptics.emit("VALIDATION_ERROR", { id: "invalid-name-1" }), true);
  clock += 100;
  assert.equal(Haptics.emit("VALIDATION_ERROR", { id: "invalid-name-2" }), false);
  clock += 500;
  assert.equal(Haptics.emit("VALIDATION_ERROR", { id: "invalid-name-3" }), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], [220]);
});

test("页面隐藏、用户关闭或不支持震动时静默降级", () => {
  const hidden = loadHaptics({ hidden: true });
  assert.equal(hidden.Haptics.emit("ANSWER_SAVED", { id: "x" }), false);
  assert.equal(hidden.calls.length, 0);

  const off = loadHaptics();
  off.Haptics.setEnabled(false);
  assert.equal(off.Haptics.isEnabled(), false);
  assert.equal(off.Haptics.emit("ANSWER_SAVED", { id: "x" }), false);
  assert.equal(off.calls.length, 1, "关闭时只应发出停止震动的 0");
  assert.deepEqual(off.calls[0], 0);

  const unsupported = loadHaptics({ noVibrate: true });
  assert.equal(unsupported.Haptics.isSupported(), false);
  assert.equal(unsupported.Haptics.emit("ANSWER_SAVED", { id: "x" }), false);
});

test("关闭偏好写入本地存储，刷新后不会被擅自重新开启", () => {
  const storage = fakeStorage();
  const first = loadHaptics({ storage });
  first.Haptics.setEnabled(false);
  assert.equal(storage.getItem(first.Haptics.STORAGE_KEY), "0");

  const second = loadHaptics({ storage });
  assert.equal(second.Haptics.isEnabled(), false);
  assert.equal(second.Haptics.emit("ANSWER_SAVED", { id: "x" }), false);
});

test("页面隐藏时停止正在进行的震动", () => {
  const { Haptics, calls, listeners, doc } = loadHaptics();
  Haptics.emit("FINAL_SUBMIT_CONFIRMATION", { id: "submit" });
  assert.equal(typeof listeners.visibilitychange, "function");
  doc.hidden = true;
  listeners.visibilitychange();
  assert.equal(calls[calls.length - 1], 0);
});