/* ============================================================
   明路 · 不断表求助 · 领域模型与纯函数（defer-core.js）

   职责边界（刻意写死）：
   - 只做数据计算：规范化、指纹、状态机、显示值、进度统计、安全投影。
   - 不读页面、不写页面、不发请求、不读写浏览器存储、不碰全局 state。
   - 不包含任何用户答案集合；待问项只记录本字段自己的 draftValue 与 reply。
   - draftValue 只给本人本地草稿用，toCardItem() 永远不会带它出去。

   时间：所有函数都可注入 now（毫秒），不注入时才取当前时间，
   便于测试确定性与“恢复提示”；history 只记事件名与状态，不记正文。

   导出：window.MingluDeferCore；Node 下同时走 module.exports 便于测试。
   ============================================================ */
(function (global) {
  "use strict";

  var STATES = {
    NORMAL: "normal",
    DEFERRED: "deferred",
    SENT: "sent",
    REPLIED: "replied",
    CONFIRMING: "confirming",
    ACCEPTED: "accepted",
    REJECTED: "rejected",
    SUPERSEDED: "superseded",
    EXPIRED: "expired",
    CLOSED: "closed"
  };

  var STATE_LIST = [
    STATES.NORMAL, STATES.DEFERRED, STATES.SENT, STATES.REPLIED,
    STATES.CONFIRMING, STATES.ACCEPTED, STATES.REJECTED,
    STATES.SUPERSEDED, STATES.EXPIRED, STATES.CLOSED
  ];

  var STATE_LABELS = {
    normal: "正常填写",
    deferred: "先放着",
    sent: "已发出，等回复",
    replied: "已回复，待确认",
    confirming: "正在回读",
    accepted: "已确认采用",
    rejected: "已拒绝建议",
    superseded: "已作废",
    expired: "求助卡已过期",
    closed: "求助卡已关闭"
  };

  var EVENTS = {
    DEFER: "DEFER",
    CREATE_CARD: "CREATE_CARD",
    REPLY_RECEIVED: "REPLY_RECEIVED",
    START_CONFIRM: "START_CONFIRM",
    ACCEPT: "ACCEPT",
    REJECT: "REJECT",
    MANUAL_FILL: "MANUAL_FILL",
    FIELD_CHANGED: "FIELD_CHANGED",
    EXPIRE: "EXPIRE",
    CLOSE: "CLOSE",
    REOPEN: "REOPEN"
  };

  var EVENT_LIST = [
    EVENTS.DEFER, EVENTS.CREATE_CARD, EVENTS.REPLY_RECEIVED,
    EVENTS.START_CONFIRM, EVENTS.ACCEPT, EVENTS.REJECT,
    EVENTS.MANUAL_FILL, EVENTS.FIELD_CHANGED,
    EVENTS.EXPIRE, EVENTS.CLOSE, EVENTS.REOPEN
  ];

  var TYPES = {
    text: 1, email: 1, number: 1, tel: 1, date: 1,
    textarea: 1, radio: 1, checkbox: 1
  };

  /* 合法转换表。值为 "@reopen" 时由 hasReply 决定回到 sent 还是 replied。 */
  var TRANSITIONS = {
    normal: {
      DEFER: "deferred",
      MANUAL_FILL: "normal",
      FIELD_CHANGED: "normal"
    },
    deferred: {
      DEFER: "deferred",
      CREATE_CARD: "sent",
      MANUAL_FILL: "normal",
      FIELD_CHANGED: "normal"
    },
    sent: {
      REPLY_RECEIVED: "replied",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      EXPIRE: "expired",
      CLOSE: "closed"
    },
    replied: {
      START_CONFIRM: "confirming",
      REPLY_RECEIVED: "replied",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      EXPIRE: "expired",
      CLOSE: "closed"
    },
    confirming: {
      START_CONFIRM: "confirming",
      ACCEPT: "accepted",
      REJECT: "rejected",
      REPLY_RECEIVED: "replied",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      EXPIRE: "expired",
      CLOSE: "closed"
    },
    accepted: {
      ACCEPT: "accepted",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded"
    },
    rejected: {
      START_CONFIRM: "confirming",
      REOPEN: "replied",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      EXPIRE: "expired",
      CLOSE: "closed"
    },
    superseded: {},
    expired: {
      REOPEN: "@reopen",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      CLOSE: "closed",
      EXPIRE: "expired"
    },
    closed: {
      REOPEN: "@reopen",
      MANUAL_FILL: "superseded",
      FIELD_CHANGED: "superseded",
      CLOSE: "closed"
    }
  };

  /* 已终结但仍可能收到卡片级事件：明确忽略，不报错、不跳状态。 */
  var IGNORED = {
    accepted: { EXPIRE: 1, CLOSE: 1, REPLY_RECEIVED: 1 },
    superseded: { EXPIRE: 1, CLOSE: 1, REPLY_RECEIVED: 1 }
  };

  var EVENT_TIMESTAMP_KEY = {
    DEFER: "deferredAt",
    CREATE_CARD: "sentAt",
    REPLY_RECEIVED: "repliedAt",
    START_CONFIRM: "confirmingAt",
    ACCEPT: "acceptedAt",
    REJECT: "rejectedAt",
    MANUAL_FILL: "invalidatedAt",
    FIELD_CHANGED: "invalidatedAt",
    EXPIRE: "expiredAt",
    CLOSE: "closedAt",
    REOPEN: "reopenedAt"
  };

  /* ---------- 基础工具（纯函数） ---------- */

  function toStr(value) {
    return value == null ? "" : String(value);
  }

  function clip(value, max) {
    return toStr(value).slice(0, max);
  }

  function clone(value) {
    if (Array.isArray(value)) {
      return value.map(clone);
    }
    if (value && typeof value === "object") {
      var out = {};
      for (var k in value) {
        if (Object.prototype.hasOwnProperty.call(value, k)) {
          out[k] = clone(value[k]);
        }
      }
      return out;
    }
    return value;
  }

  function numOrNull(value) {
    if (value === null || value === undefined || value === "") { return null; }
    var n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /* 稳定序列化：对象键排序，数组保持顺序，保证同一内容得到同一字符串。 */
  function canonical(value) {
    if (value === undefined) { return "null"; }
    if (value === null || typeof value !== "object") {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return "[" + value.map(canonical).join(",") + "]";
    }
    var keys = Object.keys(value).sort();
    return "{" + keys.map(function (k) {
      return JSON.stringify(k) + ":" + canonical(value[k]);
    }).join(",") + "}";
  }

  /* FNV-1a 32 位两轮，拼成 16 位十六进制。只用于内容比对，不作安全令牌。 */
  function fnv1a(text, seed) {
    var h = seed >>> 0;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return ("00000000" + (h >>> 0).toString(16)).slice(-8);
  }

  function digest(text) {
    var s = toStr(text);
    return fnv1a(s, 2166136261) + fnv1a(s, 2246822519);
  }

  /* ---------- 1. 字段规范化 ---------- */

  function normalizeRules(rules) {
    if (!Array.isArray(rules)) { return []; }
    return rules.slice(0, 20).map(function (rule) {
      if (!rule || typeof rule !== "object") { return null; }
      var name = clip(rule.rule, 40).trim();
      if (!name) { return null; }
      var out = { rule: name, message: clip(rule.message, 200) };
      if (rule.source != null) { out.source = clip(rule.source, 200); }
      if (rule.flags != null) { out.flags = clip(rule.flags, 10); }
      return out;
    }).filter(Boolean);
  }

  function normalizeOptions(options) {
    if (!Array.isArray(options)) { return []; }
    var seen = {};
    var out = [];
    options.slice(0, 30).forEach(function (opt) {
      var value;
      var label;
      if (opt && typeof opt === "object") {
        value = toStr(opt.value != null ? opt.value : opt.label).trim();
        label = toStr(opt.label != null ? opt.label : opt.value).trim();
      } else {
        value = toStr(opt).trim();
        label = value;
      }
      if (!value && !label) { return; }
      if (!value) { value = label; }
      if (!label) { label = value; }
      var dedupe = value + "\u0000" + label;
      if (seen[dedupe]) { return; }
      seen[dedupe] = 1;
      out.push({ value: clip(value, 60), label: clip(label, 60) });
    });
    return out;
  }

  /**
   * 把外部字段整理成内部统一形状。
   * 刻意不保留 default / 任何答案值，避免把表单预填内容带进待问项。
   */
  function normalizeField(field, index) {
    var f = (field && typeof field === "object") ? field : {};
    var i = Number.isInteger(index) ? index : 0;
    var type = toStr(f.type).toLowerCase();
    if (!TYPES[type]) { type = "text"; }

    var rawKey = toStr(f.key).trim();
    if (/^(?:__proto__|constructor|prototype)$/i.test(rawKey)) {
      rawKey = "field_" + (i + 1);
    }

    return {
      key: rawKey || ("field_" + (i + 1)),
      label: toStr(f.label).trim() || ("第 " + (i + 1) + " 项"),
      type: type,
      required: !!f.required,
      help: clip(f.help, 400),
      hint: clip(f.hint, 400),
      options: normalizeOptions(f.options),
      validation: normalizeRules(f.validation),
      min: numOrNull(f.min),
      max: numOrNull(f.max),
      step: numOrNull(f.step),
      placeholder: clip(f.placeholder, 120),
      autocomplete: clip(f.autocomplete, 40),
      inputmode: clip(f.inputmode, 20),
      rows: numOrNull(f.rows),
      screen_reader_hint: clip(f.screen_reader_hint, 400)
    };
  }

  /* ---------- 2. 指纹 ---------- */

  /**
   * 只把“会影响答案合法性与含义”的信息纳入指纹：
   * key、label、type、required、选项、校验规则、min/max/step。
   * 说明文字（help/hint/placeholder）与校验提示语（message）不纳入。
   */
  function fieldFingerprint(field) {
    var f = normalizeField(field);
    return digest(canonical({
      key: f.key,
      label: f.label,
      type: f.type,
      required: f.required,
      options: f.options.map(function (o) { return [o.value, o.label]; }),
      validation: f.validation.map(function (r) {
        return [r.rule, r.source || "", r.flags || ""];
      }),
      min: f.min,
      max: f.max,
      step: f.step
    }));
  }

  /* ---------- 3. 表单指纹 ---------- */

  /** 标题 + 按顺序的“字段 key:字段指纹”，切换表单后不会串数据。 */
  function formFingerprint(schema) {
    var s = (schema && typeof schema === "object") ? schema : {};
    var form = (s.form && typeof s.form === "object") ? s.form : {};
    var fields = Array.isArray(s.fields) ? s.fields : [];
    var parts = fields.map(function (f, i) {
      var n = normalizeField(f, i);
      return n.key + ":" + fieldFingerprint(n);
    });
    return digest(canonical({
      title: toStr(form.title).trim(),
      fields: parts
    }));
  }

  /* ---------- 4. 是否已填 ---------- */

  function isFilled(field, value) {
    var type = field && field.type ? toStr(field.type) : "";

    if (Array.isArray(value)) {
      // checkbox：空数组、以及 ["", "  "] 都算没填
      return value.some(function (v) {
        return v !== null && v !== undefined && toStr(v).trim() !== "";
      });
    }
    if (value === null || value === undefined) { return false; }
    if (typeof value === "number") { return Number.isFinite(value); }
    if (typeof value === "boolean") { return value === true; }

    var text = toStr(value).trim();
    if (!text) { return false; }
    if (type === "number") { return Number.isFinite(Number(text)); }
    return true;
  }

  /* ---------- 5. 显示值 ---------- */

  function maskDigits(text) {
    var s = toStr(text).trim();
    if (!s) { return ""; }
    if (/^\d{17}[\dXx]$/.test(s)) {
      return s.slice(0, 4) + " **** " + s.slice(-4);
    }
    if (/^\d{15,19}$/.test(s)) {
      return s.slice(0, 4) + " **** " + s.slice(-4);
    }
    if (/^1[3-9]\d{9}$/.test(s)) {
      return s.slice(0, 3) + "****" + s.slice(-4);
    }
    if (/^\d{12,14}$/.test(s)) {
      return s.slice(0, 2) + "****" + s.slice(-2);
    }
    return s;
  }

  /** 掩码：手机号、15–19 位长号码、带 X 的身份证号、12–14 位账号。 */
  function maskValue(value) {
    var s = toStr(value).trim();
    if (!s) { return ""; }
    var compact = s.replace(/[\s-]/g, "");
    // 整串就是号码时才整体遮蔽；日期、金额等不满足长度规则的一律原样返回
    if (/^\d{17}[\dXx]$/.test(compact) ||
        /^\d{15,19}$/.test(compact) ||
        /^1[3-9]\d{9}$/.test(compact) ||
        /^\d{12,14}$/.test(compact)) {
      return maskDigits(compact);
    }
    // 文本里夹着长号码时，逐段遮蔽，其余原样返回
    return s.replace(/\d{17}[\dXx]|\d{15,19}|1[3-9]\d{9}|\d{12,14}/g, function (m) {
      return maskDigits(m);
    });
  }

  function displayOne(field, value, mask) {
    var raw = toStr(value);
    if (!raw) { return ""; }
    if (field.type === "radio" || field.type === "checkbox") {
      var opts = field.options || [];
      for (var i = 0; i < opts.length; i++) {
        if (toStr(opts[i].value) === raw) { return opts[i].label; }
      }
    }
    return mask ? maskValue(raw) : raw;
  }

  /**
   * 界面显示值。默认对长号码做脱敏；
   * 只有本人明确点“查看完整”时才传 { mask: false }，且不可用于朗读。
   */
  function displayValue(field, value, options) {
    var f = normalizeField(field);
    var opts = options || {};
    var mask = opts.mask !== false;

    if (Array.isArray(value)) {
      if (!value.length) { return ""; }
      return value.map(function (v) {
        return displayOne(f, v, mask);
      }).filter(function (t) { return t !== ""; }).join("、");
    }
    return displayOne(f, value, mask);
  }

  /* ============================================================
     安全字段投影（发送给联系人之前）
     ------------------------------------------------------------
     只输出“回答问题必需”的字段元数据：
     itemId / label / required / question / requirement / risk /
     answerType / options / fieldFingerprint。
     不输出：任何已填值、draftValue、state.answers、其他字段、
     profile（姓名/手机号/证件号/地址/银行卡/紧急联系人）、
     图片或 data URL、OCR 原文、autocomplete、DOM id、CSS 选择器、
     令牌、Cookie、服务端配置。
     ============================================================ */

  var ANSWER_TYPES = {
    text: 1, number: 1, date: 1,
    singleChoice: 1, multiChoice: 1, yesNo: 1
  };

  var HELP_LIMITS = {
    itemId: 64,
    label: 60,
    question: 300,
    requirement: 300,
    risk: 300,
    optionLabel: 40,
    options: 12
  };

  var SAFE_HELP_KEYS = [
    "itemId", "label", "required", "question", "requirement",
    "risk", "answerType", "options", "fieldFingerprint"
  ];

  var SAFE_OPTION_KEYS = ["optionId", "label"];

  /* 键名黑名单：归一化成小写字母数字后比对，命中即拒绝。 */
  var BANNED_KEYS = [
    "answers", "profile", "idno", "idnumber", "bankcard",
    "image", "images", "imageurl", "dataurl", "cookie", "cookies",
    "token", "ownertoken", "helpertoken", "accesstoken",
    "session", "sessionid", "password", "passwd", "secret",
    "draft", "draftvalue", "ocr", "ocrtext",
    "selector", "domid", "cssselector", "autocomplete",
    "path", "sourcepath", "config", "env",
    "authorization", "auth", "cardid", "helperurl",
    "value", "values", "raw", "rawvalue"
  ];

  function cpLength(text) {
    var s = toStr(text);
    var count = 0;
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) { i++; }
      count++;
    }
    return count;
  }

  /** 按 Unicode 码点裁剪，避免把 emoji 的代理对切成半个字符。 */
  function clipCodePoints(text, max) {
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

  function cleanText(value, max) {
    var s = toStr(value)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return clipCodePoints(s, max);
  }

  function yesNoSet() {
    return {
      yes: ["是", "有", "需要", "同意", "能", "可以", "对", "yes", "y", "true"],
      no: ["否", "没有", "无", "不需要", "不同意", "不能", "不可以", "no", "n", "false"]
    };
  }

  function normalizedOptionLabel(option) {
    return toStr(option && option.label).replace(/[\s:：()（）【】\[\]·、,，。*＊]/g, "").toLowerCase();
  }

  function isYesNoOptions(options) {
    if (!Array.isArray(options) || options.length !== 2) { return false; }
    var set = yesNoSet();
    var a = normalizedOptionLabel(options[0]);
    var b = normalizedOptionLabel(options[1]);
    return (set.yes.indexOf(a) >= 0 && set.no.indexOf(b) >= 0) ||
      (set.no.indexOf(a) >= 0 && set.yes.indexOf(b) >= 0);
  }

  function answerTypeOf(field) {
    var f = normalizeField(field);
    if (f.type === "radio") {
      return isYesNoOptions(f.options) ? "yesNo" : "singleChoice";
    }
    if (f.type === "checkbox") { return "multiChoice"; }
    if (f.type === "date") { return "date"; }
    if (f.type === "number") { return "number"; }
    return "text";
  }

  /**
   * 敏感事实字段识别：只用于改变“问法”和风险提示，
   * 不读取、不输出任何已有值。
   */
  function sensitivityOf(field) {
    var f = normalizeField(field);
    var blob = [f.key, f.label, f.help, f.hint].join(" ").toLowerCase();
    if (/密码|口令|验证码|短信码|支付密码/.test(blob)) { return "secret"; }
    if (/身份证|证件号|证件号码|残疾证号|护照号|社保号|军官证/.test(blob)) { return "id"; }
    if (/银行卡|银行账号|收款账户|开户行|卡号|账号/.test(blob)) { return "bank"; }
    if (/手机|电话|联系方式|联系电话|座机/.test(blob)) { return "phone"; }
    if (/邮箱|电子邮箱|电子邮件/.test(blob)) { return "email"; }
    if (/住址|地址|居住地|户籍地|户籍地址|邮寄地址/.test(blob)) { return "address"; }
    return "";
  }

  function detectUnit(field) {
    var f = normalizeField(field);
    var m = f.label.match(/[（(]([^）)]{1,10})[）)]\s*$/);
    if (m) {
      var unit = m[1].replace(/必填|选填|可填|单位/g, "").trim();
      if (unit && unit.length <= 8) { return unit; }
    }
    m = f.label.match(/(万元|元|岁|人|平方米|平米|公斤|千克|个月|天|年|次|件|户)$/);
    if (m) { return m[1]; }

    var text = (f.help || "") + " " + (f.hint || "");
    m = text.match(/单位\s*[:：]\s*([^\s，。；、]{1,8})/);
    if (m) { return m[1]; }
    return "";
  }

  function dateFormatHint(field) {
    var f = normalizeField(field);
    var rules = f.validation || [];
    for (var i = 0; i < rules.length; i++) {
      var source = toStr(rules[i].source);
      if (source.indexOf("\\d{4}") >= 0 && source.indexOf("-") >= 0) {
        return "请按“年-月-日”写，例如 2026-12-05。";
      }
      if (source.indexOf("\\d{8}") >= 0) {
        return "请按 8 位数字写，例如 20261205。";
      }
      if (/年.*月.*日/.test(source)) {
        return "请按原表的“年/月/日”格式写。";
      }
    }
    if (/格式|YYYY|年.*月.*日/.test((f.help || "") + " " + (f.hint || ""))) {
      return "请按原表要求的格式写清年月日。";
    }
    return "请写清年月日。";
  }

  function rangeText(f) {
    if (f.min != null && f.max != null) { return "允许范围：" + f.min + " 到 " + f.max + "。"; }
    if (f.min != null) { return "不能小于 " + f.min + "。"; }
    if (f.max != null) { return "不能大于 " + f.max + "。"; }
    return "";
  }

  function buildQuestion(f, answerType, sensitivity, options) {
    var label = "「" + f.label + "」";

    if (sensitivity === "secret") {
      return label + "涉及密码或验证码，不能通过求助卡询问，请本人自己填写。";
    }
    if (sensitivity === "id") {
      return label + "需要填写哪一种号码？应该从哪份材料的什么位置找到？";
    }
    if (sensitivity === "phone") {
      return label + "需要填写谁的电话号码？应该从哪份材料或哪里找到？";
    }
    if (sensitivity === "bank") {
      return label + "需要填写哪一种账户号码？应该从哪份材料的什么位置找到？";
    }
    if (sensitivity === "email") {
      return label + "需要填写哪一个邮箱？应该从哪份材料或哪里找到？";
    }
    if (sensitivity === "address") {
      return label + "需要填写哪个地址？应该以哪份材料上的地址为准？";
    }

    if (answerType === "singleChoice") {
      return label + "应该选哪一项？请从下面原表给出的选项里选一项。";
    }
    if (answerType === "multiChoice") {
      return label + "可以选一项或多项。请只按你了解的事实回答；涉及本人意愿的，不要替本人决定。";
    }
    if (answerType === "yesNo") {
      var a = options[0] ? options[0].label : "是";
      var b = options[1] ? options[1].label : "否";
      return label + "应该选「" + a + "」还是「" + b + "」？";
    }
    if (answerType === "date") {
      return label + "具体是哪一年、哪一月、哪一日？" + dateFormatHint(f);
    }
    if (answerType === "number") {
      var parts = [label + "应该填多少？"];
      var range = rangeText(f);
      if (range) { parts.push(range); }
      if (f.step === 1) { parts.push("只填整数。"); }
      else if (f.step != null && f.step > 0) { parts.push("数值需按 " + f.step + " 的步长填写。"); }

      var unit = detectUnit(f);
      if (unit) {
        parts.push("数值只填数字，不要带单位；单位是「" + unit + "」，可以在回答时单独说明。");
      } else {
        parts.push("数值只填数字；如果需要单位，请在回答里单独说明，不要把单位和数字混在一起。");
      }
      return parts.join("");
    }

    return label + "这一项需要填写什么？如果不知道，请直接说不确定，不要猜。";
  }

  function buildRequirement(f, answerType) {
    var raw = cleanText(f.help || f.hint || "", HELP_LIMITS.requirement);
    if (!raw) {
      return "原表没有说明清楚，建议向表单提供方确认。";
    }
    if (/待确认|未说明|不清楚|不明确|未标注|未写明/.test(raw)) {
      return "原表没有说明清楚，建议向表单提供方确认。";
    }
    if ((answerType === "singleChoice" || answerType === "multiChoice" || answerType === "yesNo") &&
        !f.options.length) {
      return "原表没有给出可选项，建议向表单提供方确认。";
    }
    return raw;
  }

  function buildRisk(f, answerType, sensitivity) {
    var parts = [];
    function push(text) {
      var item = cleanText(text, 120);
      if (item && parts.indexOf(item) < 0) { parts.push(item); }
    }

    if (f.required) { push("这一项必填，不能空着。"); }

    if (sensitivity === "secret") {
      push("不要通过求助卡发送密码、验证码或证件照片。");
    } else if (sensitivity) {
      push("不要通过求助卡发送证件照片或完整密码。");
      push("只需要说明从哪份材料、什么位置找到，不用把完整号码写出来。");
    }

    if (answerType === "singleChoice") { push("只能从原表给出的选项里选一项。"); }
    if (answerType === "multiChoice") { push("只能从原表给出的选项里选，可以选一项或多项。"); }
    if (answerType === "yesNo") { push("只能从原表给出的两个选项里选一个。"); }

    if (f.type === "number") {
      var range = rangeText(f);
      if (range) { push(range); }
      if (f.step === 1) { push("只填整数。"); }
      else if (f.step != null && f.step > 0) { push("数值需按 " + f.step + " 的步长填写。"); }
      var unit = detectUnit(f);
      if (unit) { push("填写时只写数字，单位（" + unit + "）单独说明。"); }
    }

    (f.validation || []).forEach(function (rule) {
      if (rule.rule === "non_empty") {
        if (!f.required) { push(rule.message || "这一项不能空着。"); }
      } else if (rule.rule === "pattern") {
        push(rule.message || "格式要符合原表要求。");
      } else if (rule.rule === "range") {
        push(rule.message || "数值要在原表允许的范围内。");
      } else if (rule.rule === "group_selected") {
        push(rule.message || "需要从原表给出的选项里选。");
      }
    });

    return clipCodePoints(parts.join(" "), HELP_LIMITS.risk);
  }

  /**
   * 生成发给联系人的安全字段项。
   * context 只读取 index / formFingerprint；
   * 即使误传 profile、answers、draftValue、image 等对象，也不会进入结果。
   */
  function buildSafeHelpItem(field, context) {
    var ctx = context || {};
    var f = normalizeField(field, ctx.index);
    var fp = fieldFingerprint(f);
    var sensitivity = sensitivityOf(f);
    var answerType = answerTypeOf(f);

    var options = f.options.slice(0, HELP_LIMITS.options).map(function (o, i) {
      return {
        optionId: "o" + (i + 1),
        label: cleanText(o.label, HELP_LIMITS.optionLabel) || ("选项" + (i + 1))
      };
    });

    var seed = fp + "|" + toStr(ctx.formFingerprint) + "|" +
      (Number.isInteger(ctx.index) ? ctx.index : 0);

    return {
      itemId: "help-" + digest(seed).slice(0, 12),
      label: cleanText(f.label, HELP_LIMITS.label) || "这一项",
      required: !!f.required,
      question: clipCodePoints(buildQuestion(f, answerType, sensitivity, options), HELP_LIMITS.question),
      requirement: buildRequirement(f, answerType),
      risk: buildRisk(f, answerType, sensitivity),
      answerType: answerType,
      options: options,
      fieldFingerprint: fp
    };
  }

  /* ---------- 隐私闸门（开发期 / 测试期） ---------- */

  function HelpPayloadError(code, message) {
    this.name = "HelpPayloadError";
    this.code = code;
    this.message = message;
  }
  HelpPayloadError.prototype = Object.create(Error.prototype);
  HelpPayloadError.prototype.constructor = HelpPayloadError;

  function normalizeKeyName(key) {
    return toStr(key).toLowerCase().replace(/[^a-z0-9]/g, "");
  }

  function isBannedKey(key) {
    var n = normalizeKeyName(key);
    if (!n) { return true; }
    if (BANNED_KEYS.indexOf(n) >= 0) { return true; }
    // 变体：profileName / userAnswers / ownerTokenValue 这类也要挡住
    if (n.indexOf("profile") >= 0) { return true; }
    if (n.indexOf("answers") >= 0) { return true; }
    if (n.indexOf("cookie") >= 0) { return true; }
    if (n.indexOf("token") >= 0) { return true; }
    if (n.indexOf("password") >= 0) { return true; }
    if (n.indexOf("bankcard") >= 0) { return true; }
    if (n.indexOf("idno") >= 0) { return true; }
    if (n.indexOf("dataurl") >= 0) { return true; }
    if (n.indexOf("draft") >= 0) { return true; }
    if (n.indexOf("ocr") >= 0) { return true; }
    return false;
  }

  function assertString(value, min, max, code, fieldName) {
    if (typeof value !== "string") {
      throw new HelpPayloadError("bad-type", fieldName + " 必须是字符串。");
    }
    var len = cpLength(value);
    if (len < min || len > max) {
      throw new HelpPayloadError("too-long", fieldName + " 长度必须在 " + min + "–" + max + " 之间。");
    }
    if (value.indexOf("\u0000") >= 0) {
      throw new HelpPayloadError("bad-text", fieldName + " 含空字符。");
    }
    if (/\bdata:[a-z0-9.+-]+\//i.test(value) || /;\s*base64\s*,/i.test(value)) {
      throw new HelpPayloadError("data-url", fieldName + " 含 data URL 或内嵌图片。");
    }
  }

  function scanBannedKeys(value, depth) {
    if (!value || typeof value !== "object") { return; }
    if (depth > 4) {
      throw new HelpPayloadError("too-deep", "payload 嵌套层级过深。");
    }
    if (Array.isArray(value)) {
      value.forEach(function (item) { scanBannedKeys(item, depth + 1); });
      return;
    }
    Object.keys(value).forEach(function (key) {
      if (isBannedKey(key)) {
        throw new HelpPayloadError("banned-key", "payload 出现禁止的键：" + key);
      }
      scanBannedKeys(value[key], depth + 1);
    });
  }

  /**
   * 隐私闸门：不通过就抛 HelpPayloadError。
   * 只按“键白名单 + 类型 + 长度 + data URL”判断，
   * 不会因为字段要求里出现 11 位格式示例就误杀。
   */
  function assertSafeHelpPayload(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new HelpPayloadError("not-object", "payload 必须是普通对象。");
    }

    scanBannedKeys(payload, 0);

    var keys = Object.keys(payload);
    SAFE_HELP_KEYS.forEach(function (key) {
      if (!Object.prototype.hasOwnProperty.call(payload, key)) {
        throw new HelpPayloadError("missing-key", "payload 缺少必需键：" + key);
      }
    });
    keys.forEach(function (key) {
      if (SAFE_HELP_KEYS.indexOf(key) < 0) {
        throw new HelpPayloadError("unexpected-key", "payload 出现未授权的键：" + key);
      }
    });

    assertString(payload.itemId, 6, HELP_LIMITS.itemId, "bad-item-id", "itemId");
    if (!/^[a-z0-9][a-z0-9-]{5,63}$/.test(payload.itemId)) {
      throw new HelpPayloadError("bad-item-id", "itemId 只能是安全短 ID。");
    }
    assertString(payload.label, 1, HELP_LIMITS.label, "too-long", "label");
    if (typeof payload.required !== "boolean") {
      throw new HelpPayloadError("bad-type", "required 必须是布尔值。");
    }
    assertString(payload.question, 1, HELP_LIMITS.question, "too-long", "question");
    assertString(payload.requirement, 0, HELP_LIMITS.requirement, "too-long", "requirement");
    assertString(payload.risk, 0, HELP_LIMITS.risk, "too-long", "risk");

    if (!ANSWER_TYPES[payload.answerType]) {
      throw new HelpPayloadError("bad-answer-type", "answerType 不在允许范围内。");
    }

    if (!Array.isArray(payload.options)) {
      throw new HelpPayloadError("bad-option", "options 必须是数组。");
    }
    if (payload.options.length > HELP_LIMITS.options) {
      throw new HelpPayloadError("too-many-options", "options 超过数量上限。");
    }
    var seenIds = {};
    payload.options.forEach(function (opt, i) {
      if (!opt || typeof opt !== "object" || Array.isArray(opt)) {
        throw new HelpPayloadError("bad-option", "options[" + i + "] 必须是对象。");
      }
      var optKeys = Object.keys(opt);
      if (optKeys.length !== SAFE_OPTION_KEYS.length) {
        throw new HelpPayloadError("bad-option", "options[" + i + "] 键数量不合法。");
      }
      SAFE_OPTION_KEYS.forEach(function (k) {
        if (!Object.prototype.hasOwnProperty.call(opt, k)) {
          throw new HelpPayloadError("bad-option", "options[" + i + "] 缺少 " + k);
        }
      });
      if (!/^o\d{1,2}$/.test(opt.optionId)) {
        throw new HelpPayloadError("bad-option", "options[" + i + "].optionId 不合法。");
      }
      if (seenIds[opt.optionId]) {
        throw new HelpPayloadError("duplicate-option", "optionId 重复：" + opt.optionId);
      }
      seenIds[opt.optionId] = 1;
      assertString(opt.label, 1, HELP_LIMITS.optionLabel, "too-long", "options[" + i + "].label");
    });

    assertString(payload.fieldFingerprint, 0, 64, "bad-fingerprint", "fieldFingerprint");
    if (!/^[0-9a-f]{16}$/.test(payload.fieldFingerprint)) {
      throw new HelpPayloadError("bad-fingerprint", "fieldFingerprint 必须是 16 位十六进制。");
    }

    var json;
    try { json = JSON.stringify(payload); } catch (e) {
      throw new HelpPayloadError("not-serializable", "payload 不能序列化。");
    }
    if (json.length > 8192) {
      throw new HelpPayloadError("too-large", "payload 超过总长度上限。");
    }
    return true;
  }

  /* ---------- 6. 状态机 ---------- */

  function nextItemState(currentState, event, options) {
    var from = toStr(currentState);
    var ev = toStr(event);

    if (!TRANSITIONS[from]) {
      return { ok: false, state: from, changed: false, error: "unknown-state", from: from, event: ev };
    }
    if (!EVENTS[ev]) {
      return { ok: false, state: from, changed: false, error: "unknown-event", from: from, event: ev };
    }

    var table = TRANSITIONS[from];
    if (Object.prototype.hasOwnProperty.call(table, ev)) {
      var target = table[ev];
      if (target === "@reopen") {
        target = (options && options.hasReply) ? STATES.REPLIED : STATES.SENT;
      }
      if (target === from) {
        return { ok: true, state: from, changed: false, idempotent: true, from: from, event: ev };
      }
      return { ok: true, state: target, changed: true, from: from, event: ev };
    }

    var ignored = IGNORED[from];
    if (ignored && ignored[ev]) {
      return { ok: true, state: from, changed: false, ignored: true, from: from, event: ev };
    }

    return {
      ok: false,
      state: from,
      changed: false,
      error: "illegal-transition",
      from: from,
      event: ev
    };
  }

  /* ---------- 7. 待问项 ---------- */

  function createDeferredItem(options) {
    var opts = options || {};
    var field = normalizeField(opts.field, opts.index);
    var now = Number.isFinite(opts.now) ? opts.now : Date.now();
    var formFp = toStr(opts.formFingerprint);
    if (!formFp && opts.schema) { formFp = formFingerprint(opts.schema); }

    var draft = null;
    if (isFilled(field, opts.draftValue)) {
      draft = clone(opts.draftValue);
    }

    var item = {
      id: toStr(opts.id) || ("defer-" + digest(field.key + "|" + fieldFingerprint(field) + "|" + now).slice(0, 12)),
      fieldKey: field.key,
      fieldFingerprint: fieldFingerprint(field),
      formFingerprint: formFp,
      index: Number.isInteger(opts.index) ? opts.index : 0,
      label: field.label,
      type: field.type,
      required: field.required,
      help: field.help,
      hint: field.hint,
      options: clone(field.options),
      state: STATES.DEFERRED,
      draftValue: draft,
      reply: null,
      createdAt: now,
      updatedAt: now,
      timestamps: { createdAt: now, deferredAt: now, updatedAt: now },
      history: [{ event: EVENTS.DEFER, at: now, from: STATES.NORMAL, to: STATES.DEFERRED }],
      lastEvent: EVENTS.DEFER
    };
    if (opts.radarContext && typeof opts.radarContext === "object") {
      var radar = opts.radarContext;
      item.radarContext = {
        expectedMaterial: toStr(radar.expectedMaterial).slice(0, 30),
        valueType: toStr(radar.valueType).slice(0, 20),
        ruleSummary: toStr(radar.ruleSummary).slice(0, 80),
        failureCode: toStr(radar.failureCode).slice(0, 40),
        attemptStatus: toStr(radar.attemptStatus).slice(0, 20),
        confidenceLevel: toStr(radar.confidenceLevel).slice(0, 12),
        formatValid: !!radar.formatValid,
        materialTypeMatched: !!radar.materialTypeMatched
      };
    }
    return item;
  }

  function setDraft(item, value) {
    var next = clone(item);
    next.draftValue = isFilled({ type: next.type }, value) ? clone(value) : null;
    next.updatedAt = Number.isFinite(arguments[2]) ? arguments[2] : next.updatedAt;
    return next;
  }

  /**
   * 安全投影：给求助卡/服务端的唯一形状。
   * 绝不带 draftValue、reply、时间戳、原始索引或任何其它字段的答案。
   */
  function toCardItem(item, question) {
    var it = item || {};
    return {
      fieldKey: toStr(it.fieldKey),
      fieldFingerprint: toStr(it.fieldFingerprint),
      formFingerprint: toStr(it.formFingerprint),
      label: clip(it.label, 80),
      type: TYPES[it.type] ? it.type : "text",
      required: !!it.required,
      help: clip(it.help || it.hint || "", 400),
      options: (Array.isArray(it.options) ? it.options : []).slice(0, 12).map(function (o) {
        return { value: clip(o && o.value, 60), label: clip(o && o.label, 60) };
      }).filter(function (o) { return o.value && o.label; }),
      question: clip(question, 200)
    };
  }

  /* ---------- 8. 事件应用（含时间戳与守卫） ---------- */

  function fail(item, error, extra) {
    return Object.assign({
      ok: false,
      changed: false,
      item: item,
      error: error
    }, extra || {});
  }

  function applyItemEvent(item, event, context) {
    var ctx = context || {};
    var now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
    var ev = toStr(event);

    if (!item || !item.state || !TRANSITIONS[item.state]) {
      return fail(item || null, "invalid-item");
    }
    var base = clone(item);

    var hasReply = !!base.reply || !!ctx.hasReply;
    var transition = nextItemState(base.state, ev, { hasReply: hasReply });
    if (!transition.ok) {
      return fail(base, transition.error, { from: base.state, event: ev });
    }

    // 已终结状态：卡片级事件显式忽略，不再校验回复内容
    if (transition.ignored) {
      return { ok: true, changed: false, item: base, reason: "terminal-state" };
    }

    var replyUpdated = (ev === EVENTS.REPLY_RECEIVED && base.state === STATES.REPLIED);
    if (!transition.changed && !replyUpdated) {
      return {
        ok: true,
        changed: false,
        item: base,
        reason: transition.idempotent ? "idempotent" : "no-change"
      };
    }

    /* REPLY_RECEIVED：必须有非空回复；同一 rev 视为重复提交，更旧 rev 拒绝 */
    if (ev === EVENTS.REPLY_RECEIVED) {
      var reply = ctx.reply;
      if (!reply || !isFilled({ type: "text" }, reply.value)) {
        return fail(base, "reply-empty");
      }
      var rev = Number.isFinite(reply.rev)
        ? Math.max(1, Math.floor(reply.rev))
        : (base.reply ? base.reply.rev + 1 : 1);
      if (base.reply) {
        if (rev === base.reply.rev) {
          return { ok: true, changed: false, item: base, reason: "duplicate-reply" };
        }
        if (rev < base.reply.rev) { return fail(base, "stale-reply"); }
      }
    }

    /* ACCEPT / REJECT 必须先有回复；带 rev 时必须与当前回复一致 */
    if (ev === EVENTS.ACCEPT || ev === EVENTS.REJECT) {
      if (!base.reply) { return fail(base, "no-reply"); }
      if (ctx.replyRev != null && Number(ctx.replyRev) !== base.reply.rev) {
        return fail(base, "stale-reply");
      }
    }

    /* 字段规则没变时，FIELD_CHANGED 不清空待问项 */
    var fp = ctx.fieldFingerprint;
    if (!fp && ctx.field) { fp = fieldFingerprint(ctx.field); }
    if (ev === EVENTS.FIELD_CHANGED && fp && fp === base.fieldFingerprint) {
      return { ok: true, changed: false, item: base, reason: "fingerprint-unchanged" };
    }

    /* 本人说“我填了”，但值其实还是空：不跳状态 */
    if (ev === EVENTS.MANUAL_FILL && ctx.value !== undefined &&
        !isFilled({ type: base.type }, ctx.value)) {
      return { ok: true, changed: false, item: base, reason: "value-empty" };
    }

    var next = clone(base);
    next.state = transition.state;
    next.updatedAt = now;
    next.lastEvent = ev;
    next.timestamps = next.timestamps || { createdAt: next.createdAt };
    next.timestamps.updatedAt = now;

    var stampKey = EVENT_TIMESTAMP_KEY[ev];
    if (stampKey) { next.timestamps[stampKey] = now; }

    next.history = (Array.isArray(base.history) ? base.history : [])
      .slice(-11)
      .concat([{ event: ev, at: now, from: base.state, to: transition.state }]);

    if (ev === EVENTS.REPLY_RECEIVED) {
      var revOut = Number.isFinite(ctx.reply.rev)
        ? Math.max(1, Math.floor(ctx.reply.rev))
        : (base.reply ? base.reply.rev + 1 : 1);
      next.reply = {
        value: clip(ctx.reply.value, 500),
        from: clip(ctx.reply.from || "家人", 40),
        at: Number.isFinite(ctx.reply.at) ? ctx.reply.at : now,
        rev: revOut
      };
    }

    if (ev === EVENTS.ACCEPT) {
      next.acceptedRev = base.reply ? base.reply.rev : null;
    }
    if (ev === EVENTS.REJECT) {
      next.rejectedRev = base.reply ? base.reply.rev : null;
    }
    if (ev === EVENTS.FIELD_CHANGED && transition.state === STATES.SUPERSEDED) {
      next.invalidReason = "field-changed";
      if (fp) { next.observedFieldFingerprint = fp; }
    }
    if (ev === EVENTS.MANUAL_FILL && transition.state === STATES.SUPERSEDED) {
      next.invalidReason = "manual-fill";
    }

    return {
      ok: true,
      changed: true,
      item: next,
      from: base.state,
      to: transition.state
    };
  }

  /* ---------- 9. 进度统计 ---------- */

  function summarizeProgress(items) {
    var list = Array.isArray(items) ? items : [];
    var byState = {};
    STATE_LIST.forEach(function (s) { byState[s] = 0; });

    list.forEach(function (it) {
      var s = it && it.state;
      if (Object.prototype.hasOwnProperty.call(byState, s)) {
        byState[s] += 1;
      } else {
        byState.unknown = (byState.unknown || 0) + 1;
      }
    });

    return {
      total: list.length,
      byState: byState,
      normal: byState.normal,
      deferred: byState.deferred,
      sent: byState.sent,
      replied: byState.replied,
      confirming: byState.confirming,
      accepted: byState.accepted,
      rejected: byState.rejected,
      superseded: byState.superseded,
      expired: byState.expired,
      closed: byState.closed,
      // 待回复：已经进入求助卡、还没有任何回复
      awaitingReply: byState.sent,
      // 已回复待本人处理：已回复 + 正在回读
      pendingConfirm: byState.replied + byState.confirming,
      // 仍需要本人或家人推进的项（不含已完成、已失效）
      pending: byState.deferred + byState.sent + byState.replied +
        byState.confirming + byState.rejected
    };
  }

  var Defer = {
    STATES: STATES,
    STATE_LIST: STATE_LIST,
    STATE_LABELS: STATE_LABELS,
    EVENTS: EVENTS,
    EVENT_LIST: EVENT_LIST,

    normalizeField: normalizeField,
    fieldFingerprint: fieldFingerprint,
    formFingerprint: formFingerprint,
    isFilled: isFilled,
    maskValue: maskValue,
    displayValue: displayValue,

    ANSWER_TYPES: ANSWER_TYPES,
    HELP_LIMITS: HELP_LIMITS,
    buildSafeHelpItem: buildSafeHelpItem,
    assertSafeHelpPayload: assertSafeHelpPayload,
    HelpPayloadError: HelpPayloadError,

    nextItemState: nextItemState,
    createDeferredItem: createDeferredItem,
    setDraft: setDraft,
    toCardItem: toCardItem,
    applyItemEvent: applyItemEvent,
    summarizeProgress: summarizeProgress
  };

  global.MingluDeferCore = Defer;
  if (typeof module === "object" && module.exports) {
    module.exports = Defer;
  }
})(typeof window !== "undefined" ? window : globalThis);