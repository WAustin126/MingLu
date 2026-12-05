/* ============================================================
   明路 · 求助卡前端 API 封装测试
   运行：node --test tools/test-defer-api.js
   ============================================================ */
"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

global.location = { pathname: "/minglu/user/index.html" };
const Api = require(path.join(__dirname, "..", "public/shared/defer-api.js"));

function jsonResponse(status, body, headers) {
  return new Response(JSON.stringify(body), {
    status: status,
    headers: Object.assign({ "Content-Type": "application/json" }, headers || {})
  });
}

function samplePayload() {
  return {
    formTitle: "社区探访登记表",
    items: [{
      itemId: "help-abcdef123456",
      label: "姓名",
      required: true,
      question: "怎么称呼？",
      requirement: "请填写姓名。",
      risk: "不要填错。",
      answerType: "text",
      options: [],
      fieldFingerprint: "0123456789abcdef"
    }]
  };
}

test("路径：根路径与 /minglu 子路径都推导到对应 /api/help", () => {
  assert.equal(Api.deriveApiBase("/user/index.html"), "/api/help");
  assert.equal(Api.deriveApiBase("/user/"), "/api/help");
  assert.equal(Api.deriveApiBase("/minglu/user/index.html"), "/minglu/api/help");
  assert.equal(Api.deriveApiBase("/minglu/user/"), "/minglu/api/help");
  assert.equal(Api.deriveApiBase("/help/index.html"), "/api/help");
});

test("创建：只发送白名单字段，不发送 ownerToken", async () => {
  let captured = null;
  const result = await Api.createCard(samplePayload(), {
    baseUrl: "https://example.test/api/help",
    fetchImpl: function (url, init) {
      captured = { url: url, init: init };
      return Promise.resolve(jsonResponse(200, {
        cardId: "hc-1",
        ownerToken: "owner-token-abcdefghijklmnop",
        helperToken: "helper-token-abcdefghijklmnop",
        sharePath: "/help/?t=helper-token-abcdefghijklmnop",
        expiresAt: 2000000000000,
        revision: 1
      }));
    }
  });
  assert.equal(result.cardId, "hc-1");
  assert.equal(captured.url, "https://example.test/api/help/create");
  assert.equal(captured.init.method, "POST");
  assert.equal(captured.init.headers["Content-Type"], "application/json");
  assert.equal(captured.init.body.includes("ownerToken"), false);
  assert.equal(captured.init.body.includes("answers"), false);
  assert.equal(JSON.parse(captured.init.body).items.length, 1);
});

test("状态：ownerToken 只在 Authorization header，不进入 URL 或查询串", async () => {
  let captured = null;
  const token = "owner-token-abcdefghijklmnop";
  await Api.getOwnerStatus(token, {
    baseUrl: "https://example.test/api/help",
    fetchImpl: function (url, init) {
      captured = { url: url, init: init };
      return Promise.resolve(jsonResponse(200, { ok: true, status: "pending", items: [] }));
    }
  });
  assert.equal(captured.url, "https://example.test/api/help/status");
  assert.equal(captured.url.includes(token), false);
  assert.equal(captured.init.headers.Authorization, "Bearer " + token);
  assert.equal(captured.init.method, "GET");
});

