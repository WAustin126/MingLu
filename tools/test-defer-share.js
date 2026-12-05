/* ============================================================
   明路 · 可信联系人分享工具单元测试
   运行：node --test tools/test-defer-share.js
   ============================================================ */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const Share = require("../public/shared/defer-share.js");

const URL_OK = "https://example.com/minglu/help/?t=helper-token-123";
const TS = 1765000000000;
const PHONE = "1" + "38" + "0013" + "8000";

test("分享文本只有数量、有效期和 helper 链接", () => {
  const text = Share.buildShareText({
    count: 3,
    expiresAt: TS,
    helperUrl: URL_OK
  });
  assert.match(text, /明路求助/);
  assert.match(text, /有 3 项需要你帮忙确认/);
  assert.match(text, /前有效/);
  assert.match(text, /helper-token-123/);
  assert.equal(text.includes("表单标题"), false);
  assert.equal(text.includes("问题正文"), false);
  assert.equal(text.includes("女儿"), false);
  assert.equal(text.includes("身份证"), false);
});

test("过期时间格式化可读，空值不产生无效日期", () => {
  assert.match(Share.formatExpiry(TS), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  assert.equal(Share.formatExpiry(0), "");
  assert.equal(Share.formatExpiry("abc"), "");
});

test("helper 链接检查：允许 helperToken，拒绝 ownerToken/fieldKey/姓名手机号", () => {
  assert.equal(Share.isSafeHelperUrl(URL_OK), true);
  assert.equal(Share.isSafeHelperUrl("https://example.com/help/?t=abc&ownerToken=1"), false);
  assert.equal(Share.isSafeHelperUrl("https://example.com/help/?fieldKey=name"), false);
  assert.equal(Share.isSafeHelperUrl("https://example.com/help/?name=张三"), false);
  assert.equal(Share.isSafeHelperUrl("https://example.com/help/?phone=" + PHONE), false);
  assert.equal(Share.isSafeHelperUrl("data:text/html,hi"), false);
  assert.equal(Share.isSafeHelperUrl("javascript:alert(1)"), false);
});

test("Web Share：成功", async () => {
  const calls = [];
  const nav = {
    share: (payload) => {
      calls.push(payload);
      return Promise.resolve();
    }
  };
  const result = await Share.shareLink({
    navigator: nav,
    helperUrl: URL_OK,
    text: "明路求助",
    title: "求助"
  });
  assert.equal(result.status, "shared");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, URL_OK);
});

test("Web Share：用户取消", async () => {
  const nav = {
    share: () => {
      const e = new Error("cancel");
      e.name = "AbortError";
      return Promise.reject(e);
    }
  };
  const result = await Share.shareLink({ navigator: nav, helperUrl: URL_OK });
  assert.equal(result.status, "cancelled");
});

test("Web Share：抛错", async () => {
  const nav = {
    share: () => Promise.reject(new Error("boom"))
  };
  const result = await Share.shareLink({ navigator: nav, helperUrl: URL_OK });
  assert.equal(result.status, "error");
  assert.equal(result.code, "Error");
});

test("Web Share：不支持 / 链接不合法", async () => {
  assert.equal((await Share.shareLink({ navigator: {}, helperUrl: URL_OK })).status, "unsupported");
  assert.equal((await Share.shareLink({ navigator: {}, helperUrl: "https://x/help/?ownerToken=1" })).status, "invalid-link");
});

test("Clipboard：可用、不可用、抛错、空文本", async () => {
  const copied = [];
  const nav = {
    clipboard: {
      writeText: (text) => { copied.push(text); return Promise.resolve(); }
    }
  };
  const ok = await Share.copyText(URL_OK, { navigator: nav });
  assert.equal(ok.status, "copied");
  assert.equal(copied[0], URL_OK);

  assert.equal((await Share.copyText(URL_OK, { navigator: {} })).status, "unsupported");
  assert.equal((await Share.copyText("", { navigator: nav })).status, "empty");

  const bad = {
    clipboard: { writeText: () => Promise.reject(new Error("nope")) }
  };
  const failed = await Share.copyText(URL_OK, { navigator: bad });
  assert.equal(failed.status, "error");
  assert.equal(failed.code, "Error");
});

test("canShare / canCopy 判断", () => {
  assert.equal(Share.canShare({ share: function () {} }), true);
  assert.equal(Share.canShare({}), false);
  assert.equal(Share.canCopy({ clipboard: { writeText: function () {} } }), true);
  assert.equal(Share.canCopy({ clipboard: {} }), false);
});