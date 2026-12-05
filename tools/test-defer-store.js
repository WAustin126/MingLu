/* ============================================================
   明路 · 不断表求助 · defer-store 单元测试
   运行：node --test tools/test-defer-store.js
   ============================================================ */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");

const Defer = require("../public/shared/defer-core.js");
const Store = require("../public/shared/defer-store.js");

/* 测试用虚构号码：运行时拼接，避免在仓库里出现完整号码 */
const PHONE = "1" + "38" + "0013" + "8000";

/* ---------- 假 localStorage ---------- */

function installStorage() {
  const map = new Map();
  const storage = {
    fail: false,
    get length() {
      if (this.fail) { throw new Error("storage blocked"); }
      return map.size;
    },
    key(i) {
      if (this.fail) { throw new Error("storage blocked"); }
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(key) {
      if (this.fail) { throw new Error("storage blocked"); }
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (this.fail) { throw new Error("storage blocked"); }
      map.set(String(key), String(value));
    },
    removeItem(key) {
      if (this.fail) { throw new Error("storage blocked"); }
      map.delete(key);
    },
    clear() { map.clear(); },
    _map: map
  };
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: storage
  });
  return storage;
}

function makeSchema(title, fields) {
  return {
    form: { id: "form-1", title: title },
    fields: fields
  };
}

function field(over) {
  return Object.assign({
    key: "name",
    label: "姓名",
    type: "text",
    required: true,
    help: "与证件保持一致",
    options: [],
    validation: [{ rule: "non_empty", message: "姓名不能为空。" }]
  }, over || {});
}

const NOW = 1700000000000;

/* ---------- 1. 正常保存与恢复 ---------- */

test("草稿：保存后能原样恢复，键名按 formFingerprint 隔离", () => {
  const storage = installStorage();
  const schema = makeSchema("高龄津贴申请表", [field()]);
  const fp = Defer.formFingerprint(schema);

  const item = Defer.createDeferredItem({
    field: field({ label: "申请人姓名" }),
    schema,
    index: 2,
    draftValue: "张",
    now: NOW
  });
  item.state = "sent";

  const saved = Store.saveDraft(fp, {
    formTitle: "高龄津贴申请表",
    answers: { name: "张三", age: 0, services: ["a", "b"] },
    currentIndex: 3,
    pendingItems: [item],
    helpSession: {
      cardId: "card-1",
      ownerToken: "a".repeat(64),
      expiresAt: NOW + 60 * 60 * 1000,
      revision: 7,
      items: { [item.id]: { cardItemId: "help-1" } }
    },
    lastApplied: {
      fieldKey: "name",
      fieldFingerprint: item.fieldFingerprint,
      previousValue: "",
      previousState: "replied",
      replyRevision: 3,
      appliedValue: "张三",
      appliedAt: NOW
    }
  }, { now: NOW });

  assert.equal(saved.version, 1);
  assert.equal(saved.formFingerprint, fp);
  assert.equal(saved.formTitle, "高龄津贴申请表");
  assert.equal(saved.updatedAt, NOW);
  assert.equal(saved.expiresAt, NOW + Store.DAY_MS);
  assert.deepEqual(saved.answers, { name: "张三", age: 0, services: ["a", "b"] });
  assert.equal(saved.currentIndex, 3);
  assert.equal(saved.pendingItems.length, 1);
  assert.equal(saved.pendingItems[0].fieldKey, "name");
  assert.equal(saved.pendingItems[0].draftValue, "张");
  assert.equal(saved.helpSession.ownerToken, "a".repeat(64));
  assert.equal(saved.helpSession.revision, 7);
  assert.deepEqual(saved.helpSession.items[item.id], { cardItemId: "help-1" });
  assert.equal(saved.lastApplied.appliedValue, "张三");
  assert.equal(saved.lastApplied.previousState, "replied");
  assert.equal(saved.lastApplied.replyRevision, 3);

  const key = Store.DRAFT_PREFIX + fp;
  assert.equal(storage._map.has(key), true);

  const loaded = Store.loadDraft(fp, { now: NOW + 1000 });
  assert.deepEqual(loaded.answers, saved.answers);
  assert.equal(loaded.currentIndex, 3);
  assert.equal(loaded.pendingItems[0].state, "sent");
  assert.equal(loaded.helpSession.cardId, "card-1");
  assert.equal(loaded.helpSession.ownerToken, "a".repeat(64));
  assert.equal(loaded.lastApplied.fieldKey, "name");
});

