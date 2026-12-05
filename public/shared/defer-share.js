/* ============================================================
   明路 · 可信联系人分享工具（defer-share.js）

   只做两件事：
   1. 生成“简短说明 + 数量 + 有效期 + helper 链接”的分享文本；
   2. 封装 Web Share 与 Clipboard，返回明确状态，不假装成功。

   不读取、不拼接：姓名、手机号、表单标题、问题正文、fieldKey、
   ownerToken、draftValue。分享链接是否安全由调用方/服务端保证，
   这里再做一层 URL 形状检查。
   ============================================================ */
(function (global) {
  "use strict";

  var S = {};

  function toStr(value) {
    return value == null ? "" : String(value);
  }

  function pad2(n) {
    return (n < 10 ? "0" : "") + n;
  }

  function formatExpiry(timestamp) {
    var n = Number(timestamp);
    if (!Number.isFinite(n) || n <= 0) { return ""; }
    var d = new Date(n);
    if (isNaN(d.getTime())) { return ""; }
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) +
      " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  /**
   * helper 链接只允许 http(s)，且不能出现 ownerToken、fieldKey、
   * 表单标题或姓名/手机号这类查询参数。helperToken 本身允许。
   */
  function isSafeHelperUrl(url) {
    var s = toStr(url).trim();
    if (!/^https?:\/\/[^\s]+$/i.test(s)) { return false; }
    if (/ownertoken|fieldkey|formtitle/i.test(s)) { return false; }

    var u;
    try { u = new URL(s); } catch (e) { return false; }
    var badKeys = ["name", "phone", "mobile", "tel", "idno", "form", "formtitle", "owner", "ownertoken"];
    var params = u.searchParams;
    var keys = [];
    params.forEach(function (value, key) { keys.push(String(key).toLowerCase()); });
    for (var i = 0; i < keys.length; i++) {
      if (badKeys.indexOf(keys[i]) >= 0) { return false; }
    }
    return true;
  }

  function buildShareText(options) {
    var opts = options || {};
    var count = Math.max(0, Math.min(99, Math.floor(Number(opts.count) || 0)));
    var parts = ["明路求助：有 " + count + " 项需要你帮忙确认。"];
    var expiry = formatExpiry(opts.expiresAt);
    if (expiry) { parts.push("链接在 " + expiry + " 前有效。"); }
    var url = toStr(opts.helperUrl).trim();
    if (url) { parts.push("请打开：" + url); }
    return parts.join("");
  }

  function buildShareTitle() {
    return "明路 · 待问求助";
  }

  function canShare(nav) {
    return !!(nav && typeof nav.share === "function");
  }

  function canCopy(nav) {
    return !!(nav && nav.clipboard && typeof nav.clipboard.writeText === "function");
  }

  function shareLink(options) {
    var opts = options || {};
    var nav = opts.navigator;
    var url = toStr(opts.helperUrl || opts.url).trim();
    var text = toStr(opts.text);
    var title = toStr(opts.title) || buildShareTitle();

    if (!isSafeHelperUrl(url)) {
      return Promise.resolve({ status: "invalid-link" });
    }
    if (!canShare(nav)) {
      return Promise.resolve({ status: "unsupported" });
    }

    return Promise.resolve(nav.share({ title: title, text: text, url: url }))
      .then(function () { return { status: "shared" }; })
      .catch(function (e) {
        var name = e && e.name ? String(e.name) : "";
        var code = e && e.code;
        if (name === "AbortError" || name === "ShareCanceled" || code === 20) {
          return { status: "cancelled" };
        }
        return { status: "error", code: name || "share-failed" };
      });
  }

  function copyText(text, options) {
    var opts = options || {};
    var nav = opts.navigator;
    var value = toStr(text);
    if (!value) { return Promise.resolve({ status: "empty" }); }
    if (!canCopy(nav)) { return Promise.resolve({ status: "unsupported" }); }
    return Promise.resolve(nav.clipboard.writeText(value))
      .then(function () { return { status: "copied" }; })
      .catch(function (e) {
        return { status: "error", code: (e && e.name) || "copy-failed" };
      });
  }

  function copyLink(url, options) {
    return copyText(toStr(url).trim(), options);
  }

  S.formatExpiry = formatExpiry;
  S.isSafeHelperUrl = isSafeHelperUrl;
  S.buildShareText = buildShareText;
  S.buildShareTitle = buildShareTitle;
  S.canShare = canShare;
  S.canCopy = canCopy;
  S.shareLink = shareLink;
  S.copyText = copyText;
  S.copyLink = copyLink;

  global.MingluDeferShare = S;
  if (typeof module === "object" && module.exports) {
    module.exports = S;
  }
})(typeof window !== "undefined" ? window : globalThis);