"use strict";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const Core = require(path.join(__dirname, "..", "public", "shared", "radar-core.js"));
const { createRadarService } = require(path.join(__dirname, "..", "lib", "radar.js"));

const ROOT = path.join(__dirname, "..");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const PNG_URL = "data:image/png;base64," + PNG;
const FORM_ID = "qingdao-archive-demo";
const FIELD_ID = "idNo";
const MOCK_VALUE = ["110105", "19491231", "002X"].join("");
const WRONG_VALUE = MOCK_VALUE.slice(0, -1) + "1";

let PORT = 0;
let BASE = "";
let child = null;
let RULE_VERSION = "";

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = probe.address().port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForServer(base) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try {
      const r = await fetch(base + "/health");
      if (r.ok) { return; }
    } catch (e) { /* not ready */ }
    await sleep(120);
  }
  throw new Error("server did not start");
}

async function jsonRequest(method, pathname, body, headers) {
  const r = await fetch(BASE + pathname, {
    method: method,
    headers: Object.assign({ "Content-Type": "application/json" }, headers || {}),
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, body: data };
}

function recognizeBody(overrides) {
  return Object.assign({
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    imageDataUrl: PNG_URL,
    quality: { present: true, brightness: 0.6, sharpness: 0.4 }
  }, overrides || {});
}

function readPublishedLibrary() {
  const fs = require("node:fs");
  const dataDir = path.join(ROOT, "public", "data");
  try {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "library.json"), "utf8"));
  } catch (e) {
    return JSON.parse(fs.readFileSync(path.join(dataDir, "library.seed.json"), "utf8"));
  }
}

before(async () => {
  const info = Core.resolveFieldConfig(
    readPublishedLibrary()
      .forms.find((entry) => entry.schema.form.id === FORM_ID).schema.fields
      .find((field) => field.key === FIELD_ID)
  );
  RULE_VERSION = info.ruleVersion;

  PORT = await freePort();
  BASE = "http://127.0.0.1:" + PORT;
  child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      HOST: "127.0.0.1",
      MINGLU_BASE_PATH: "",
      DASHSCOPE_API_KEY: "",
      MINGLU_RADAR_PROVIDER: "mock",
      MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE,
      MINGLU_RADAR_MOCK_LOCATION: "材料右上角",
      MINGLU_LOGIN_USER: "minglu",
      MINGLU_LOGIN_PASS: "minglu2026"
    }),
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", () => {});
  child.stderr.on("data", () => {});
  await waitForServer(BASE);
});

after(() => {
  if (child) { try { child.kill(); } catch (e) { /* ignore */ } }
});

test("状态接口只说明是否接通，不暴露密钥", async () => {
  const r = await jsonRequest("GET", "/api/radar/status");
  assert.equal(r.status, 200);
  assert.equal(r.body.configured, true);
  assert.equal(r.body.provider, "mock");
  assert.match(r.body.note, /mock/);
  assert.equal(Object.prototype.hasOwnProperty.call(r.body, "apiKey"), false);
});

test("未授权字段和规则版本不一致时拒绝识别", async () => {
  let r = await jsonRequest("POST", "/api/radar/recognize", recognizeBody({ fieldId: "note" }));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "FIELD_NOT_AUTHORIZED");

  r = await jsonRequest("POST", "/api/radar/recognize", recognizeBody({ ruleVersion: "r1-deadbeef" }));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "RULE_VERSION_MISMATCH");
});

test("只返回当前字段的最小候选，不返回完整 OCR", async () => {
  const r = await jsonRequest("POST", "/api/radar/recognize", recognizeBody());
  assert.equal(r.status, 200);
  assert.equal(r.body.found, true);
  assert.equal(r.body.fieldId, FIELD_ID);
  assert.equal(r.body.candidateValue, MOCK_VALUE);
  assert.equal(r.body.sourceLabel, "公民身份号码");
  assert.equal(r.body.sourceLocationDescription, "材料右上角");
  assert.equal(r.body.formatValid, true);
  assert.equal(r.body.materialTypeMatched, true);
  assert.equal(r.body.needsUserConfirmation, true);
  assert.equal(r.body.writable, true);
  assert.equal(typeof r.body.attemptId, "string");
  assert.equal(r.body.attemptId.length, 32);

  const text = JSON.stringify(r.body);
  for (const banned of ["ocr", "fullText", "wholeDocument", "imageDataUrl", "imageUrl", "base64", "fields", "otherFields"]) {
    assert.equal(text.includes(banned), false, "响应不得包含 " + banned);
  }
});

