/* ============================================================
   明路 · 指尖探路 · 统一触觉反馈服务（haptics.js）

   页面只发送语义事件，不直接调用 navigator.vibrate：
   ACTION_RECEIVED / ANSWER_SAVED / VALIDATION_ERROR /
   NEW_REPLY_RECEIVED / FINAL_SUBMIT_CONFIRMATION /
   RADAR_TARGET_FOUND / RADAR_LOW_CONFIDENCE

   本模块统一负责：能力检测、用户偏好、固定节奏、事件 ID 去重、
   节流、页面隐藏时静默，以及不支持时的无声降级。

   振动只是增强信息，不是唯一载体；文字、语音和读屏提示始终保留。
   ============================================================ */
(function (global) {
  "use strict";

  var STORAGE_KEY = "minglu.haptics.enabled.v1";
  var DEDUPE_TTL_MS = 5000;
  var PER_EVENT_GAP_MS = 500;
  var GLOBAL_GAP_MS = 120;
  var MAX_DEDUPE = 100;

  var PATTERNS = {
    ACTION_RECEIVED: [12],
    ANSWER_SAVED: [18, 60, 18],
    VALIDATION_ERROR: [220],
    NEW_REPLY_RECEIVED: [15, 50, 15, 50, 15],
    FINAL_SUBMIT_CONFIRMATION: [180, 80, 45],
    RADAR_TARGET_FOUND: [20, 40, 20],
    RADAR_LOW_CONFIDENCE: [30, 60, 30]
  };

  var EVENT_LABELS = {
    ACTION_RECEIVED: "操作已接收",
    ANSWER_SAVED: "答案已保存",
    VALIDATION_ERROR: "答案不符合规则",
    NEW_REPLY_RECEIVED: "收到新回复",
    FINAL_SUBMIT_CONFIRMATION: "即将最终提交",
    RADAR_TARGET_FOUND: "雷达找到候选",
    RADAR_LOW_CONFIDENCE: "雷达结果不确定"
  };

  function getNavigator() {
    try { return global.navigator || null; } catch (e) { return null; }
  }

  function getDocument() {
    try { return global.document || null; } catch (e) { return null; }
  }

  function storageGet() {
    try {
      var storage = global.localStorage;
      if (!storage) { return null; }
      return storage.getItem(STORAGE_KEY);
    } catch (e) {
      return null;
    }
  }

  function storageSet(value) {
    try {
      var storage = global.localStorage;
      if (!storage) { return false; }
      storage.setItem(STORAGE_KEY, value);
      return true;
    } catch (e) {
      return false;
    }
  }

  function isSupported() {
    var nav = getNavigator();
    return !!(nav && typeof nav.vibrate === "function");
  }

  var enabled = storageGet() !== "0";

  var lastGlobalAt = 0;
  var lastByEvent = {};
  var seen = {};
  var listeners = [];
  var seq = 0;

  function now() {
    return Date.now();
  }

  function pruneSeen(at) {
    var keys = Object.keys(seen);
    if (keys.length <= MAX_DEDUPE) { return; }
    keys.sort(function (a, b) { return seen[a] - seen[b]; });
    while (keys.length > MAX_DEDUPE) {
      delete seen[keys.shift()];
    }
  }

  function notify() {
    var state = { enabled: enabled, supported: isSupported() };
    listeners.slice().forEach(function (fn) {
      try { fn(state); } catch (e) { /* 监听方自己负责 */ }
    });
    var doc = getDocument();
    if (doc && typeof global.CustomEvent === "function") {
      try {
        doc.dispatchEvent(new global.CustomEvent("minglu:haptics-change", { detail: state }));
      } catch (e) { /* 老浏览器忽略 */ }
    }
  }

  function setEnabled(next) {
    enabled = !!next;
    storageSet(enabled ? "1" : "0");
    if (!enabled) { cancel(); }
    notify();
    return enabled;
  }

  function isEnabled() {
    return enabled;
  }

  function cancel() {
    var nav = getNavigator();
    if (nav && typeof nav.vibrate === "function") {
      try { nav.vibrate(0); } catch (e) { /* ignore */ }
    }
  }

  function emit(eventName, options) {
    var opts = options || {};
    var pattern = PATTERNS[eventName];
    if (!pattern) { return false; }
    if (!enabled) { return false; }
    if (!isSupported()) { return false; }

    var doc = getDocument();
    if (doc && doc.hidden) { return false; }

    var at = now();
    var id = opts.id == null ? "" : String(opts.id).slice(0, 120);
    if (id) {
      var seenKey = eventName + "|" + id;
      if (seen[seenKey] && at - seen[seenKey] < DEDUPE_TTL_MS) {
        return false;
      }
      seen[seenKey] = at;
      pruneSeen(at);
    }

    if (at - lastGlobalAt < GLOBAL_GAP_MS) { return false; }
    if (lastByEvent[eventName] && at - lastByEvent[eventName] < PER_EVENT_GAP_MS) {
      return false;
    }

    var nav = getNavigator();
    try {
      nav.vibrate(pattern.slice());
    } catch (e) {
      return false;
    }
    lastGlobalAt = at;
    lastByEvent[eventName] = at;
    return true;
  }

  function subscribe(fn) {
    if (typeof fn !== "function") { return function () {}; }
    listeners.push(fn);
    return function () {
      var index = listeners.indexOf(fn);
      if (index >= 0) { listeners.splice(index, 1); }
    };
  }

  function nextId(prefix) {
    seq += 1;
    return String(prefix || "haptic") + ":" + seq;
  }

  function state() {
    return {
      enabled: enabled,
      supported: isSupported(),
      patterns: PATTERNS,
      labels: EVENT_LABELS
    };
  }

  function resetForTests() {
    enabled = storageGet() !== "0";
    lastGlobalAt = 0;
    lastByEvent = {};
    seen = {};
    seq = 0;
  }

  var doc = getDocument();
  if (doc && typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", function () {
      if (doc.hidden) { cancel(); }
    });
    global.addEventListener("pagehide", cancel);
  }

  var Haptics = {
    EVENTS: {
      ACTION_RECEIVED: "ACTION_RECEIVED",
      ANSWER_SAVED: "ANSWER_SAVED",
      VALIDATION_ERROR: "VALIDATION_ERROR",
      NEW_REPLY_RECEIVED: "NEW_REPLY_RECEIVED",
      FINAL_SUBMIT_CONFIRMATION: "FINAL_SUBMIT_CONFIRMATION",
      RADAR_TARGET_FOUND: "RADAR_TARGET_FOUND",
      RADAR_LOW_CONFIDENCE: "RADAR_LOW_CONFIDENCE"
    },
    PATTERNS: PATTERNS,
    LABELS: EVENT_LABELS,
    STORAGE_KEY: STORAGE_KEY,
    isSupported: isSupported,
    isEnabled: isEnabled,
    setEnabled: setEnabled,
    emit: emit,
    cancel: cancel,
    subscribe: subscribe,
    nextId: nextId,
    state: state,
    resetForTests: resetForTests
  };

  global.MingluHaptics = Haptics;
  if (typeof module === "object" && module.exports) {
    module.exports = Haptics;
  }
})(typeof window !== "undefined" ? window : globalThis);