/* ---------- 2. localStorage 抛异常时降级 ---------- */

test("存储：localStorage 抛异常时 storageAvailable 为 false，所有操作安全降级", () => {
  const storage = installStorage();
  const fp = Defer.formFingerprint(makeSchema("表", [field()]));

  storage.fail = true;
  assert.equal(Store.storageAvailable, false);
  assert.equal(Store.loadDraft(fp), null);
  assert.equal(Store.saveDraft(fp, { answers: { name: "张三" } }), null);
  assert.equal(Store.removeDraft(fp), false);
  assert.equal(Store.clearExpiredDrafts(NOW), 0);
  assert.deepEqual(Store.listContacts(), []);
  assert.equal(Store.saveContact({ displayName: "女儿" }), null);
  assert.equal(Store.removeContact("c1"), false);
  assert.equal(Store.setDefaultContact("c1"), false);
  assert.equal(Store.clearHelpSession(fp), false);

  storage.fail = false;
  assert.equal(Store.storageAvailable, true);
  assert.equal(Store.saveDraft(fp, { answers: { name: "张三" } }, { now: NOW }).answers.name, "张三");
});

/* ---------- 3. 过期清理 ---------- */

test("过期：读取过期草稿会删除，clearExpiredDrafts 只清过期项", () => {
  const storage = installStorage();
  const fp1 = Defer.formFingerprint(makeSchema("表一", [field()]));
  const fp2 = Defer.formFingerprint(makeSchema("表二", [field({ key: "phone", label: "手机号" })]));

  const base = {
    version: 1,
    formTitle: "表",
    updatedAt: NOW - 1000,
    answers: { name: "张三" },
    currentIndex: 0,
    pendingItems: []
  };

  storage.setItem(Store.DRAFT_PREFIX + fp1, JSON.stringify(Object.assign({}, base, {
    formFingerprint: fp1,
    expiresAt: NOW - 1
  })));
  storage.setItem(Store.DRAFT_PREFIX + fp2, JSON.stringify(Object.assign({}, base, {
    formFingerprint: fp2,
    expiresAt: NOW + 1000
  })));

  assert.equal(Store.loadDraft(fp1, { now: NOW }), null);
  assert.equal(storage._map.has(Store.DRAFT_PREFIX + fp1), false);

  // 再种一次过期项，验证批量清理
  storage.setItem(Store.DRAFT_PREFIX + fp1, JSON.stringify(Object.assign({}, base, {
    formFingerprint: fp1,
    expiresAt: NOW - 1
  })));

  assert.equal(Store.clearExpiredDrafts(NOW), 1);
  assert.equal(storage._map.has(Store.DRAFT_PREFIX + fp1), false);
  assert.equal(storage._map.has(Store.DRAFT_PREFIX + fp2), true);

  // 默认有效期 24 小时
  const fresh = Store.saveDraft(fp1, { answers: {} }, { now: NOW });
  assert.equal(fresh.expiresAt, NOW + Store.DAY_MS);
  assert.equal(Store.clearExpiredDrafts(NOW + 500), 0);
});

test("过期：helpSession 过期只丢求助会话，填写进度仍保留", () => {
  const storage = installStorage();
  const fp = Defer.formFingerprint(makeSchema("表", [field()]));

  storage.setItem(Store.DRAFT_PREFIX + fp, JSON.stringify({
    version: 1,
    formFingerprint: fp,
    formTitle: "表",
    updatedAt: NOW,
    expiresAt: NOW + Store.DAY_MS,
    answers: { name: "张三" },
    currentIndex: 1,
    pendingItems: [],
    helpSession: {
      cardId: "card-1",
      ownerToken: "b".repeat(64),
      expiresAt: NOW - 1,
      items: {}
    }
  }));

  const loaded = Store.loadDraft(fp, { now: NOW });
  assert.equal(loaded.helpSession, null);
  assert.equal(loaded.answers.name, "张三");
  assert.equal(loaded.currentIndex, 1);
});

