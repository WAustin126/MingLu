/* ============================================================
   明路 · 不断表求助 · 同域 API 封装（defer-api.js）

   只做三件事：
   1. 根据当前页面路径推导部署前缀，个人端和联系人端都不写死站点根路径。
   2. 统一处理 JSON、超时、断网、取消和 401/404/409/410/429。
   3. ownerToken 只通过 Authorization header 发送，绝不放进 URL。

   不在 console 输出 token 或响应正文。
   ============================================================ */
(function (global) {
  "use strict";

  var DEFAULT_TIMEOUT_MS = 15000;

  function toStr(value) {
    return value == null ? "" : String(value);
  }

  function getLocation() {
    try { return global.location || {}; } catch (e) { return {}; }
  }

  /**
   * /user/、/user/index.html、/minglu/user/ 都推导到对应的 /api/help。
   * 联系人页也使用同一规则，便于在测试和预览中复用。
   */
  function deriveApiBase(pathname) {
    var path = toStr(pathname || "/");
    var match = path.match(/^(.*?)\/(?:user|help)(?:\/index\.html)?\/?$/);
    if (match) { return (match[1] || "") + "/api/help"; }
    return "/api/help";
  }

  function apiBase(options) {
    var opts = options || {};
    if (opts.baseUrl) { return toStr(opts.baseUrl).replace(/\/+$/, ""); }
    return deriveApiBase(getLocation().pathname);
  }

  function apiError(code, message, status, extra) {
    var err = new Error(message || "请求没有完成。");
    err.name = "MingluApiError";
    err.code = code;
    err.status = Number(status) || 0;
    if (extra) {
      if (extra.retryAfter != null) { err.retryAfter = extra.retryAfter; }
      if (extra.data) { err.data = extra.data; }
    }
    err.__mingluApiError = true;
    return err;
  }

  function isAbortError(err) {
    return !!(err && (err.name === "AbortError" || err.code === "ABORT_ERR"));
  }

  function request(path, options) {
    var opts = options || {};
    var fetchImpl = opts.fetchImpl || global.fetch;
    var base = apiBase(opts);
    var url = base + (path || "");
    var method = opts.method || "GET";
    var headers = {};
    var key;
    for (key in (opts.headers || {})) {
      if (Object.prototype.hasOwnProperty.call(opts.headers, key)) {
        headers[key] = opts.headers[key];
      }
    }
    headers.Accept = headers.Accept || "application/json";

    if (typeof fetchImpl !== "function") {
      return Promise.reject(apiError("UNSUPPORTED", "这个浏览器不支持网络请求。"));
    }

    var controller = null;
    var externalSignal = opts.signal || null;
    var timer = 0;
    var timedOut = false;
    var externallyAborted = false;
    var onExternalAbort = null;

    if (typeof global.AbortController === "function") {
      controller = new global.AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) {
          externallyAborted = true;
          controller.abort();
        } else if (typeof externalSignal.addEventListener === "function") {
          onExternalAbort = function () {
            externallyAborted = true;
            try { controller.abort(); } catch (e) { /* ignore */ }
          };
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }
    }

    var timeoutMs = opts.timeoutMs == null ? DEFAULT_TIMEOUT_MS : Number(opts.timeoutMs);
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(function () {
        timedOut = true;
        if (controller) {
          try { controller.abort(); } catch (e) { /* ignore */ }
        }
      }, timeoutMs);
    }

    function cleanup() {
      if (timer) { clearTimeout(timer); timer = 0; }
      if (externalSignal && onExternalAbort &&
          typeof externalSignal.removeEventListener === "function") {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    }

    var init = {
      method: method,
      headers: headers,
      cache: "no-store"
    };
    if (opts.body !== undefined) { init.body = opts.body; }
    if (controller) { init.signal = controller.signal; }
    else if (externalSignal) { init.signal = externalSignal; }

    return Promise.resolve().then(function () {
        if (externalSignal && externalSignal.aborted) {
          throw apiError("ABORTED", "请求已取消。");
        }
        return fetchImpl(url, init);
      })
      .then(function (response) {
        return response.json().catch(function () { return null; }).then(function (data) {
          if (!response.ok) {
            var code = data && typeof data.code === "string"
              ? data.code
              : ("HTTP_" + response.status);
            var message = data && typeof data.error === "string"
              ? data.error
              : "请求没有完成。";
            var retryAfter = response.headers &&
              typeof response.headers.get === "function"
              ? response.headers.get("Retry-After")
              : null;
            throw apiError(code, message, response.status, {
              retryAfter: retryAfter,
              data: data
            });
          }
          if (data === null) {
            throw apiError("INVALID_RESPONSE", "服务返回了无法识别的内容。", response.status);
          }
          return data;
        });
      })
      .catch(function (err) {
        if (err && err.__mingluApiError) { throw err; }
        if (timedOut) {
          throw apiError("TIMEOUT", "请求超时，请检查网络后重试。");
        }
        if (externallyAborted || isAbortError(err)) {
          throw apiError("ABORTED", "请求已取消。");
        }
        throw apiError("NETWORK", "网络暂时断开，保留当前进度。");
      })
      .then(function (data) {
        cleanup();
        return data;
      }, function (err) {
        cleanup();
        throw err;
      });
  }

  function requireOwnerToken(ownerToken) {
    var token = toStr(ownerToken).trim();
    if (!token) {
      throw apiError("OWNER_TOKEN_REQUIRED", "缺少本人令牌，不能读取求助卡状态。", 401);
    }
    return token;
  }

  function ownerHeaders(ownerToken, includeJson) {
    var headers = { Authorization: "Bearer " + requireOwnerToken(ownerToken) };
    if (includeJson) { headers["Content-Type"] = "application/json"; }
    return headers;
  }

  function cleanCreatePayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw apiError("INVALID_PAYLOAD", "创建求助卡需要对象。", 400);
    }
    if (!Array.isArray(payload.items) || !payload.items.length) {
      throw apiError("INVALID_PAYLOAD", "至少需要一个待问项。", 400);
    }
    return {
      formTitle: toStr(payload.formTitle),
      items: payload.items
    };
  }

  function createCard(payload, options) {
    var opts = options || {};
    var body;
    try {
      body = cleanCreatePayload(payload);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      fetchImpl: opts.fetchImpl,
      baseUrl: opts.baseUrl,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs
    });
  }

  function getHelperCard(helperToken, options) {
    var token = toStr(helperToken).trim();
    if (!token) {
      return Promise.reject(apiError("HELPER_TOKEN_REQUIRED", "缺少求助链接令牌。", 400));
    }
    return request("/card?token=" + encodeURIComponent(token), options);
  }

  function getOwnerStatus(ownerToken, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, false);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/status", {
      method: "GET",
      headers: headers,
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  function decide(ownerToken, itemId, decision, expectedReplyRevision, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, true);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/decide", {
      method: "POST",
      headers: headers,
      body: JSON.stringify({
        itemId: toStr(itemId),
        decision: toStr(decision),
        expectedReplyRevision: expectedReplyRevision
      }),
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  function reaskItem(ownerToken, itemId, expectedReplyRevision, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, true);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/reask", {
      method: "POST",
      headers: headers,
      body: JSON.stringify({
        itemId: toStr(itemId),
        expectedReplyRevision: expectedReplyRevision
      }),
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  function undoDecision(ownerToken, itemId, expectedReplyRevision, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, true);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/undo", {
      method: "POST",
      headers: headers,
      body: JSON.stringify({
        itemId: toStr(itemId),
        expectedReplyRevision: expectedReplyRevision
      }),
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  function rotateHelperToken(ownerToken, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, false);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/rotate-helper", {
      method: "POST",
      headers: headers,
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  function closeCard(ownerToken, options) {
    var headers;
    try {
      headers = ownerHeaders(ownerToken, false);
    } catch (e) {
      return Promise.reject(e);
    }
    return request("/close", {
      method: "POST",
      headers: headers,
      fetchImpl: options && options.fetchImpl,
      baseUrl: options && options.baseUrl,
      signal: options && options.signal,
      timeoutMs: options && options.timeoutMs
    });
  }

  var Api = {
    DEFAULT_TIMEOUT_MS: DEFAULT_TIMEOUT_MS,
    deriveApiBase: deriveApiBase,
    apiBase: apiBase,
    createCard: createCard,
    getHelperCard: getHelperCard,
    getOwnerStatus: getOwnerStatus,
    decide: decide,
    reaskItem: reaskItem,
    undoDecision: undoDecision,
    rotateHelperToken: rotateHelperToken,
    closeCard: closeCard
  };

  global.MingluDeferApi = Api;
  if (typeof module === "object" && module.exports) {
    module.exports = Api;
  }
})(typeof window !== "undefined" ? window : globalThis);