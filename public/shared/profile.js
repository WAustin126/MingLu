/**
 * 明路 · 我的信息（预存 + 一键填入匹配）
 *
 * 边界：
 *   - 只存当前浏览器 localStorage（键名 minglu.profile.v1），不上传、不发给任何人；
 *   - 匹配只做「预填建议」：命中同义词才填，拿不准的标「请核对」，不保证填对；
 *   - 单选/多选类字段只在选项里能对上时才填，不硬塞。
 */
(function (global) {
  "use strict";

  var KEY = "minglu.profile.v1";

  var FIELDS = [
    { key: "name", label: "姓名", type: "text", autocomplete: "name", placeholder: "与证件保持一致" },
    { key: "phone", label: "手机号", type: "tel", autocomplete: "tel", inputmode: "numeric", placeholder: "11 位手机号" },
    { key: "email", label: "电子邮箱", type: "email", autocomplete: "email", placeholder: "选填" },
    { key: "idType", label: "证件类型", type: "select", options: ["身份证", "残疾人证", "其他"] },
    { key: "idNo", label: "证件号码", type: "text", placeholder: "身份证号或残疾人证号" },
    { key: "address", label: "住址", type: "textarea", wide: true, placeholder: "省市区 + 详细地址" },
    { key: "emergency", label: "紧急联系人", type: "text", placeholder: "姓名和电话，例如：张三 13800000000" },
    { key: "bankCard", label: "收款账户", type: "text", wide: true, placeholder: "银行卡号（补贴类表单常用）" }
  ];

  /* 匹配规则：按顺序命中即停；neg 命中则跳过这一条 */
  var RULES = [
    { source: "emergency", re: /紧急联系人|紧急联络/ },
    { source: "idType", re: /证件类型|证件种类/ },
    { source: "idNo", re: /身份证|证件号|证件号码|残疾证号/, neg: /类型|有效期|签发/ },
    { source: "bankCard", re: /银行卡|银行账号|收款账户|账号/, neg: /开户行/ },
    { source: "phone", re: /手机|电话|联系方式|联系电话/, neg: /紧急|固定|座机/ },
    { source: "email", re: /邮箱|电子邮箱|邮件/, neg: /邮编/ },
    { source: "address", re: /地址|住址|居住地/, neg: /邮箱|邮编|电子|ip/i },
    { source: "name", re: /姓名|名字|称呼/, neg: /监护人|紧急|经办|代办|单位|机构/ }
  ];

  /* 同义词整词命中算「直接匹配」，其余算「请核对」 */
  var EXACT = {
    name: ["姓名", "名字", "称呼"],
    phone: ["手机号", "手机", "电话", "联系电话", "联系方式"],
    email: ["电子邮箱", "邮箱", "联系邮箱", "邮件地址"],
    idType: ["证件类型", "证件种类"],
    idNo: ["身份证号", "身份证号码", "证件号码", "证件号", "残疾证号"],
    address: ["住址", "地址", "家庭住址", "联系地址", "居住地址"],
    emergency: ["紧急联系人", "紧急联络人"],
    bankCard: ["银行卡号", "收款账户", "银行账号"]
  };

  function normalize(label) {
    return String(label || "")
      .replace(/[\s:：()（）【】\[\]·、,，。*＊]/g, "")
      .trim();
  }

  function get() {
    try {
      var raw = localStorage.getItem(KEY);
      var obj = raw ? JSON.parse(raw) : {};
      var out = {};
      FIELDS.forEach(function (f) { out[f.key] = String(obj[f.key] == null ? "" : obj[f.key]); });
      return out;
    } catch (e) {
      return {};
    }
  }

  function save(profile) {
    var clean = {};
    FIELDS.forEach(function (f) {
      clean[f.key] = String((profile && profile[f.key]) || "").trim();
    });
    localStorage.setItem(KEY, JSON.stringify(clean));
    return clean;
  }

  function clear() {
    try { localStorage.removeItem(KEY); } catch (e) { /* ignore */ }
  }

  function count(profile) {
    var p = profile || get();
    return FIELDS.filter(function (f) { return String(p[f.key] || "").trim(); }).length;
  }

  function mask(key, value) {
    var s = String(value == null ? "" : value);
    if (!s) { return ""; }
    if (key === "phone") { return s.replace(/(\d{3})\d{4}(\d{4})/, "$1****$2"); }
    if (key === "idNo" || key === "bankCard") {
      return s.length > 9 ? s.slice(0, 4) + " **** " + s.slice(-4) : s;
    }
    if (key === "email") { return s.replace(/^(.{2}).*(@.*)$/, "$1***$2"); }
    if (key === "emergency") { return s.replace(/(\d{3})\d{4}(\d{4})/, "$1****$2"); }
    return s;
  }

  /* 紧急联系人存的是「姓名 + 电话」一格；表单拆成两个字段时按需取一部分 */
  function emergencyPart(text, want) {
    var s = String(text || "");
    var m = s.match(/(1[3-9]\d{9})/);
    if (want === "phone") { return m ? m[1] : ""; }
    if (want === "name") {
      return m ? s.replace(m[1], "").replace(/[\s,，、:：;；]/g, "").trim() : s.trim();
    }
    return s.trim();
  }

  function optionValue(field, text) {
    var t = normalize(text);
    var opts = field.options || [];
    for (var i = 0; i < opts.length; i++) {
      var o = opts[i];
      if (normalize(o.value) === t || normalize(o.label) === t ||
        normalize(o.label).indexOf(t) >= 0 || t.indexOf(normalize(o.label)) >= 0) {
        return { value: o.value, label: o.label };
      }
    }
    return null;
  }

  /**
   * 返回 [{ field, value, source, confidence }]
   * 只返回能确定写入值的项。
   */
  function match(fields, profile) {
    var p = profile || get();
    var out = [];
    (fields || []).forEach(function (f) {
      var lab = normalize(f.label);
      var source = null;
      for (var i = 0; i < RULES.length; i++) {
        var r = RULES[i];
        if (r.re.test(lab) && !(r.neg && r.neg.test(lab))) { source = r.source; break; }
      }
      if (!source) {
        if (f.type === "tel") { source = "phone"; }
        else if (f.type === "email") { source = "email"; }
      }
      if (!source) { return; }
      var raw = String(p[source] || "").trim();
      if (!raw) { return; }
      if (source === "emergency") {
        if (/电话|手机|联系方式/.test(lab)) { raw = emergencyPart(raw, "phone"); }
        else if (/姓名|名字/.test(lab)) { raw = emergencyPart(raw, "name"); }
        if (!raw) { return; }
      }

      var value = raw;
      if (f.type === "radio" || f.type === "checkbox" || (f.options && f.options.length)) {
        var ov = optionValue(f, raw);
        if (!ov) { return; }
        if (f.type === "checkbox") { return; }
        value = ov.value;
      }
      var exact = (EXACT[source] || []).indexOf(lab) >= 0;
      out.push({
        field: f,
        source: source,
        value: value,
        confidence: exact ? "exact" : "fuzzy"
      });
    });
    return out;
  }

  global.MingluProfile = {
    KEY: KEY,
    FIELDS: FIELDS,
    get: get,
    save: save,
    clear: clear,
    count: count,
    mask: mask,
    match: match,
    normalize: normalize
  };
})(window);