/* ---------- 4. 损坏 JSON 与未知版本 ---------- */

test("损坏：坏 JSON、非对象、未知版本一律丢弃并移除键", () => {
  const storage = installStorage();
  const fp = Defer.formFingerprint(makeSchema("表", [field()]));
  const key = Store.DRAFT_PREFIX + fp;

  storage.setItem(key, "{not-json");
  assert.equal(Store.loadDraft(fp, { now: NOW }), null);
  assert.equal(storage._map.has(key), false);

  storage.setItem(key, JSON.stringify([1, 2, 3]));
  assert.equal(Store.loadDraft(fp, { now: NOW }), null);
  assert.equal(storage._map.has(key), false);

  storage.setItem(key, JSON.stringify({
    version: 2,
    formFingerprint: fp,
    expiresAt: NOW + 1000,
    answers: { name: "张三" }
  }));
  assert.equal(Store.loadDraft(fp, { now: NOW }), null);
  assert.equal(storage._map.has(key), false);

  assert.equal(Store.migrate("{broken"), null);
  assert.equal(Store.migrate({ version: 2 }), null);
  assert.equal(Store.migrate([]), null);
  assert.equal(Store.migrate(null), null);
});

test("迁移：version 1 清洗未知键与 helperToken，但保留 ownerToken", () => {
  const fp = "abcdefabcdefabcd";
  const migrated = Store.migrate(JSON.stringify({
    version: 1,
    formFingerprint: fp,
    formTitle: "表",
    updatedAt: NOW,
    expiresAt: NOW + 1000,
    answers: { name: "张三", helperToken: "H" },
    currentIndex: 2,
    pendingItems: [],
    helpSession: {
      cardId: "card-1",
      ownerToken: "c".repeat(64),
      expiresAt: NOW + 1000,
      helperToken: "H2",
      items: { d1: { cardItemId: "help-1", helperToken: "H3" } }
    },
    lastApplied: null,
    profile: { name: "张三" },
    helperToken: "H4"
  }));

  assert.equal(migrated.version, 1);
  assert.equal(migrated.formFingerprint, fp);
  assert.deepEqual(migrated.answers, { name: "张三" });
  assert.equal(migrated.helpSession.ownerToken, "c".repeat(64));
  assert.equal(Object.prototype.hasOwnProperty.call(migrated, "profile"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.helpSession, "helperToken"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(migrated.helpSession.items.d1, "helperToken"), false);
});

/* ---------- 5. 同名不同字段的表不串草稿 ---------- */

test("隔离：两张同名但字段不同的表，草稿互不覆盖", () => {
  const storage = installStorage();
  const a = makeSchema("同名申请表", [field({ key: "name", label: "姓名" })]);
  const b = makeSchema("同名申请表", [field({ key: "phone", label: "手机号", type: "tel" })]);
  const fpA = Defer.formFingerprint(a);
  const fpB = Defer.formFingerprint(b);

  assert.notEqual(fpA, fpB);

  Store.saveDraft(fpA, {
    formTitle: "同名申请表",
    answers: { name: "张三" },
    pendingItems: []
  }, { now: NOW });
  Store.saveDraft(fpB, {
    formTitle: "同名申请表",
    answers: { phone: PHONE },
    pendingItems: []
  }, { now: NOW });

  assert.deepEqual(Store.loadDraft(fpA, { now: NOW }).answers, { name: "张三" });
  assert.deepEqual(Store.loadDraft(fpB, { now: NOW }).answers, { phone: PHONE });

  // A 的待问项如果带着 B 的指纹，必须在保存时被丢弃
  const wrongItem = Defer.createDeferredItem({
    field: field({ key: "phone", label: "手机号", type: "tel" }),
    schema: b,
    index: 0,
    now: NOW
  });
  const savedA = Store.saveDraft(fpA, {
    answers: { name: "李四" },
    pendingItems: [wrongItem]
  }, { now: NOW });
  assert.equal(savedA.pendingItems.length, 0);
  assert.equal(storage._map.has(Store.DRAFT_PREFIX + fpB), true);
});

/* ---------- 6. 写前清洗 ---------- */

test("清洗：保存前删除未知键、helperToken、图片与 profile 对象", () => {
  const storage = installStorage();
  const schema = makeSchema("表", [field()]);
  const fp = Defer.formFingerprint(schema);

  const item = Defer.createDeferredItem({
    field: field(), schema, index: 0, now: NOW
  });
  item.helperToken = "ITEM_SECRET";
  item.profile = { name: "张三" };

  Store.saveDraft(fp, {
    formTitle: "表",
    answers: {
      name: "张三",
      helperToken: "ANSWER_SECRET",
      ownerToken: "ANSWER_OWNER"
    },
    pendingItems: [item],
    helpSession: {
      cardId: "card-1",
      ownerToken: "d".repeat(64),
      expiresAt: NOW + 1000,
      helperToken: "SESSION_SECRET",
      items: { [item.id]: { cardItemId: "help-1", helperToken: "ITEM_MAP_SECRET" } }
    },
    lastApplied: {
      fieldKey: "name",
      appliedValue: "张三",
      previousValue: "",
      helperToken: "LAST_SECRET"
    },
    helperToken: "TOP_SECRET",
    profile: { name: "张三", phone: PHONE },
    image: "data:image/png;base64,AAAA",
    junk: "x"
  }, { now: NOW });

  const raw = storage._map.get(Store.DRAFT_PREFIX + fp);
  assert.equal(raw.includes("helperToken"), false);
  assert.equal(raw.includes("SECRET"), false);
  assert.equal(raw.includes("data:"), false);
  assert.equal(raw.includes("\"profile\""), false);
  assert.equal(raw.includes("\"junk\""), false);

  const loaded = Store.loadDraft(fp, { now: NOW });
  assert.deepEqual(loaded.answers, { name: "张三" });
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.answers, "helperToken"), false);
  assert.equal(loaded.helpSession.ownerToken, "d".repeat(64));
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.helpSession, "helperToken"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.pendingItems[0], "helperToken"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(loaded.lastApplied, "helperToken"), false);
});