test("高可信候选也必须先确认；确认一次有效，值不一致会被拒绝", async () => {
  const created = await jsonRequest("POST", "/api/radar/recognize", recognizeBody());
  assert.equal(created.status, 200);
  const attemptId = created.body.attemptId;

  let r = await jsonRequest("POST", "/api/radar/confirm", {
    attemptId: attemptId,
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    candidateValue: WRONG_VALUE
  });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "CANDIDATE_MISMATCH");

  r = await jsonRequest("POST", "/api/radar/confirm", {
    attemptId: attemptId,
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    candidateValue: MOCK_VALUE
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.confirmed, true);
  assert.equal(r.body.fieldId, FIELD_ID);
  assert.equal(Object.prototype.hasOwnProperty.call(r.body, "candidateValue"), false);

  r = await jsonRequest("POST", "/api/radar/confirm", {
    attemptId: attemptId,
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    candidateValue: MOCK_VALUE
  });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "ATTEMPT_USED");
});

test("无效图片、错误 Content-Type 和未授权请求都有明确错误", async () => {
  const testIp = { "X-Forwarded-For": "198.51.100.23" };
  let r = await jsonRequest("POST", "/api/radar/recognize", recognizeBody({ imageDataUrl: "data:text/plain;base64,QQ==" }), testIp);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "INVALID_IMAGE");

  const wrongType = await fetch(BASE + "/api/radar/recognize", {
    method: "POST",
    headers: { "Content-Type": "text/plain", "X-Forwarded-For": "198.51.100.23" },
    body: JSON.stringify(recognizeBody())
  });
  assert.equal(wrongType.status, 415);

  const missing = JSON.parse(JSON.stringify(recognizeBody()));
  delete missing.imageDataUrl;
  r = await jsonRequest("POST", "/api/radar/recognize", missing, testIp);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "INVALID_IMAGE");
});

test("联系人接口不返回材料图片、OCR 或候选值", async () => {
  const created = await jsonRequest("POST", "/api/help/create", {
    formTitle: "材料雷达隐私测试表",
    items: [{
      itemId: "help-radar-privacy",
      label: "身份证号",
      required: true,
      question: "身份证号这一项怎么填？",
      requirement: "18 位，末位可能是 X。",
      risk: "必填。",
      answerType: "text",
      options: [],
      fieldFingerprint: "0123456789abcdef"
    }]
  });
  assert.equal(created.status, 200);
  const card = await fetch(BASE + "/api/help/card?token=" + encodeURIComponent(created.body.helperToken));
  assert.equal(card.status, 200);
  const text = await card.text();
  for (const banned of ["imageDataUrl", "base64", "ocr", "candidateValue", "sourceLocationDescription"]) {
    assert.equal(text.includes(banned), false, "联系人卡片不得包含 " + banned);
  }
});

test("识别接口独立限流，不占 AI 解释额度", async () => {
  const ip = { "X-Forwarded-For": "203.0.113.77" };
  for (let i = 0; i < 6; i++) {
    const ok = await jsonRequest("POST", "/api/radar/recognize", recognizeBody(), ip);
    assert.equal(ok.status, 200, "第 " + (i + 1) + " 次应允许");
  }
  const limited = await jsonRequest("POST", "/api/radar/recognize", recognizeBody(), ip);
  assert.equal(limited.status, 429);
  assert.equal(limited.body.code, "RADAR_RATE_LIMITED");
});

function unitService(env, options) {
  return createRadarService(Object.assign({
    publicDir: path.join(ROOT, "public"),
    env: Object.assign({ MINGLU_RADAR_PROVIDER: "mock" }, env)
  }, options || {}));
}

