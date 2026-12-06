/* ============================================================
   明路 · 材料雷达服务端领域逻辑（lib/radar.js）

   边界：
   - 只识别“当前表单、当前字段”。字段配置以服务端已发布表单库为准，
     客户端只传 formId / fieldId / ruleVersion，不传“要识别什么”的自由文本。
   - 图片只在内存中处理，不落盘、不写日志、不返回图片地址。
   - 返回体只含当前字段的最小结果，不含完整 OCR、其他字段、整张材料字段列表。
   - 真实 AI 未配置时返回明确的 503；mock 仅在显式环境变量下启用，绝不默认伪造成功。
   - 确认事件一次有效，确认后才允许前端写入正式字段。
   ============================================================ */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Core = require("../public/shared/radar-core");

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 500;
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;
const MAX_IMAGE_DATA_URL = 3.4 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const ATTEMPT_RE = /^[a-f0-9]{32}$/;

function providerError(code, message) {
  const err = new Error(message || code);
  err.name = "RadarProviderError";
  err.code = code;
  return err;
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function safeEqualHex(a, b) {
  const left = Buffer.from(String(a || ""), "hex");
  const right = Buffer.from(String(b || ""), "hex");
  if (left.length !== right.length || left.length === 0) { return false; }
  return crypto.timingSafeEqual(left, right);
}

function cleanText(value, max) {
  return String(value == null ? "" : value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, max);
}

function parseImage(dataUrl) {
  if (typeof dataUrl !== "string" || !dataUrl) {
    return { error: "INVALID_IMAGE", message: "缺少材料图片。" };
  }
  if (dataUrl.length > MAX_IMAGE_DATA_URL) {
    return { error: "IMAGE_TOO_LARGE", message: "这张照片太大了，请重新拍一张。" };
  }
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    return { error: "INVALID_IMAGE", message: "图片格式不支持，只接受 JPEG、PNG 或 WebP。" };
  }
  let buffer;
  try {
    buffer = Buffer.from(match[2].replace(/\s+/g, ""), "base64");
  } catch (e) {
    return { error: "INVALID_IMAGE", message: "图片内容读不出来。" };
  }
  if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
    return { error: "IMAGE_TOO_LARGE", message: "这张照片太大了，请重新拍一张。" };
  }
  const isJpeg = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  const isPng = buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 &&
    buffer[2] === 0x4e && buffer[3] === 0x47;
  const isWebp = buffer.length > 12 && buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP";
  if (!isJpeg && !isPng && !isWebp) {
    return { error: "INVALID_IMAGE", message: "图片内容不是有效的照片。" };
  }
  return { buffer, mime: match[1] };
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function loadPublishedSchemas(publicDir) {
  const schemas = [];
  let library = readJson(path.join(publicDir, "data", "library.json"));
  if (!library || !Array.isArray(library.forms)) {
    library = readJson(path.join(publicDir, "data", "library.seed.json"));
  }
  if (library && Array.isArray(library.forms)) {
    library.forms.forEach((entry) => {
      if (!entry || entry.published !== true) { return; }
      if (entry.schema && entry.schema.form && Array.isArray(entry.schema.fields)) {
        schemas.push(entry.schema);
      }
    });
  }
  const single = readJson(path.join(publicDir, "data", "published.schema.json"));
  if (single && single.schema && single.schema.form && Array.isArray(single.schema.fields)) {
    schemas.push(single.schema);
  }
  return schemas;
}

function findField(publicDir, formId, fieldId) {
  if (!ID_RE.test(formId) || !ID_RE.test(fieldId)) { return null; }
  const schemas = loadPublishedSchemas(publicDir);
  for (const schema of schemas) {
    if (String(schema.form.id || "") !== formId) { continue; }
    const field = schema.fields.find((item) => item && item.key === fieldId);
    if (!field) { return null; }
    const resolved = Core.resolveFieldConfig(field);
    if (!resolved) { return null; }
    return { schema, field, config: resolved.config, ruleVersion: resolved.ruleVersion };
  }
  return null;
}