/* ---------- 7. 联系人称呼 ---------- */

test("联系人：保存、默认、排序、删除；仅保存本地称呼字段", () => {
  const storage = installStorage();

  const first = Store.saveContact({
    contactId: "c1",
    displayName: "女儿",
    roleLabel: "直系亲属",
    helperToken: "NOPE",
    ownerToken: "NOPE",
    phone: PHONE,
    junk: 1
  });
  assert.equal(first.isDefault, true);
  assert.deepEqual(Object.keys(first).sort(), [
    "contactId", "createdAt", "displayName", "isDefault", "roleLabel", "updatedAt"
  ]);

  Store.saveContact({ contactId: "c2", displayName: "社区志愿者", roleLabel: "志愿者" });
  Store.saveContact({ contactId: "c3", displayName: "儿子", roleLabel: "直系亲属" });

  let list = Store.listContacts();
  assert.equal(list.length, 3);
  assert.equal(list[0].contactId, "c1");
  assert.equal(list[0].isDefault, true);

  assert.equal(Store.setDefaultContact("c2"), true);
  list = Store.listContacts();
  assert.equal(list[0].contactId, "c2");
  assert.equal(list.filter(function (c) { return c.isDefault; }).length, 1);

  const updated = Store.saveContact({ contactId: "c2", displayName: "社区王老师", roleLabel: "志愿者", isDefault: true });
  assert.equal(updated.displayName, "社区王老师");
  assert.equal(updated.createdAt, list[0].createdAt);
  assert.equal(updated.isDefault, true);

  assert.equal(Store.removeContact("c2"), true);
  list = Store.listContacts();
  assert.equal(list.length, 2);
  assert.equal(list.filter(function (c) { return c.isDefault; }).length, 1);

  const raw = storage._map.get(Store.CONTACTS_KEY);
  assert.equal(raw.includes("helperToken"), false);
  assert.equal(raw.includes("ownerToken"), false);
  assert.equal(raw.includes(PHONE), false);
  assert.equal(Store.saveContact({ displayName: "   " }), null);
});

