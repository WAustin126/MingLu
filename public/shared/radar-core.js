/* ============================================================
   明路 · 材料雷达纯逻辑（radar-core.js）

   这一层不碰 DOM、不碰摄像头、不发网络请求，只做：
   - 字段配置校验与规范化（前端和服务端共用同一份规则）
   - 规则版本哈希（FNV-1a，用于前后端核对字段规则是否一致）
   - 候选值格式校验、可信度与冲突判断（低可信 / 来源不明 / 冲突不可写）
   - 取景质量指标计算与“每次只提示一个动作”的引导选择
   - 候选答案回读文案

   浏览器挂 window.MingluRadarCore；Node 同时 module.exports 供测试与
   server.js 复用，避免前后端各写一套配置规则。
   ============================================================ */
(function (global) {
  "use strict";

  var MATERIAL_TYPES = {
    id_card: "居民身份证",
    bank_card: "银行卡",
    proof_material: "证明材料"
  };
  var VALUE_TYPES = {
    text: 1,
    id_number: 1,
    bank_number: 1,
    digits: 1,
    date: 1
  };
  var MIN_REGIONS = {
    label_block: "标签及紧邻区域",
    value_line: "同一行取值区域",
    document_region: "整份材料可见区域"
  };
  var FORBIDDEN_CONTENT = {
    name: 1,
    id_number: 1,
    bank_number: 1,
    phone: 1,
    address: 1,
    photo: 1,
    other_fields: 1
  };
  var CONFLICT_FLAGS = {
    SOURCE_AMBIGUOUS: 1,
    FORMAT_MISMATCH: 1,
    MULTIPLE_VALUES: 1,
    MATERIAL_MISMATCH: 1,
    LOW_QUALITY: 1,
    LABEL_MISMATCH: 1,
    OTHER_CONFLICT: 1
  };
  var CONFIDENCE_RANK = { high: 3, medium: 2, low: 1 };
  var DEFAULT_MIN_CONFIDENCE = "high";
  var DEFAULT_PATTERNS = {
    id_number: "^\\d{17}[\\dXx]$",
    bank_number: "^\\d{16,19}$",
    digits: "^\\d+$",
    date: "^\\d{4}-\\d{2}-\\d{2}$"
  };
  var DEFAULT_MESSAGES = {
    id_number: "身份证号应为 18 位，末位可能是 X。",
    bank_number: "银行卡号应为 16 至 19 位数字。",
    digits: "这一项只能填数字。",
    date: "日期格式应为年-月-日，例如 1949-10-01。",
    text: "这一项不能为空。"
  };
  var MAX_TEXT = 2000;

  function has(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function toStr(value) {
    return value == null ? "" : String(value);
  }

  function cleanText(value, max) {
    var text = toStr(value).replace(/[\u0000-\u001F\u007F]/g, " ").trim();
    if (text.length > max) { text = text.slice(0, max); }
    return text;
  }

  function uniqueStrings(list, allowed, maxItems, maxLen) {
    var out = [];
    if (!Array.isArray(list)) { return out; }
    list.slice(0, maxItems).forEach(function (item) {
      var text = cleanText(item, maxLen);
      if (!text || out.indexOf(text) >= 0) { return; }
      if (allowed && !allowed[text]) { return; }
      out.push(text);
    });
    return out;
  }

  function intOrNull(value, min, max) {
    if (value === null || value === undefined || value === "") { return null; }
    var n = Number(value);
    if (!Number.isFinite(n) || Math.floor(n) !== n) { return null; }
    if (n < min || n > max) { return null; }
    return n;
  }

  function compilePattern(source) {
    if (!source) { return null; }
    try {
      return new RegExp(source);
    } catch (e) {
      return null;
    }
  }

  /**
   * 把字段里的 radar 配置规范成固定结构。
   * 返回 null 表示这个字段不支持材料雷达。
   * 只保留白名单键，未知内容一律丢弃。
   */
  function normalizeConfig(raw) {
    if (!isPlainObject(raw)) { return null; }
    if (raw.enabled === false) { return null; }
    if (raw.enabled !== true) { return null; }

    var materials = uniqueStrings(raw.materialTypes, MATERIAL_TYPES, 3, 30);
    if (!materials.length) { return null; }

    var labels = uniqueStrings(raw.targetLabels, null, 8, 30);
    if (!labels.length) { return null; }

    var valueType = cleanText(raw.valueType, 20) || "text";
    if (!VALUE_TYPES[valueType]) { valueType = "text"; }

    var format = isPlainObject(raw.format) ? raw.format : {};
    var pattern = cleanText(format.pattern, 180);
    if (pattern && !compilePattern(pattern)) { pattern = ""; }
    if (!pattern && DEFAULT_PATTERNS[valueType]) { pattern = DEFAULT_PATTERNS[valueType]; }
    var minLength = intOrNull(format.minLength, 0, 128);
    var maxLength = intOrNull(format.maxLength, 0, 128);
    if (minLength !== null && maxLength !== null && minLength > maxLength) {
      var swap = minLength; minLength = maxLength; maxLength = swap;
    }
    if (valueType === "id_number") {
      minLength = 18;
      maxLength = 18;
    }
    if (valueType === "bank_number") {
      if (minLength === null) { minLength = 16; }
      if (maxLength === null) { maxLength = 19; }
    }
    var message = cleanText(format.message, 80) || DEFAULT_MESSAGES[valueType] || "";
    var normalizedFormat = {};
    if (pattern) { normalizedFormat.pattern = pattern; }
    if (minLength !== null) { normalizedFormat.minLength = minLength; }
    if (maxLength !== null) { normalizedFormat.maxLength = maxLength; }
    if (message) { normalizedFormat.message = message; }

    var minRegion = cleanText(raw.minRegion, 30);
    if (!MIN_REGIONS[minRegion]) { minRegion = "label_block"; }

    var forbidden = uniqueStrings(raw.forbiddenContent, FORBIDDEN_CONTENT, 8, 30);
    if (!forbidden.length) {
      forbidden = ["phone", "address", "photo", "other_fields"];
    }
    // 目标本身不能同时出现在禁止项里，避免配置自相矛盾。
    var targetKey = valueType === "id_number" ? "id_number" :
      valueType === "bank_number" ? "bank_number" : "name";
    forbidden = forbidden.filter(function (item) { return item !== targetKey; });

    var minConfidence = cleanText(raw.minConfidence, 12);
    if (!CONFIDENCE_RANK[minConfidence]) { minConfidence = DEFAULT_MIN_CONFIDENCE; }

    return {
      enabled: true,
      materialTypes: materials,
      targetLabels: labels,
      valueType: valueType,
      format: normalizedFormat,
      minRegion: minRegion,
      forbiddenContent: forbidden,
      minConfidence: minConfidence,
      blockOnConflict: raw.blockOnConflict !== false
    };
  }

  function resolveFieldConfig(field) {
    if (!field || typeof field !== "object") { return null; }
    var config = normalizeConfig(field.radar);
    if (!config) { return null; }
    return {
      fieldId: cleanText(field.key, 80),
      fieldLabel: cleanText(field.label, 80),
      config: config,
      ruleVersion: ruleVersion(config)
    };
  }

  function canonicalJson(value) {
    if (Array.isArray(value)) {
      return "[" + value.map(canonicalJson).join(",") + "]";
    }
    if (isPlainObject(value)) {
      var keys = Object.keys(value).sort();
      return "{" + keys.map(function (key) {
        return JSON.stringify(key) + ":" + canonicalJson(value[key]);
      }).join(",") + "}";
    }
    return JSON.stringify(value);
  }

  function fnv1a(text) {
    var hash = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16).padStart(8, "0");
  }

  function ruleVersion(config) {
    var normalized = normalizeConfig(config) || config;
    return "r1-" + fnv1a(canonicalJson(normalized));
  }

  function normalizeLabel(text) {
    return toStr(text).replace(/[\s:：()（）【】\[\]·,，.。]/g, "").toLowerCase();
  }

  function labelMatches(sourceLabel, targetLabels) {
    var source = normalizeLabel(sourceLabel);
    if (!source) { return false; }
    return (targetLabels || []).some(function (label) {
      var target = normalizeLabel(label);
      if (!target) { return false; }
      return source === target || source.indexOf(target) >= 0 || target.indexOf(source) >= 0;
    });
  }

  function evaluateFormat(config, value) {
    var text = toStr(value).trim();
    if (!text) {
      return { valid: false, reason: "EMPTY" };
    }
    var format = (config && config.format) || {};
    if (format.minLength != null && text.length < format.minLength) {
      return { valid: false, reason: "TOO_SHORT" };
    }
    if (format.maxLength != null && text.length > format.maxLength) {
      return { valid: false, reason: "TOO_LONG" };
    }
    if (format.pattern) {
      var re = compilePattern(format.pattern);
      if (!re || !re.test(text)) {
        return { valid: false, reason: "PATTERN" };
      }
    }
    if (config && config.valueType === "date") {
      var m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) { return { valid: false, reason: "DATE" }; }
      var date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
      if (date.getUTCFullYear() !== Number(m[1]) ||
          date.getUTCMonth() !== Number(m[2]) - 1 ||
          date.getUTCDate() !== Number(m[3])) {
        return { valid: false, reason: "DATE" };
      }
    }
    return { valid: true, reason: "" };
  }

  function sanitizeConflictFlags(raw) {
    var out = [];
    if (!Array.isArray(raw)) { return out; }
    raw.slice(0, 8).forEach(function (flag) {
      var code = cleanText(flag, 40).toUpperCase();
      if (!code) { return; }
      if (!CONFLICT_FLAGS[code]) { code = "OTHER_CONFLICT"; }
      if (out.indexOf(code) < 0) { out.push(code); }
    });
    return out;
  }

  function confidenceRank(level) {
    return CONFIDENCE_RANK[level] || 0;
  }

  /**
   * 判断 provider 返回能不能写入正式字段。
   * 注意：即使 writable=true，也始终 needsUserConfirmation=true。
   */
  function evaluateCandidate(raw, config, context) {
    var ctx = context || {};
    var fieldId = cleanText(ctx.fieldId, 80);
    var provider = cleanText(ctx.provider, 30);
    var base = {
      fieldId: fieldId,
      candidateValue: null,
      sourceLabel: "",
      sourceLocationDescription: "",
      confidenceLevel: "low",
      formatValid: false,
      materialTypeMatched: false,
      conflictFlags: [],
      needsUserConfirmation: false,
      writable: false,
      provider: provider
    };

    if (!isPlainObject(raw)) {
      base.reason = "BAD_PROVIDER_OUTPUT";
      return { found: false, result: base };
    }
    if (raw.multipleCandidates === true) {
      base.reason = "MULTIPLE_CANDIDATES";
      return { found: false, result: base };
    }
    if (raw.materialTypeMatched === false) {
      base.reason = "MATERIAL_MISMATCH";
      return { found: false, result: base };
    }

    var value = cleanText(raw.candidateValue, 160);
    if (!value) {
      base.reason = "NOT_FOUND";
      return { found: false, result: base };
    }

    var sourceLabel = cleanText(raw.sourceLabel, 40);
    var location = cleanText(raw.sourceLocationDescription, 80);
    var confidence = cleanText(raw.confidenceLevel, 12).toLowerCase();
    if (!CONFIDENCE_RANK[confidence]) { confidence = "low"; }

    var format = evaluateFormat(config, value);
    var conflicts = sanitizeConflictFlags(raw.conflictFlags);
    if (!format.valid && conflicts.indexOf("FORMAT_MISMATCH") < 0) {
      conflicts.push("FORMAT_MISMATCH");
    }
    if (!sourceLabel) {
      if (conflicts.indexOf("SOURCE_AMBIGUOUS") < 0) { conflicts.push("SOURCE_AMBIGUOUS"); }
    } else if (!labelMatches(sourceLabel, config.targetLabels)) {
      if (conflicts.indexOf("LABEL_MISMATCH") < 0) { conflicts.push("LABEL_MISMATCH"); }
      if (conflicts.indexOf("SOURCE_AMBIGUOUS") < 0) { conflicts.push("SOURCE_AMBIGUOUS"); }
    }
    if (raw.qualityOk === false && conflicts.indexOf("LOW_QUALITY") < 0) {
      conflicts.push("LOW_QUALITY");
    }

    var meetsMin = confidenceRank(confidence) >= confidenceRank(config.minConfidence);
    var blockedByConflict = !!config.blockOnConflict && conflicts.length > 0;
    var writable = format.valid && meetsMin && !blockedByConflict;

    return {
      found: true,
      result: {
        fieldId: fieldId,
        candidateValue: value,
        sourceLabel: sourceLabel,
        sourceLocationDescription: location,
        confidenceLevel: confidence,
        formatValid: format.valid,
        materialTypeMatched: true,
        conflictFlags: conflicts,
        needsUserConfirmation: true,
        writable: writable,
        provider: provider
      }
    };
  }

  function confidenceLabel(level) {
    return level === "high" ? "高" : level === "medium" ? "中" : "低";
  }

  function maskForScreen(value) {
    var text = toStr(value);
    if (text.length <= 6) { return text; }
    var head = text.slice(0, 2);
    var tail = text.slice(-2);
    return head + new Array(Math.max(1, text.length - 3)).join("*") + tail;
  }

  function speechValue(value) {
    var text = toStr(value);
    if (/^\d{9,}$/.test(text)) {
      return text.replace(/(\d{4})(?=\d)/g, "$1 ").trim();
    }
    return text;
  }

  function riskText(result) {
    if (!result || !result.writable) {
      return "这个结果不够确定，不能直接写入。请重新听、重新找，或者自己填写。";
    }
    if (result.confidenceLevel === "medium") {
      return "可信程度中等，建议再听一遍或重新拍摄后再决定。";
    }
    return "可信程度高，但仍需要你本人确认后才会写入。";
  }

  function readbackText(fieldLabel, result) {
    if (!result) { return ""; }
    var where = result.sourceLocationDescription || "材料上";
    var source = result.sourceLabel || "没有看清标签";
    return "我在" + where + "「" + source + "」后面找到：" + speechValue(result.candidateValue) +
      "。这一项是" + (fieldLabel || "当前字段") + "。" +
      "可信程度" + confidenceLabel(result.confidenceLevel) + "。" +
      riskText(result) + "为了保护隐私，其他内容没有提取。要填进去吗？";
  }

  /* ---------------- 取景质量：纯指标计算与单动作引导 ---------------- */

  function clamp01(value) {
    if (!Number.isFinite(value)) { return 0; }
    return Math.max(0, Math.min(1, value));
  }

  /**
   * 从灰度帧计算质量指标。宽高至少 8×8。
   * prevGray 传上一帧灰度数组时，可计算稳定性。
   */
  function metricsFromGrayscale(gray, width, height, prevGray) {
    var w = Math.max(0, Math.floor(Number(width) || 0));
    var h = Math.max(0, Math.floor(Number(height) || 0));
    if (!gray || gray.length < w * h || w < 8 || h < 8) {
      return {
        present: false, brightness: 0, glare: 0, sharpness: 0,
        stability: 0, coverage: 0, centerX: 0, centerY: 0, tilt: 0,
        edgeDensity: 0
      };
    }

    var total = w * h;
    var sum = 0;
    var bright = 0;
    var glare = 0;
    var inkSum = 0;
    var inkX = 0;
    var inkY = 0;
    var edgeCount = 0;
    var gradSum = 0;
    var lapSum = 0;
    var lapSqSum = 0;
    var diffSum = 0;
    var hasPrev = prevGray && prevGray.length >= total;
    var angleBins = new Array(36);
    for (var b = 0; b < 36; b++) { angleBins[b] = 0; }

    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var i = y * w + x;
        var v = gray[i];
        sum += v;
        if (v > 150) { bright++; }
        if (v > 245) { glare++; }
        if (v < 105) {
          inkSum += (105 - v);
          inkX += x * (105 - v);
          inkY += y * (105 - v);
        }
        if (hasPrev) {
          diffSum += Math.abs(v - prevGray[i]);
        }
        if (x > 0 && y > 0 && x < w - 1 && y < h - 1) {
          var gx = gray[i + 1] - gray[i - 1];
          var gy = gray[i + w] - gray[i - w];
          var mag = Math.sqrt(gx * gx + gy * gy);
          gradSum += mag;
          if (mag > 28) {
            edgeCount++;
            var angle = Math.atan2(gy, gx);
            var bin = Math.floor(((angle + Math.PI) / Math.PI) * 36) % 36;
            angleBins[bin] += mag;
          }
          var lap = 4 * v - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
          lapSum += lap;
          lapSqSum += lap * lap;
        }
      }
    }

    var count = total;
    var brightness = clamp01((sum / count) / 255);
    var variance = Math.max(0, (lapSqSum / count) - Math.pow(lapSum / count, 2));
    var sharpness = clamp01(variance / 700);
    var stability = hasPrev ? clamp01(1 - (diffSum / count) / 28) : 1;
    var coverage = clamp01(bright / count);
    var centerX = inkSum > 0 ? clamp01((inkX / inkSum) / w) * 2 - 1 : 0;
    var centerY = inkSum > 0 ? clamp01((inkY / inkSum) / h) * 2 - 1 : 0;

    var dominantBin = -1;
    var dominantWeight = 0;
    var totalAngleWeight = 0;
    for (var k = 0; k < 36; k++) {
      totalAngleWeight += angleBins[k];
      if (angleBins[k] > dominantWeight) {
        dominantWeight = angleBins[k];
        dominantBin = k;
      }
    }
    var tilt = 0;
    if (dominantBin >= 0 && totalAngleWeight > 0 && dominantWeight / totalAngleWeight > 0.18) {
      var angleDeg = (dominantBin + 0.5) * 5 - 180; // -180..180
      var mod = ((angleDeg % 90) + 90) % 90;       // 0..90
      if (mod > 45) { mod -= 90; }                 // -45..45
      tilt = mod * Math.PI / 180;
    }

    var edgeDensity = edgeCount / count;
    var present = edgeDensity > 0.012 && brightness > 0.05;
    return {
      present: present,
      brightness: brightness,
      glare: clamp01(glare / count),
      sharpness: sharpness,
      stability: stability,
      coverage: coverage,
      centerX: centerX,
      centerY: centerY,
      tilt: tilt,
      edgeDensity: edgeDensity,
      gradientMean: gradSum / count
    };
  }

  var GUIDANCE_TEXT = {
    NO_MATERIAL: "把材料放进取景框里",
    MOVE_CLOSER: "请靠近一点",
    TOO_DARK: "光线有些暗",
    TOO_BRIGHT: "光线太亮，稍微避一避",
    GLARE: "有反光，稍微换个角度",
    BLURRY: "有点模糊，请拿稳手机",
    HOLD_STILL: "请稳一下，别晃",
    MOVE_LEFT: "请向左一点",
    MOVE_RIGHT: "请向右一点",
    MOVE_UP: "请向上一点",
    MOVE_DOWN: "请向下一点",
    TILTED: "请把材料放平一点",
    READY: "位置可以，我开始查找"
  };

  function pickGuidance(metrics) {
    var m = metrics || {};
    if (!m.present) { return "NO_MATERIAL"; }
    if ((m.brightness || 0) < 0.16) { return "TOO_DARK"; }
    if ((m.glare || 0) > 0.45 || (m.brightness || 0) > 0.94) { return "GLARE"; }
    if ((m.sharpness || 0) < 0.10) { return "BLURRY"; }
    if ((m.stability || 0) < 0.45) { return "HOLD_STILL"; }
    if (Math.abs(m.tilt || 0) > 0.22) { return "TILTED"; }
    if ((m.centerX || 0) > 0.30) { return "MOVE_LEFT"; }
    if ((m.centerX || 0) < -0.30) { return "MOVE_RIGHT"; }
    if ((m.centerY || 0) > 0.30) { return "MOVE_UP"; }
    if ((m.centerY || 0) < -0.30) { return "MOVE_DOWN"; }
    if ((m.coverage || 0) < 0.28) { return "MOVE_CLOSER"; }
    return "READY";
  }

  /**
   * 同一状态没有明显变化时不重复播报；返回 speak=false 时页面只更新文字。
   */
  function chooseGuidance(metrics, last, now, cooldownMs) {
    var code = pickGuidance(metrics);
    var at = Number.isFinite(now) ? now : Date.now();
    var changed = !last || last.code !== code;
    var speak = changed;
    if (!changed && last && at - last.at < (cooldownMs || 4000)) {
      speak = false;
    }
    return {
      code: code,
      text: GUIDANCE_TEXT[code],
      changed: changed,
      speak: speak,
      at: at
    };
  }

  var FAILURE_COPY = {
    NOT_FOUND: {
      title: "我没有找到这一项，不会替你猜。",
      text: "可以重新找一次，或者自己填写。找不到也可以先放着，之后再问人。"
    },
    LOW_CONFIDENCE: {
      title: "找到了，但不太确定，不能直接写入。",
      text: "请重新听一遍，或者重新拍一次；也可以自己填写。"
    },
    SOURCE_AMBIGUOUS: {
      title: "看到了相似的内容，但标签对不上。",
      text: "为了不填错，我不会写入。可以重新找，或自己核对后填写。"
    },
    FORMAT_MISMATCH: {
      title: "找到的内容和这一项的格式对不上。",
      text: "为了不填错，我不会写入。可以重新找，或自己核对后填写。"
    },
    MATERIAL_MISMATCH: {
      title: "这张材料和这一项需要的材料不一样。",
      text: "请换成对应的材料，或者自己填写。"
    },
    MULTIPLE_CANDIDATES: {
      title: "同一位置看到了不止一个候选。",
      text: "我不会替你选。可以重新拍清楚一点，或者自己核对后填写。"
    },
    SERVICE_NOT_CONFIGURED: {
      title: "材料识别服务还没有接通。",
      text: "这不是你的操作问题。现在可以手动填写，或者把这一项先放着。"
    },
    SERVICE_ERROR: {
      title: "这次识别没有完成，也没有写入。",
      text: "可以重新找一次，或者自己填写。"
    },
    TIMEOUT: {
      title: "这次识别等得太久了。",
      text: "没有写入任何内容。可以重新找一次，或者自己填写。"
    },
    FIELD_NOT_AUTHORIZED: {
      title: "这一项没有开放材料雷达。",
      text: "请手动填写，或者把这一项先放着。"
    },
    ATTEMPT_EXPIRED: {
      title: "这次识别结果已经失效。",
      text: "为了不写错，我没有填入。请重新找一次，或者自己填写。"
    },
    NETWORK: {
      title: "网络暂时断开，识别没有完成。",
      text: "填写进度还在。可以重试，也可以手动填写或先放着。"
    },
    CAMERA_DENIED: {
      title: "没有拿到摄像头权限。",
      text: "可以手动填写，或者把这一项先放着。"
    },
    CAMERA_PERMANENT: {
      title: "摄像头权限被系统记住了“不允许”。",
      text: "需要时，可以在浏览器的网站设置里把摄像头改回“允许”，再回来重试；不改也可以手动填写。"
    },
    CAMERA_BUSY: {
      title: "摄像头正被别的应用占用。",
      text: "可以先关掉别的相机应用，再重试；也可以手动填写。"
    },
    CAMERA_UNSUPPORTED: {
      title: "这个浏览器或这台设备不能用摄像头。",
      text: "可以手动填写，或者把这一项先放着。"
    },
    RULE_VERSION_MISMATCH: {
      title: "这张表的规则刚刚更新了。",
      text: "请刷新页面后再打开这一项；你的其他填写内容会从本机草稿恢复。"
    },
    RATE_LIMITED: {
      title: "试得有点频繁，先歇一会儿。",
      text: "可以过一分钟再试，也可以手动填写或先放着。"
    }
  };

  function failureCopy(reason) {
    return FAILURE_COPY[reason] || FAILURE_COPY.NOT_FOUND;
  }

  function deriveApiBase(pathname) {
    var path = toStr(pathname || "/");
    var match = path.match(/^(.*?)\/(?:user|help)(?:\/index\.html)?\/?$/);
    if (match) { return (match[1] || "") + "/api"; }
    return "/api";
  }

  var Core = {
    MATERIAL_TYPES: MATERIAL_TYPES,
    VALUE_TYPES: VALUE_TYPES,
    MIN_REGIONS: MIN_REGIONS,
    FORBIDDEN_CONTENT: FORBIDDEN_CONTENT,
    CONFLICT_FLAGS: CONFLICT_FLAGS,
    CONFIDENCE_RANK: CONFIDENCE_RANK,
    GUIDANCE_TEXT: GUIDANCE_TEXT,
    FAILURE_COPY: FAILURE_COPY,

    normalizeConfig: normalizeConfig,
    resolveFieldConfig: resolveFieldConfig,
    ruleVersion: ruleVersion,
    canonicalJson: canonicalJson,
    labelMatches: labelMatches,
    evaluateFormat: evaluateFormat,
    evaluateCandidate: evaluateCandidate,
    confidenceLabel: confidenceLabel,
    maskForScreen: maskForScreen,
    speechValue: speechValue,
    riskText: riskText,
    readbackText: readbackText,
    metricsFromGrayscale: metricsFromGrayscale,
    pickGuidance: pickGuidance,
    chooseGuidance: chooseGuidance,
    failureCopy: failureCopy,
    deriveApiBase: deriveApiBase
  };

  global.MingluRadarCore = Core;
  if (typeof module === "object" && module.exports) {
    module.exports = Core;
  }
})(typeof window !== "undefined" ? window : globalThis);