function sanitizeQuality(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const out = {};
  ["brightness", "glare", "sharpness", "stability", "coverage", "centerX", "centerY", "tilt", "edgeDensity"]
    .forEach((key) => {
      const n = Number(source[key]);
      if (Number.isFinite(n)) { out[key] = Math.round(n * 1000) / 1000; }
    });
  if (typeof source.present === "boolean") { out.present = source.present; }
  return out;
}

function buildVisionPrompt(lookup) {
  const config = lookup.config;
  const formatLines = [];
  if (config.format.minLength != null) { formatLines.push("最少 " + config.format.minLength + " 个字符"); }
  if (config.format.maxLength != null) { formatLines.push("最多 " + config.format.maxLength + " 个字符"); }
  if (config.format.pattern) { formatLines.push("格式正则 " + config.format.pattern); }
  return [
    "你是政务材料字段识别器。只从图片中寻找当前字段的一个候选值。",
    "当前字段：" + String(lookup.field.label || lookup.field.key),
    "目标标签（只认这些标签）：" + config.targetLabels.join("、"),
    "预期材料类型：" + config.materialTypes.map((m) => Core.MATERIAL_TYPES[m] || m).join("、"),
    "允许处理区域：" + (Core.MIN_REGIONS[config.minRegion] || config.minRegion),
    "格式要求：" + (formatLines.join("；") || "按原样读取"),
    "禁止提取：" + config.forbiddenContent.join("、"),
    "",
    "只输出一个 JSON 对象，不要 Markdown，不要解释，结构必须是：",
    '{"candidateValue":"候选值或 null","sourceLabel":"值旁边的标签","sourceLocationDescription":"材料上的位置，例如右上角","confidenceLevel":"high|medium|low","materialTypeMatched":true,"conflictFlags":[],"multipleCandidates":false,"qualityOk":true}',
    "",
    "规则：",
    "1. 找不到、看不清、标签对不上时，candidateValue 必须是 null；绝对不要猜。",
    "2. 不输出完整 OCR，不输出其他字段，不输出证件照片或材料上的其他个人信息。",
    "3. 同一区域出现多个候选时 multipleCandidates=true，candidateValue 仍为 null。",
    "4. 材料类型不符合预期时 materialTypeMatched=false。",
    "5. confidenceLevel 只在证据明确时给 high；标签不清或位置不确定给 low。",
    "6. 只读当前区域，不根据常识补全缺失数字。"
  ].join("\n");
}

function createMockProvider(env) {
  const value = cleanText(env.MINGLU_RADAR_MOCK_VALUE, 160);
  return {
    name: "mock",
    configured: !!value,
    async recognize(input) {
      if (!value) { throw providerError("PROVIDER_NOT_CONFIGURED", "mock 未配置候选值"); }
      const delay = Math.max(0, Math.min(2000, Number(env.MINGLU_RADAR_MOCK_DELAY_MS) || 0));
      if (delay) { await new Promise((resolve) => setTimeout(resolve, delay)); }
      if (value === "__NOT_FOUND__") {
        return {
          candidateValue: null,
          sourceLabel: "",
          sourceLocationDescription: "",
          confidenceLevel: "low",
          materialTypeMatched: true,
          conflictFlags: [],
          multipleCandidates: false,
          qualityOk: true
        };
      }
      if (value === "__MULTIPLE__") {
        return {
          candidateValue: null,
          sourceLabel: input.config.targetLabels[0],
          sourceLocationDescription: "材料右上角",
          confidenceLevel: "low",
          materialTypeMatched: true,
          conflictFlags: ["MULTIPLE_VALUES"],
          multipleCandidates: true,
          qualityOk: true
        };
      }
      if (value === "__MISMATCH__") {
        return {
          candidateValue: null,
          sourceLabel: input.config.targetLabels[0],
          sourceLocationDescription: "材料右上角",
          confidenceLevel: "low",
          materialTypeMatched: false,
          conflictFlags: [],
          multipleCandidates: false,
          qualityOk: true
        };
      }
      return {
        candidateValue: value,
        sourceLabel: cleanText(env.MINGLU_RADAR_MOCK_SOURCE, 40) || input.config.targetLabels[0],
        sourceLocationDescription: cleanText(env.MINGLU_RADAR_MOCK_LOCATION, 80) || "材料右上角",
        confidenceLevel: cleanText(env.MINGLU_RADAR_MOCK_CONFIDENCE, 12) || "high",
        materialTypeMatched: env.MINGLU_RADAR_MOCK_MATERIAL_MATCH !== "false",
        conflictFlags: cleanText(env.MINGLU_RADAR_MOCK_CONFLICTS, 120)
          ? cleanText(env.MINGLU_RADAR_MOCK_CONFLICTS, 120).split(",").map((x) => x.trim()).filter(Boolean)
          : [],
        multipleCandidates: env.MINGLU_RADAR_MOCK_MULTIPLE === "true",
        qualityOk: env.MINGLU_RADAR_MOCK_QUALITY !== "false"
      };
    }
  };
}