test("联系人：数量上限 20，超过后不再新增", () => {
  installStorage();
  for (let i = 0; i < 20; i++) {
    assert.notEqual(Store.saveContact({ contactId: "c" + i, displayName: "联系人" + i }), null);
  }
  assert.equal(Store.saveContact({ contactId: "c20", displayName: "第二十一" }), null);
  assert.equal(Store.listContacts().length, 20);
});

/* ---------- 8. 关闭卡片立即清 helpSession ---------- */

test("关闭卡片：clearHelpSession 只删求助会话，保留填写进度", () => {
  const storage = installStorage();
  const fp = Defer.formFingerprint(makeSchema("表", [field()]));

  Store.saveDraft(fp, {
    answers: { name: "张三" },
    currentIndex: 2,
    pendingItems: [],
    helpSession: {
      cardId: "card-1",
      ownerToken: "e".repeat(64),
      expiresAt: NOW + 1000,
      items: {}
    }
  }, { now: NOW });

  assert.equal(Store.clearHelpSession(fp), true);
  const loaded = Store.loadDraft(fp, { now: NOW });
  assert.equal(loaded.helpSession, null);
  assert.deepEqual(loaded.answers, { name: "张三" });
  assert.equal(loaded.currentIndex, 2);

  const raw = storage._map.get(Store.DRAFT_PREFIX + fp);
  assert.equal(raw.includes("e".repeat(64)), false);
  assert.equal(Store.clearHelpSession(fp), false);
});

/* ---------- 9. 不碰 profile ---------- */

test("隔离：不读取、不修改 minglu.profile.v1", () => {
  const storage = installStorage();
  const profile = JSON.stringify({ name: "张三", phone: PHONE });
  storage.setItem("minglu.profile.v1", profile);

  const fp = Defer.formFingerprint(makeSchema("表", [field()]));
  Store.saveDraft(fp, { answers: { name: "李四" } }, { now: NOW });
  Store.loadDraft(fp, { now: NOW });
  Store.saveContact({ displayName: "女儿" });
  Store.clearExpiredDrafts(NOW + Store.DAY_MS + 1);

  assert.equal(storage._map.get("minglu.profile.v1"), profile);
});

/* ---------- 10. 待问项清洗 ---------- */

test("撤销数据：lastApplied.previousValue 保真空字符串、0 和数组", () => {
  installStorage();
  const schema = makeSchema("表", [field()]);
  const fp = Defer.formFingerprint(schema);
  const values = ["", 0, ["a", "b"]];
  values.forEach(function (value, index) {
    const saved = Store.saveDraft(fp, {
      lastApplied: {
        fieldKey: "name",
        fieldFingerprint: "0123456789abcdef",
        previousValue: value,
        previousState: "replied",
        replyRevision: index + 1,
        appliedValue: "新值",
        appliedAt: NOW
      }
    }, { now: NOW });
    assert.ok(saved);
    assert.deepEqual(saved.lastApplied.previousValue, value);
  });
});

test("退出清理：hasAnyDraft 与 clearAllDrafts", () => {
  installStorage();
  const fp = Defer.formFingerprint(makeSchema("表", [field()]));
  assert.equal(Store.hasAnyDraft(), false);
  Store.saveDraft(fp, { answers: { name: "张三" } }, { now: NOW });
  assert.equal(Store.hasAnyDraft(), true);
  assert.equal(Store.clearAllDrafts(), 1);
  assert.equal(Store.hasAnyDraft(), false);
});

