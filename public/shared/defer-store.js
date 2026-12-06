/* ============================================================
   明路 · 不断表求助 · 浏览器本地存储（defer-store.js）

   只做三件事：
   1. 按 formFingerprint 隔离保存/恢复草稿；
   2. 保存“常用联系人称呼”（本地设置，不是通讯录、不发短信）；
   3. 24 小时过期清理与损坏数据丢弃。

   安全边界（写死在代码里）：
   - 只读写本浏览器同源 localStorage；不发请求、不写页面、不打印日志。
   - ownerToken 只存在草稿的 helpSession 里，供本人恢复；绝不放进分享文本。
   - helperToken 不落盘：saveDraft 前按白名单清洗，出现即丢弃。
   - draftValue / answers 只在本机，不进入求助卡（求助卡投影由 defer-core 负责）。
   - 不与 minglu.profile.v1 混用，也不读取它的内容。
   - localStorage 不可用时全部降级为 null / [] / false，页面可继续在当前会话运行。

   导出：window.MingluDeferStore；Node 下同时 module.exports 便于测试。
   ============================================================ */
(function (global) {
  "use strict";

  var VERSION = 1;
  var DRAFT_PREFIX = "minglu.defer.draft.v1.";
  var CONTACTS_KEY = "minglu.defer.contacts.v1";
  var DAY_MS = 24 * 60 * 60 * 1000;

  var MAX_ANSWERS = 200;
  var MAX_PENDING = 50;
  var MAX_CONTACTS = 20;
  var MAX_OPTIONS = 30;
  var MAX_HISTORY = 12;

  var ITEM_STATES = {
    normal: 1, deferred: 1, sent: 1, replied: 1, confirming: 1,
    accepted: 1, rejected: 1, superseded: 1, expired: 1, closed: 1
  };

  var ITEM_TYPES = {
    text: 1, email: 1, number: 1, tel: 1, date: 1,
    textarea: 1, radio: 1, checkbox: 1
  };

  var EVENTS = {
    DEFER: 1, CREATE_CARD: 1, REPLY_RECEIVED: 1, START_CONFIRM: 1,
    ACCEPT: 1, REJECT: 1, MANUAL_FILL: 1, FIELD_CHANGED: 1,
    EXPIRE: 1, CLOSE: 1, REOPEN: 1
  };

  var TIMESTAMP_KEYS = [
    "createdAt", "deferredAt", "sentAt", "repliedAt", "confirmingAt",
    "acceptedAt", "rejectedAt", "invalidatedAt", "expiredAt",
    "closedAt", "reopenedAt", "updatedAt"
  ];

  /* ---------- 基础工具 ---------- */

  function toStr(value) {
    return value == null ? "" : String(value);
  }

  function clipCp(text, max) {
    var s = toStr(text);
    var out = "";
    var count = 0;
    for (var i = 0; i < s.length && count < max; i++) {
      var code = s.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
        out += s.substr(i, 2);
        i++;
      } else {
        out += s.charAt(i);
      }
      count++;
    }
    return out;
  }

  function cleanString(value, max) {
    return clipCp(toStr(value).replace(/[\u0000-\u001F\u007F]/g, " ").trim(), max);
  }

  function numOrNull(value) {
    if (value === null || value === undefined || value === "") { return null; }
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function intInRange(value, min, max, fallback) {
    var n = numOrNull(value);
    if (n === null) { return fallback; }
    n = Math.floor(n);
    if (n < min) { return min; }
    if (n > max) { return max; }
    return n;
  }

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function clone(value) {
    if (Array.isArray(value)) { return value.map(clone); }
    if (isPlainObject(value)) {
      var out = {};
      Object.keys(value).forEach(function (k) { out[k] = clone(value[k]); });
      return out;
    }
    return value;
  }

  function getStorage() {
    try {
      return global.localStorage || null;
    } catch (e) {
      return null;
    }
  }

  function isStorageAvailable() {
    try {
      var s = getStorage();
      if (!s) { return false; }
      var probe = "minglu.defer.__probe__";
      s.setItem(probe, "1");
      var ok = s.getItem(probe) === "1";
      s.removeItem(probe);
      return ok;
    } catch (e) {
      return false;
    }
  }

  function readRaw(key) {
    var s = getStorage();
    if (!s) { return { present: false, value: null, corrupt: false }; }
    try {
      var raw = s.getItem(key);
      if (raw === null || raw === undefined) {
        return { present: false, value: null, corrupt: false };
      }
      try {
        return { present: true, value: JSON.parse(raw), corrupt: false };
      } catch (e) {
        return { present: true, value: null, corrupt: true };
      }
    } catch (e) {
      return { present: false, value: null, corrupt: false };
    }
  }

  function writeRaw(key, value) {
    var s = getStorage();
    if (!s) { return false; }
    try {
      s.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  function removeRaw(key) {
    var s = getStorage();
    if (!s) { return false; }
    try {
      s.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  function draftKey(formFingerprint) {
    return DRAFT_PREFIX + formFingerprint;
  }

  function validFingerprint(value) {
    var fp = toStr(value).trim();
    return /^[A-Za-z0-9_-]{1,64}$/.test(fp) ? fp : "";
  }

  /* ---------- 值清洗 ---------- */

  function unsafeDataKey(key) {
    var n = toStr(key).toLowerCase().replace(/[^a-z0-9]/g, "");
    if (!n) { return true; }
    if (n === "proto" || n === "prototype" || n === "constructor") { return true; }
    if (n.indexOf("helpertoken") >= 0) { return true; }
    if (n.indexOf("ownertoken") >= 0) { return true; }
    if (n === "token") { return true; }
    return false;
  }

  function cleanValue(value) {
    if (typeof value === "string") { return clipCp(value, 2000); }
    if (typeof value === "number") {
      return Number.isFinite(value) ? value : undefined;
    }
    if (typeof value === "boolean") { return value; }
    if (Array.isArray(value)) {
      var out = [];
      for (var i = 0; i < value.length && out.length < 50; i++) {
        var item = value[i];
        if (typeof item === "string") {
          out.push(clipCp(item, 200));
        } else if (typeof item === "number" && Number.isFinite(item)) {
          out.push(item);
        } else if (typeof item === "boolean") {
          out.push(item);
        }
      }
      return out;
    }
    return undefined;
  }

  function cleanAnswers(raw) {
    var out = {};
    if (!isPlainObject(raw)) { return out; }
    var keys;
    try { keys = Object.keys(raw); } catch (e) { return out; }
    keys.slice(0, MAX_ANSWERS).forEach(function (key) {
      if (unsafeDataKey(key)) { return; }
      var name = cleanString(key, 100);
      if (!name) { return; }
      var value = cleanValue(raw[key]);
      if (value !== undefined) { out[name] = value; }
    });
    return out;
  }

  function cleanOptions(raw) {
    if (!Array.isArray(raw)) { return []; }
    var out = [];
    raw.slice(0, MAX_OPTIONS).forEach(function (opt) {
      var value;
      var label;
      if (opt && typeof opt === "object" && !Array.isArray(opt)) {
        value = cleanString(opt.value != null ? opt.value : opt.label, 60);
        label = cleanString(opt.label != null ? opt.label : opt.value, 60);
      } else {
        value = cleanString(opt, 60);
        label = value;
      }
      if (!value && !label) { return; }
      if (!value) { value = label; }
      if (!label) { label = value; }
      out.push({ value: value, label: label });
    });
    return out;
  }

  function cleanReply(raw) {
    if (!isPlainObject(raw)) { return null; }
    var value = cleanString(raw.value, 500);
    if (!value) { return null; }
    return {
      value: value,
      from: cleanString(raw.from, 40) || "家人",
      at: numOrNull(raw.at) || 0,
      rev: Math.max(1, intInRange(raw.rev, 1, 999999, 1))
    };
  }

  function cleanTimestamps(raw) {
    var out = {};
    if (!isPlainObject(raw)) { return out; }
    TIMESTAMP_KEYS.forEach(function (key) {
      var n = numOrNull(raw[key]);
      if (n !== null) { out[key] = n; }
    });
    return out;
  }

  function cleanHistory(raw) {
    if (!Array.isArray(raw)) { return []; }
    var out = [];
    raw.slice(-MAX_HISTORY).forEach(function (entry) {
      if (!isPlainObject(entry)) { return; }
      var event = cleanString(entry.event, 30);
      if (!EVENTS[event]) { return; }
      out.push({
        event: event,
        at: numOrNull(entry.at) || 0,
        from: cleanString(entry.from, 20),
        to: cleanString(entry.to, 20)
      });
    });
    return out;
  }

  function cleanPendingItem(raw, formFp) {
    if (!isPlainObject(raw)) { return null; }
    var fieldKey = cleanString(raw.fieldKey, 80);
    if (!fieldKey || unsafeDataKey(fieldKey)) { return null; }
    if (raw.formFingerprint && formFp && raw.formFingerprint !== formFp) { return null; }

    var state = cleanString(raw.state, 20);
    if (!ITEM_STATES[state]) { return null; }

    var type = cleanString(raw.type, 20);
    if (!ITEM_TYPES[type]) { type = "text"; }

    var out = {
      id: cleanString(raw.id, 80) || fieldKey,
      fieldKey: fieldKey,
      fieldFingerprint: cleanString(raw.fieldFingerprint, 32),
      formFingerprint: cleanString(raw.formFingerprint, 64) || formFp || "",
      index: intInRange(raw.index, 0, 9999, 0),
      label: cleanString(raw.label, 60) || fieldKey,
      type: type,
      required: !!raw.required,
      help: cleanString(raw.help, 300),
      hint: cleanString(raw.hint, 300),
      options: cleanOptions(raw.options),
      state: state,
      draftValue: null,
      reply: cleanReply(raw.reply),
      replyUpdated: !!raw.replyUpdated,
      postponed: !!raw.postponed,
      undone: !!raw.undone,
      createdAt: numOrNull(raw.createdAt) || 0,
      updatedAt: numOrNull(raw.updatedAt) || 0,
      timestamps: cleanTimestamps(raw.timestamps),
      history: cleanHistory(raw.history),
      lastEvent: cleanString(raw.lastEvent, 30)
    };

    var draft = cleanValue(raw.draftValue);
    if (draft !== undefined) { out.draftValue = draft; }

    if (raw.acceptedRev != null) {
      out.acceptedRev = intInRange(raw.acceptedRev, 1, 999999, 1);
    }
    if (raw.rejectedRev != null) {
      out.rejectedRev = intInRange(raw.rejectedRev, 1, 999999, 1);
    }
    if (raw.invalidReason) {
      out.invalidReason = cleanString(raw.invalidReason, 60);
    }
    if (raw.observedFieldFingerprint) {
      out.observedFieldFingerprint = cleanString(raw.observedFieldFingerprint, 32);
    }
    if (isPlainObject(raw.radarContext)) {
      var rc = raw.radarContext;
      var context = {
        expectedMaterial: cleanString(rc.expectedMaterial, 30),
        valueType: cleanString(rc.valueType, 20),
        ruleSummary: cleanString(rc.ruleSummary, 80),
        failureCode: cleanString(rc.failureCode, 40),
        attemptStatus: cleanString(rc.attemptStatus, 20),
        confidenceLevel: cleanString(rc.confidenceLevel, 12),
        formatValid: !!rc.formatValid,
        materialTypeMatched: !!rc.materialTypeMatched
      };
      if (context.expectedMaterial || context.failureCode || context.attemptStatus) {
        out.radarContext = context;
      }
    }
    return out;
  }

  function cleanPendingItems(raw, formFp) {
    if (!Array.isArray(raw)) { return []; }
    var out = [];
    raw.slice(0, MAX_PENDING).forEach(function (item) {
      var clean = cleanPendingItem(item, formFp);
      if (clean) { out.push(clean); }
    });
    return out;
  }

  function cleanHelpItems(raw) {
    var out = {};
    if (!isPlainObject(raw)) { return out; }
    var keys;
    try { keys = Object.keys(raw); } catch (e) { return out; }
    keys.slice(0, 50).forEach(function (key) {
      if (unsafeDataKey(key)) { return; }
      var name = cleanString(key, 80);
      if (!name) { return; }
      var value = raw[key];
      if (typeof value === "string") {
        out[name] = cleanString(value, 80);
        return;
      }
      if (!isPlainObject(value)) { return; }
      var entry = {};
      ["cardItemId", "itemId", "fieldKey", "fieldFingerprint"].forEach(function (k) {
        if (value[k] != null) { entry[k] = cleanString(value[k], 80); }
      });
      if (value.index != null) { entry.index = intInRange(value.index, 0, 9999, 0); }
      if (Object.keys(entry).length) { out[name] = entry; }
    });
    return out;
  }

  function cleanHelpSession(raw, now, allowExpired) {
    if (!isPlainObject(raw)) { return null; }
    var ownerToken = toStr(raw.ownerToken).trim();
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(ownerToken)) { return null; }

    var expiresAt = numOrNull(raw.expiresAt);
    if (expiresAt === null) { return null; }
    if (!allowExpired && expiresAt <= now) { return null; }
    if (now > 0 && expiresAt > now + DAY_MS) { expiresAt = now + DAY_MS; }

    return {
      cardId: cleanString(raw.cardId, 80),
      ownerToken: ownerToken,
      expiresAt: expiresAt,
      revision: intInRange(raw.revision, 0, 999999, 1),
      items: cleanHelpItems(raw.items)
    };
  }

  function cleanLastApplied(raw) {
    if (!isPlainObject(raw)) { return null; }
    var fieldKey = cleanString(raw.fieldKey, 80);
    var itemId = cleanString(raw.itemId, 80);
    if ((!fieldKey && !itemId) || (fieldKey && unsafeDataKey(fieldKey))) { return null; }
    var out = {
      fieldKey: fieldKey,
      fieldFingerprint: cleanString(raw.fieldFingerprint, 32),
      appliedAt: numOrNull(raw.appliedAt) || 0,
      itemId: itemId,
      previousState: cleanString(raw.previousState, 20),
      replyRevision: intInRange(raw.replyRevision, 0, 999999, 0)
    };
    var previous = cleanValue(raw.previousValue);
    if (previous !== undefined) { out.previousValue = previous; }
    var applied = cleanValue(raw.appliedValue);
    if (applied !== undefined) { out.appliedValue = applied; }
    return out;
  }

  /* ---------- 草稿 ---------- */

  function cleanDraftFields(raw, formFp, options) {
    if (!isPlainObject(raw)) { return null; }
    if (raw.version !== VERSION) { return null; }

    var now = options && Number.isFinite(options.now) ? options.now : 0;
    var allowExpired = !!(options && options.allowExpired);

    var expiresAt = numOrNull(raw.expiresAt);
    if (expiresAt === null) { return null; }
    if (!allowExpired && expiresAt <= now) { return null; }
    if (now > 0 && expiresAt > now + DAY_MS) { expiresAt = now + DAY_MS; }

    var fp = formFp || cleanString(raw.formFingerprint, 64);

    return {
      version: VERSION,
      formFingerprint: fp,
      formTitle: cleanString(raw.formTitle, 80),
      updatedAt: numOrNull(raw.updatedAt) || now,
      expiresAt: expiresAt,
      answers: cleanAnswers(raw.answers),
      currentIndex: intInRange(raw.currentIndex, 0, 10000, 0),
      pendingItems: cleanPendingItems(raw.pendingItems, fp),
      helpSession: cleanHelpSession(raw.helpSession, now, allowExpired),
      lastApplied: cleanLastApplied(raw.lastApplied)
    };
  }

  /**
   * 迁移入口：只认 version 1；未知版本、非对象、坏 JSON 一律返回 null。
   * 未来加 v2 时在这里分支，绝不把未知结构直接塞回存储。
   */
  function migrate(raw) {
    var value = raw;
    if (typeof value === "string") {
      try { value = JSON.parse(value); } catch (e) { return null; }
    }
    if (!isPlainObject(value)) { return null; }
    if (value.version !== VERSION) { return null; }
    return cleanDraftFields(value, cleanString(value.formFingerprint, 64), {
      now: 0,
      allowExpired: true
    });
  }

  function saveDraft(formFingerprint, data, options) {
    var fp = validFingerprint(formFingerprint);
    if (!fp || !isStorageAvailable()) { return null; }

    var now = options && Number.isFinite(options.now) ? options.now : Date.now();
    var src = isPlainObject(data) ? data : {};

    var expiresAt = numOrNull(src.expiresAt);
    if (expiresAt === null || expiresAt <= now) { expiresAt = now + DAY_MS; }
    if (expiresAt > now + DAY_MS) { expiresAt = now + DAY_MS; }

    var raw = {
      version: VERSION,
      formFingerprint: fp,
      formTitle: src.formTitle,
      updatedAt: now,
      expiresAt: expiresAt,
      answers: src.answers,
      currentIndex: src.currentIndex,
      pendingItems: src.pendingItems,
      helpSession: src.helpSession,
      lastApplied: src.lastApplied
    };

    var clean = cleanDraftFields(raw, fp, { now: now, allowExpired: false });
    if (!clean) { return null; }
    if (!writeRaw(draftKey(fp), clean)) { return null; }
    return clean;
  }

  function loadDraft(formFingerprint, options) {
    var fp = validFingerprint(formFingerprint);
    if (!fp || !isStorageAvailable()) { return null; }

    var now = options && Number.isFinite(options.now) ? options.now : Date.now();
    var read = readRaw(draftKey(fp));
    if (!read.present) { return null; }
    if (read.corrupt) { removeRaw(draftKey(fp)); return null; }

    var migrated = migrate(read.value);
    if (!migrated) { removeRaw(draftKey(fp)); return null; }

    if (migrated.formFingerprint !== fp) {
      removeRaw(draftKey(fp));
      return null;
    }
    if (!migrated.expiresAt || migrated.expiresAt <= now) {
      removeRaw(draftKey(fp));
      return null;
    }
    if (migrated.expiresAt > now + DAY_MS) {
      migrated.expiresAt = now + DAY_MS;
    }
    if (migrated.helpSession && migrated.helpSession.expiresAt <= now) {
      migrated.helpSession = null;
    }
    migrated.formFingerprint = fp;

    // 顺手把旧结构里的未知键与 helperToken 从存储中清掉
    try {
      if (JSON.stringify(read.value) !== JSON.stringify(migrated)) {
        writeRaw(draftKey(fp), migrated);
      }
    } catch (e) { /* 清理失败不影响本次读取 */ }

    return migrated;
  }

  function removeDraft(formFingerprint) {
    var fp = validFingerprint(formFingerprint);
    if (!fp || !isStorageAvailable()) { return false; }
    return removeRaw(draftKey(fp));
  }

  function hasAnyDraft() {
    var s = getStorage();
    if (!s) { return false; }
    try {
      for (var i = 0; i < s.length; i++) {
        var key = s.key(i);
        if (key && key.indexOf(DRAFT_PREFIX) === 0) { return true; }
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  /**
   * 数字盲道只读汇总：有多少张草稿、其中有多少条“已回复但本人还没确认”的项。
   * 不新建、不修改草稿；没有存储时返回全零。
   */
  function summarizeDrafts() {
    var s = getStorage();
    var result = { draftCount: 0, pendingReplies: 0, latestTitle: "", latestUpdatedAt: 0 };
    if (!s) { return result; }
    var keys = [];
    try {
      for (var i = 0; i < s.length; i++) {
        var key = s.key(i);
        if (key && key.indexOf(DRAFT_PREFIX) === 0) {
          keys.push(key.slice(DRAFT_PREFIX.length));
        }
      }
    } catch (e) { return result; }
    keys.forEach(function (fp) {
      var draft = loadDraft(fp);
      if (!draft) { return; }
      result.draftCount += 1;
      (draft.pendingItems || []).forEach(function (item) {
        if (item && item.reply && (item.state === "replied" || item.state === "confirming")) {
          result.pendingReplies += 1;
        }
      });
      if ((draft.updatedAt || 0) >= result.latestUpdatedAt) {
        result.latestUpdatedAt = draft.updatedAt || 0;
        result.latestTitle = draft.formTitle || "";
      }
    });
    return result;
  }

  function clearAllDrafts() {
    var s = getStorage();
    if (!s) { return 0; }
    var keys = [];
    try {
      for (var i = 0; i < s.length; i++) {
        var key = s.key(i);
        if (key && key.indexOf(DRAFT_PREFIX) === 0) { keys.push(key); }
      }
    } catch (e) { return 0; }
    var removed = 0;
    keys.forEach(function (key) { if (removeRaw(key)) { removed += 1; } });
    return removed;
  }

  function clearExpiredDrafts(now) {
    var s = getStorage();
    if (!s) { return 0; }
    var at = Number.isFinite(now) ? now : Date.now();
    var keys = [];
    try {
      for (var i = 0; i < s.length; i++) {
        var key = s.key(i);
        if (key && key.indexOf(DRAFT_PREFIX) === 0) { keys.push(key); }
      }
    } catch (e) {
      return 0;
    }

    var removed = 0;
    keys.forEach(function (key) {
      var read = readRaw(key);
      var fp = key.slice(DRAFT_PREFIX.length);
      var dead = false;
      if (!read.present || read.corrupt) {
        dead = true;
      } else {
        var migrated = migrate(read.value);
        if (!migrated || migrated.expiresAt <= at ||
            migrated.formFingerprint !== fp) {
          dead = true;
        }
      }
      if (dead && removeRaw(key)) { removed += 1; }
    });
    return removed;
  }

  /** 本人关闭卡片后立即调用：只删 helpSession，保留填写进度。 */
  function clearHelpSession(formFingerprint) {
    var fp = validFingerprint(formFingerprint);
    if (!fp || !isStorageAvailable()) { return false; }

    var key = draftKey(fp);
    var read = readRaw(key);
    if (!read.present || read.corrupt || !isPlainObject(read.value)) { return false; }

    var raw = read.value;
    var had = (raw.helpSession !== null && raw.helpSession !== undefined) ||
      (raw.helperToken !== null && raw.helperToken !== undefined);
    if (!had) { return false; }

    delete raw.helpSession;
    delete raw.helperToken;
    return writeRaw(key, raw);
  }

  /* ---------- 联系人称呼（本地设置，不是通讯录） ---------- */

  function newContactId() {
    var bytes = null;
    try {
      if (global.crypto && typeof global.crypto.getRandomValues === "function") {
        bytes = new Uint8Array(8);
        global.crypto.getRandomValues(bytes);
      }
    } catch (e) { bytes = null; }

    var tail = "";
    if (bytes) {
      for (var i = 0; i < bytes.length; i++) {
        tail += ("0" + bytes[i].toString(16)).slice(-2);
      }
    } else {
      tail = Date.now().toString(36) + Math.floor(Math.random() * 1e9).toString(36);
    }
    return "c-" + tail.slice(0, 24);
  }

  function cleanContact(raw, now, existing, options) {
    if (!isPlainObject(raw)) { return null; }
    var opts = options || {};
    var displayName = cleanString(raw.displayName, 40);
    if (!displayName) { return null; }

    var contactId = cleanString(raw.contactId, 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(contactId)) {
      if (!opts.generateId) { return null; }
      contactId = newContactId();
    }

    var createdAt = numOrNull(raw.createdAt);
    var updatedAt = numOrNull(raw.updatedAt);

    return {
      contactId: contactId,
      displayName: displayName,
      roleLabel: cleanString(raw.roleLabel, 40),
      isDefault: !!raw.isDefault,
      createdAt: (existing && existing.createdAt != null)
        ? existing.createdAt
        : (createdAt === null ? now : createdAt),
      updatedAt: opts.touch
        ? now
        : ((existing && existing.updatedAt != null) ? existing.updatedAt
          : (updatedAt === null ? now : updatedAt))
    };
  }

  function cleanContacts(raw, now) {
    if (!Array.isArray(raw)) { return []; }
    var seen = {};
    var out = [];
    raw.slice(0, MAX_CONTACTS).forEach(function (item) {
      var contact = cleanContact(item, now, null, { generateId: false, touch: false });
      if (!contact || seen[contact.contactId]) { return; }
      seen[contact.contactId] = 1;
      out.push(contact);
    });

    // 只保留一个默认联系人；允许没有默认（用户可主动解除）
    var defaultSeen = false;
    out.forEach(function (contact) {
      if (!contact.isDefault) { return; }
      if (defaultSeen) { contact.isDefault = false; }
      else { defaultSeen = true; }
    });
    return out;
  }

  function readContacts() {
    var s = getStorage();
    if (!s) { return []; }
    var read = readRaw(CONTACTS_KEY);
    if (!read.present) { return []; }
    if (read.corrupt || !isPlainObject(read.value) || read.value.version !== VERSION) {
      removeRaw(CONTACTS_KEY);
      return [];
    }
    return cleanContacts(read.value.items, Date.now());
  }

  function writeContacts(items) {
    return writeRaw(CONTACTS_KEY, { version: VERSION, items: items });
  }

  function listContacts() {
    var items = readContacts().map(clone);
    items.sort(function (a, b) {
      if (a.isDefault !== b.isDefault) { return a.isDefault ? -1 : 1; }
      if (b.updatedAt !== a.updatedAt) { return b.updatedAt - a.updatedAt; }
      return String(a.displayName).localeCompare(String(b.displayName), "zh-CN");
    });
    return items;
  }

  function saveContact(contact) {
    if (!isStorageAvailable()) { return null; }
    var now = Date.now();
    var items = readContacts();
    var incomingId = cleanString(contact && contact.contactId, 64);
    var existing = null;
    items.forEach(function (item) {
      if (incomingId && item.contactId === incomingId) { existing = item; }
    });

    var clean = cleanContact(contact, now, existing, { generateId: true, touch: true });
    if (!clean) { return null; }

    if (!existing && items.length >= MAX_CONTACTS) { return null; }

    if (clean.isDefault) {
      items.forEach(function (item) { item.isDefault = false; });
    }
    if (!items.length) { clean.isDefault = true; }

    if (existing) {
      for (var i = 0; i < items.length; i++) {
        if (items[i].contactId === existing.contactId) {
          items[i] = clean;
          break;
        }
      }
    } else {
      items.push(clean);
    }

    if (!writeContacts(items)) { return null; }
    return clone(clean);
  }

  function removeContact(contactId) {
    if (!isStorageAvailable()) { return false; }
    var id = cleanString(contactId, 64);
    if (!id) { return false; }
    var items = readContacts();
    var removed = null;
    items = items.filter(function (item) {
      if (item.contactId === id) { removed = item; return false; }
      return true;
    });
    if (!removed) { return false; }

    if (removed.isDefault && items.length) {
      items[0].isDefault = true;
      items[0].updatedAt = Date.now();
    }
    return writeContacts(items);
  }

  function setDefaultContact(contactId) {
    if (!isStorageAvailable()) { return false; }
    var id = cleanString(contactId, 64);
    if (!id) { return false; }
    var items = readContacts();
    var found = false;
    items.forEach(function (item) {
      item.isDefault = item.contactId === id;
      if (item.isDefault) { found = true; item.updatedAt = Date.now(); }
    });
    if (!found) { return false; }
    return writeContacts(items);
  }

  function clearDefaultContact() {
    if (!isStorageAvailable()) { return false; }
    var items = readContacts();
    var changed = false;
    items.forEach(function (item) {
      if (!item.isDefault) { return; }
      item.isDefault = false;
      item.updatedAt = Date.now();
      changed = true;
    });
    if (!changed) { return false; }
    return writeContacts(items);
  }

  /* ---------- 导出 ---------- */

  var Store = {
    VERSION: VERSION,
    DRAFT_PREFIX: DRAFT_PREFIX,
    CONTACTS_KEY: CONTACTS_KEY,
    DAY_MS: DAY_MS,

    loadDraft: loadDraft,
    saveDraft: saveDraft,
    removeDraft: removeDraft,
    hasAnyDraft: hasAnyDraft,
    summarizeDrafts: summarizeDrafts,
    clearAllDrafts: clearAllDrafts,
    clearExpiredDrafts: clearExpiredDrafts,
    clearHelpSession: clearHelpSession,

    listContacts: listContacts,
    saveContact: saveContact,
    removeContact: removeContact,
    setDefaultContact: setDefaultContact,
    clearDefaultContact: clearDefaultContact,

    migrate: migrate,
    isStorageAvailable: isStorageAvailable
  };

  Object.defineProperty(Store, "storageAvailable", {
    enumerable: true,
    get: function () { return isStorageAvailable(); }
  });

  global.MingluDeferStore = Store;
  if (typeof module === "object" && module.exports) {
    module.exports = Store;
  }
})(typeof window !== "undefined" ? window : globalThis);