function createQwenProvider(options) {
  const apiKey = options.apiKey;
  const baseUrl = String(options.baseUrl || "").replace(/\/+$/, "");
  const model = options.model;
  const timeoutMs = options.timeoutMs || 25000;
  return {
    name: "qwen-vl",
    configured: !!apiKey,
    async recognize(input) {
      if (!apiKey) { throw providerError("PROVIDER_NOT_CONFIGURED", "未配置模型凭据"); }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const prompt = buildVisionPrompt(input.lookup);
      const payload = {
        model: model,
        temperature: 0,
        max_tokens: 300,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: "你只输出严格 JSON，不输出任何其他文字。" },
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "image_url", image_url: { url: input.dataUrl } }
            ]
          }
        ]
      };
      try {
        const response = await fetch(baseUrl + "/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + apiKey
          },
          body: JSON.stringify(payload),
          signal: controller.signal
        });
        if (!response.ok) {
          throw providerError("PROVIDER_FAILED", "上游返回 " + response.status);
        }
        const data = await response.json();
        const content = data && data.choices && data.choices[0] && data.choices[0].message
          ? data.choices[0].message.content
          : "";
        const text = String(content || "").replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
        const start = text.indexOf("{");
        const end = text.lastIndexOf("}");
        if (start < 0 || end <= start) {
          throw providerError("PROVIDER_FAILED", "上游没有返回 JSON");
        }
        let parsed;
        try {
          parsed = JSON.parse(text.slice(start, end + 1));
        } catch (e) {
          throw providerError("PROVIDER_FAILED", "上游 JSON 无法解析");
        }
        return {
          candidateValue: parsed.candidateValue,
          sourceLabel: parsed.sourceLabel,
          sourceLocationDescription: parsed.sourceLocationDescription,
          confidenceLevel: parsed.confidenceLevel,
          materialTypeMatched: parsed.materialTypeMatched !== false,
          conflictFlags: Array.isArray(parsed.conflictFlags) ? parsed.conflictFlags : [],
          multipleCandidates: parsed.multipleCandidates === true,
          qualityOk: parsed.qualityOk !== false
        };
      } catch (e) {
        if (e && e.name === "AbortError") {
          throw providerError("PROVIDER_TIMEOUT", "识别超时");
        }
        if (e && e.code) { throw e; }
        throw providerError("PROVIDER_FAILED", "识别服务出错");
      } finally {
        clearTimeout(timer);
      }
    }
  };
}