test("待问项：保留必要状态，丢弃非法状态与未知字段", () => {
  installStorage();
  const schema = makeSchema("表", [field()]);
  const fp = Defer.formFingerprint(schema);

  const good = Defer.createDeferredItem({
    field: field({ options: [{ value: "a", label: "甲" }] }),
    schema,
    index: 1,
    draftValue: ["a"],
    now: NOW
  });
  good.extra = "drop-me";
  good.helperToken = "drop-me";
  good.replyUpdated = true;
  good.reply = { value: "张三", from: "女儿", at: NOW, rev: 2 };

  const badState = Object.assign({}, good, { id: "bad", state: "hacked" });
  const wrongForm = Object.assign({}, good, { id: "wrong", formFingerprint: "ffffffffffffffff" });

  const saved = Store.saveDraft(fp, {
    pendingItems: [good, badState, wrongForm]
  }, { now: NOW });

  assert.equal(saved.pendingItems.length, 1);
  assert.equal(saved.pendingItems[0].fieldKey, "name");
  assert.deepEqual(saved.pendingItems[0].draftValue, ["a"]);
  assert.deepEqual(saved.pendingItems[0].options, [{ value: "a", label: "甲" }]);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.pendingItems[0], "extra"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.pendingItems[0], "helperToken"), false);
  assert.equal(saved.pendingItems[0].replyUpdated, true);
  assert.equal(saved.pendingItems[0].reply.rev, 2);
});

test("键名清洗：__proto__、constructor、prototype 不进入草稿结构", () => {
  installStorage();
  const schema = makeSchema("表", [field()]);
  const fp = Defer.formFingerprint(schema);
  const good = Defer.createDeferredItem({ field: field(), schema, index: 0, now: NOW });
  const polluted = JSON.parse('{"__proto__":"x","constructor":"y","prototype":"z","name":"ok"}');

  const saved = Store.saveDraft(fp, {
    answers: polluted,
    pendingItems: [Object.assign({}, good, { fieldKey: "__proto__", id: "bad" })]
  }, { now: NOW });

  assert.equal(saved.answers.name, "ok");
  assert.equal(Object.prototype.hasOwnProperty.call(saved.answers, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.answers, "constructor"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(saved.answers, "prototype"), false);
  assert.equal(saved.pendingItems.length, 0);
  assert.equal({}.x, undefined);
});

test("联系人：读取不篡改时间戳，多个默认只保留第一个", () => {
  const storage = installStorage();
  storage.setItem(Store.CONTACTS_KEY, JSON.stringify({
    version: 1,
    items: [
      { contactId: "c1", displayName: "女儿", roleLabel: "", isDefault: true, createdAt: 1000, updatedAt: 2000 },
      { contactId: "c2", displayName: "儿子", roleLabel: "", isDefault: true, createdAt: 1500, updatedAt: 3000 }
    ]
  }));

  const list = Store.listContacts();
  assert.equal(list.length, 2);
  assert.equal(list[0].contactId, "c1");
  assert.equal(list[0].isDefault, true);
  assert.equal(list[1].isDefault, false);
  assert.equal(list[0].updatedAt, 2000);
  assert.equal(list[1].updatedAt, 3000);
  assert.equal(list[0].createdAt, 1000);
});

test("联系人：可以主动解除默认，读取时不自动补默认", () => {
  installStorage();
  Store.saveContact({ contactId: "c1", displayName: "女儿", roleLabel: "家人" });
  Store.saveContact({ contactId: "c2", displayName: "儿子", roleLabel: "家人" });

  assert.equal(Store.clearDefaultContact(), true);
  const cleared = Store.listContacts();
  assert.equal(cleared.length, 2);
  assert.equal(cleared.filter(function (c) { return c.isDefault; }).length, 0);

  assert.equal(Store.setDefaultContact("c2"), true);
  const restored = Store.listContacts();
  assert.equal(restored[0].contactId, "c2");
  assert.equal(restored[0].isDefault, true);
});

test("源码不出现页面、网络或日志调用", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const file = path.join(__dirname, "..", "public", "shared", "defer-store.js");
  const src = fs.readFileSync(file, "utf8");
  assert.equal(/\bdocument\s*\./.test(src), false, "不应访问 document");
  assert.equal(/\bfetch\s*\(/.test(src), false, "不应发网络请求");
  assert.equal(/\bconsole\s*\./.test(src), false, "不应打印日志");
});