const unitBody = {
  formId: FORM_ID,
  fieldId: FIELD_ID,
  ruleVersion: RULE_VERSION,
  imageDataUrl: PNG_URL,
  quality: { present: true }
};

test("新部署没有运行时 library.json 时从 seed 读取字段配置", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "minglu-radar-seed-"));
  try {
    fs.mkdirSync(path.join(temp, "data"));
    fs.copyFileSync(
      path.join(ROOT, "public", "data", "library.seed.json"),
      path.join(temp, "data", "library.seed.json")
    );
    const service = createRadarService({
      publicDir: temp,
      env: {
        MINGLU_RADAR_PROVIDER: "mock",
        MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE
      }
    });
    const out = await service.recognize(unitBody);
    assert.equal(out.status, 200);
    assert.equal(out.body.found, true);
    assert.equal(out.body.fieldId, FIELD_ID);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("低可信、冲突和未找到时不可写，不返回可绕过确认的候选", async () => {
  const low = unitService({
    MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE,
    MINGLU_RADAR_MOCK_CONFIDENCE: "low"
  });
  let out = await low.recognize(unitBody);
  assert.equal(out.status, 200);
  assert.equal(out.body.found, true);
  assert.equal(out.body.writable, false);
  assert.equal(out.body.needsUserConfirmation, true);
  const confirmLow = low.confirm({
    attemptId: out.body.attemptId,
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    candidateValue: MOCK_VALUE
  });
  assert.equal(confirmLow.status, 409);
  assert.equal(confirmLow.body.code, "CANDIDATE_NOT_WRITABLE");

  const conflict = unitService({
    MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE,
    MINGLU_RADAR_MOCK_CONFLICTS: "LOW_QUALITY"
  });
  out = await conflict.recognize(unitBody);
  assert.equal(out.body.writable, false);
  assert.ok(out.body.conflictFlags.includes("LOW_QUALITY"));

  const missing = unitService({ MINGLU_RADAR_MOCK_VALUE: "__NOT_FOUND__" });
  out = await missing.recognize(unitBody);
  assert.equal(out.status, 200);
  assert.equal(out.body.found, false);
  assert.equal(out.body.reason, "NOT_FOUND");
  assert.equal(out.body.candidateValue, undefined);

  const multiple = unitService({ MINGLU_RADAR_MOCK_VALUE: "__MULTIPLE__" });
  out = await multiple.recognize(unitBody);
  assert.equal(out.body.found, false);
  assert.equal(out.body.reason, "MULTIPLE_CANDIDATES");

  const mismatch = unitService({ MINGLU_RADAR_MOCK_VALUE: "__MISMATCH__" });
  out = await mismatch.recognize(unitBody);
  assert.equal(out.body.found, false);
  assert.equal(out.body.reason, "MATERIAL_MISMATCH");
});

test("识别结果过期、服务未配置和规则不一致都有明确失败路径", async () => {
  const service = unitService({ MINGLU_RADAR_MOCK_VALUE: MOCK_VALUE });
  const out = await service.recognize(unitBody);
  assert.equal(out.body.found, true);
  const record = service._attempts.get(out.body.attemptId);
  record.expiresAt = Date.now() - 1;
  const expired = service.confirm({
    attemptId: out.body.attemptId,
    formId: FORM_ID,
    fieldId: FIELD_ID,
    ruleVersion: RULE_VERSION,
    candidateValue: MOCK_VALUE
  });
  assert.equal(expired.status, 410);
  assert.equal(expired.body.code, "ATTEMPT_EXPIRED");

  const notConfigured = createRadarService({
    publicDir: path.join(ROOT, "public"),
    apiKey: "",
    env: {}
  });
  const none = await notConfigured.recognize(unitBody);
  assert.equal(none.status, 503);
  assert.equal(none.body.code, "RADAR_NOT_CONFIGURED");

  const badVersion = await service.recognize(Object.assign({}, unitBody, { ruleVersion: "r1-00000000" }));
  assert.equal(badVersion.status, 409);
  assert.equal(badVersion.body.code, "RULE_VERSION_MISMATCH");
});