function createRadarService(options) {
  const opts = options || {};
  const publicDir = opts.publicDir;
  const env = opts.env || process.env;
  const attempts = new Map();

  let provider = null;
  if (env.MINGLU_RADAR_PROVIDER === "mock") {
    provider = createMockProvider(env);
  } else if (opts.apiKey) {
    provider = createQwenProvider({
      apiKey: opts.apiKey,
      baseUrl: opts.baseUrl,
      model: opts.model,
      timeoutMs: opts.timeoutMs
    });
  }

  function cleanupAttempts(at) {
    const now = at || Date.now();
    for (const [id, record] of attempts) {
      if (!record || record.expiresAt <= now) { attempts.delete(id); }
    }
    if (attempts.size <= MAX_ATTEMPTS) { return; }
    const ordered = Array.from(attempts.entries()).sort((a, b) => a[1].createdAt - b[1].createdAt);
    while (attempts.size > MAX_ATTEMPTS && ordered.length) {
      const [id] = ordered.shift();
      attempts.delete(id);
    }
  }

  function status() {
    const configured = !!(provider && provider.configured);
    return {
      configured: configured,
      provider: provider ? provider.name : "none",
      model: provider && provider.name === "qwen-vl" ? opts.model : null,
      note: configured
        ? (provider.name === "mock"
          ? "当前是测试用 mock provider，只用于联调，不代表真实识别能力。"
          : "服务端已配置材料雷达模型，可以真实调用。")
        : "材料雷达未接通：未配置模型凭据，或 mock 未设置候选值。"
    };
  }

  async function recognize(body, meta) {
    const startedAt = Date.now();
    const data = body && typeof body === "object" ? body : {};
    const formId = cleanText(data.formId, 80);
    const fieldId = cleanText(data.fieldId, 80);
    const ruleVersion = cleanText(data.ruleVersion, 40);

    const lookup = findField(publicDir, formId, fieldId);
    if (!lookup) {
      return {
        status: 403,
        body: { error: "这一项没有材料雷达权限。", code: "FIELD_NOT_AUTHORIZED" }
      };
    }
    if (ruleVersion !== lookup.ruleVersion) {
      return {
        status: 409,
        body: {
          error: "这一项的规则刚刚更新，请重新打开材料雷达。",
          code: "RULE_VERSION_MISMATCH"
        }
      };
    }
    if (!provider || !provider.configured) {
      return {
        status: 503,
        body: {
          error: "材料识别服务还没有接通。可以手动填写，或把这一项先放着。",
          code: "RADAR_NOT_CONFIGURED"
        }
      };
    }

    const image = parseImage(data.imageDataUrl);
    if (image.error) {
      return { status: 400, body: { error: image.message, code: image.error } };
    }

    let raw;
    try {
      raw = await provider.recognize({
        dataUrl: data.imageDataUrl,
        imageBuffer: image.buffer,
        mime: image.mime,
        lookup,
        config: lookup.config
      });
    } catch (e) {
      const code = e && e.code ? e.code : "PROVIDER_FAILED";
      console.log("[radar] provider=" + (provider ? provider.name : "none") +
        " field=" + fieldId + " error=" + code + " " + (Date.now() - startedAt) + "ms");
      if (code === "PROVIDER_NOT_CONFIGURED") {
        return {
          status: 503,
          body: {
            error: "材料识别服务还没有接通。可以手动填写，或把这一项先放着。",
            code: "RADAR_NOT_CONFIGURED"
          }
        };
      }
      if (code === "PROVIDER_TIMEOUT") {
        return {
          status: 504,
          body: { error: "这次识别超时了，没有写入任何内容。", code: "RADAR_TIMEOUT" }
        };
      }
      return {
        status: 502,
        body: { error: "这次识别没有完成，没有写入任何内容。", code: "RADAR_FAILED" }
      };
    }

    const evaluated = Core.evaluateCandidate(raw, lookup.config, {
      fieldId: fieldId,
      provider: provider.name
    });
    const quality = sanitizeQuality(data.quality);
    const elapsed = Date.now() - startedAt;

    if (!evaluated.found) {
      console.log("[radar] form=" + formId + " field=" + fieldId +
        " material=" + lookup.config.materialTypes.join("+") +
        " quality=" + (quality.present === false ? "no-frame" : "checked") +
        " result=" + evaluated.result.reason + " " + elapsed + "ms provider=" + provider.name);
      return {
        status: 200,
        body: {
          found: false,
          reason: evaluated.result.reason,
          fieldId: fieldId,
          needsUserConfirmation: false,
          writable: false,
          provider: provider.name
        }
      };
    }

    const result = evaluated.result;
    const attemptId = crypto.randomBytes(16).toString("hex");
    const createdAt = Date.now();
    attempts.set(attemptId, {
      formId: formId,
      fieldId: fieldId,
      ruleVersion: lookup.ruleVersion,
      valueHash: sha256(attemptId + "|" + result.candidateValue),
      writable: result.writable,
      createdAt: createdAt,
      expiresAt: createdAt + ATTEMPT_TTL_MS,
      used: false
    });
    cleanupAttempts(createdAt);

    console.log("[radar] form=" + formId + " field=" + fieldId +
      " material=" + lookup.config.materialTypes.join("+") +
      " confidence=" + result.confidenceLevel +
      " format=" + result.formatValid + " writable=" + result.writable +
      " conflicts=" + result.conflictFlags.length + " " + elapsed + "ms provider=" + provider.name);

    return {
      status: 200,
      body: Object.assign({}, result, {
        found: true,
        attemptId: attemptId,
        demo: provider.name === "mock"
      })
    };
  }

  function confirm(body) {
    const data = body && typeof body === "object" ? body : {};
    const attemptId = cleanText(data.attemptId, 64);
    const formId = cleanText(data.formId, 80);
    const fieldId = cleanText(data.fieldId, 80);
    const ruleVersion = cleanText(data.ruleVersion, 40);
    const candidateValue = cleanText(data.candidateValue, 160);

    if (!ATTEMPT_RE.test(attemptId)) {
      return { status: 400, body: { error: "确认信息不完整。", code: "INVALID_ATTEMPT" } };
    }
    const lookup = findField(publicDir, formId, fieldId);
    if (!lookup) {
      return { status: 403, body: { error: "这一项没有材料雷达权限。", code: "FIELD_NOT_AUTHORIZED" } };
    }
    if (ruleVersion !== lookup.ruleVersion) {
      return {
        status: 409,
        body: { error: "这一项的规则刚刚更新，请重新识别。", code: "RULE_VERSION_MISMATCH" }
      };
    }
    const record = attempts.get(attemptId);
    if (!record) {
      return {
        status: 410,
        body: { error: "这次识别结果已经失效，请重新识别。", code: "ATTEMPT_EXPIRED" }
      };
    }
    if (record.expiresAt <= Date.now()) {
      attempts.delete(attemptId);
      return {
        status: 410,
        body: { error: "这次识别结果已经过期，请重新识别。", code: "ATTEMPT_EXPIRED" }
      };
    }
    if (record.used) {
      return {
        status: 409,
        body: { error: "这次识别结果已经确认过了，不能重复写入。", code: "ATTEMPT_USED" }
      };
    }
    if (record.formId !== formId || record.fieldId !== fieldId ||
        record.ruleVersion !== ruleVersion) {
      return {
        status: 409,
        body: { error: "确认信息与识别结果对不上，没有写入。", code: "ATTEMPT_MISMATCH" }
      };
    }
    if (record.writable !== true) {
      return {
        status: 409,
        body: { error: "这个结果不够确定，不能写入。", code: "CANDIDATE_NOT_WRITABLE" }
      };
    }
    if (!candidateValue || !safeEqualHex(record.valueHash, sha256(attemptId + "|" + candidateValue))) {
      return {
        status: 409,
        body: { error: "候选答案与识别结果对不上，没有写入。", code: "CANDIDATE_MISMATCH" }
      };
    }
    record.used = true;
    record.confirmedAt = Date.now();
    console.log("[radar] confirmed form=" + formId + " field=" + fieldId +
      " provider=" + (provider ? provider.name : "none"));
    return {
      status: 200,
      body: {
        confirmed: true,
        fieldId: fieldId,
        confirmedAt: new Date(record.confirmedAt).toISOString()
      }
    };
  }

  return {
    status: status,
    recognize: recognize,
    confirm: confirm,
    _findField: (formId, fieldId) => findField(publicDir, formId, fieldId),
    _attempts: attempts
  };
}

module.exports = {
  createRadarService,
  providerError,
  parseImage,
  ATTEMPT_TTL_MS
};