test("决定、换联系人和关闭：方法、Authorization 与请求体正确", async () => {
  const calls = [];
  function fetchImpl(url, init) {
    calls.push({ url: url, init: init });
    return Promise.resolve(jsonResponse(200, { ok: true, revision: 2 }));
  }
  const token = "owner-token-abcdefghijklmnop";
  await Api.decide(token, "help-abcdef123456", "accepted", 3, {
    baseUrl: "https://example.test/api/help", fetchImpl: fetchImpl
  });
  await Api.reaskItem(token, "help-abcdef123456", 3, {
    baseUrl: "https://example.test/api/help", fetchImpl: fetchImpl
  });
  await Api.undoDecision(token, "help-abcdef123456", 3, {
    baseUrl: "https://example.test/api/help", fetchImpl: fetchImpl
  });
  await Api.rotateHelperToken(token, {
    baseUrl: "https://example.test/api/help", fetchImpl: fetchImpl
  });
  await Api.closeCard(token, {
    baseUrl: "https://example.test/api/help", fetchImpl: fetchImpl
  });

  assert.equal(calls[0].url, "https://example.test/api/help/decide");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    itemId: "help-abcdef123456",
    decision: "accepted",
    expectedReplyRevision: 3
  });
  assert.equal(calls[1].url, "https://example.test/api/help/reask");
  assert.equal(calls[2].url, "https://example.test/api/help/undo");
  assert.equal(calls[3].url, "https://example.test/api/help/rotate-helper");
  assert.equal(calls[4].url, "https://example.test/api/help/close");
  calls.forEach(function (call) {
    assert.equal(call.init.headers.Authorization, "Bearer " + token);
    assert.equal(call.url.includes(token), false);
  });
});

test("HTTP 错误：保留 401/404/409/410/429 状态与 code", async () => {
  const cases = [
    [401, { code: "OWNER_TOKEN_REQUIRED", error: "需要本人令牌。" }],
    [404, { code: "CARD_NOT_FOUND", error: "没有这张卡。" }],
    [409, { code: "REVISION_CONFLICT", error: "版本冲突。" }],
    [410, { code: "CARD_EXPIRED", error: "已过期。" }],
    [429, { code: "RATE_LIMITED", error: "太频繁。" }]
  ];
  for (const entry of cases) {
    await assert.rejects(
      () => Api.getOwnerStatus("owner-token-abcdefghijklmnop", {
        baseUrl: "https://example.test/api/help",
        fetchImpl: function () { return Promise.resolve(jsonResponse(entry[0], entry[1])); }
      }),
      function (err) {
        return err.status === entry[0] && err.code === entry[1].code;
      }
    );
  }
});

test("非 JSON、网络失败和超时都转换成明确错误", async () => {
  await assert.rejects(
    () => Api.getOwnerStatus("owner-token-abcdefghijklmnop", {
      baseUrl: "https://example.test/api/help",
      fetchImpl: function () {
        return Promise.resolve(new Response("not json", {
          status: 500,
          headers: { "Content-Type": "text/plain" }
        }));
      }
    }),
    function (err) { return err.status === 500 && err.code === "HTTP_500"; }
  );

  await assert.rejects(
    () => Api.getOwnerStatus("owner-token-abcdefghijklmnop", {
      baseUrl: "https://example.test/api/help",
      fetchImpl: function () { return Promise.reject(new TypeError("network down")); }
    }),
    function (err) { return err.code === "NETWORK"; }
  );

  await assert.rejects(
    () => Api.getOwnerStatus("owner-token-abcdefghijklmnop", {
      baseUrl: "https://example.test/api/help",
      timeoutMs: 20,
      fetchImpl: function (url, init) {
        return new Promise(function (resolve, reject) {
          init.signal.addEventListener("abort", function () {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
    }),
    function (err) { return err.code === "TIMEOUT"; }
  );
});

test("AbortController：外部取消会中止请求且不输出内容", async () => {
  const controller = new AbortController();
  const result = Api.getOwnerStatus("owner-token-abcdefghijklmnop", {
    baseUrl: "https://example.test/api/help",
    signal: controller.signal,
    fetchImpl: function (url, init) {
      return new Promise(function (resolve, reject) {
        init.signal.addEventListener("abort", function () {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }
  });
  controller.abort();
  await assert.rejects(result, function (err) { return err.code === "ABORTED"; });
});

test("缺少 ownerToken 时不会发请求", async () => {
  let called = false;
  await assert.rejects(
    () => Api.getOwnerStatus("", {
      baseUrl: "https://example.test/api/help",
      fetchImpl: function () { called = true; return Promise.resolve(jsonResponse(200, {})); }
    }),
    function (err) { return err.code === "OWNER_TOKEN_REQUIRED"; }
  );
  assert.equal(called, false);
});