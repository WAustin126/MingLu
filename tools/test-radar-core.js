"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const Core = require(path.join(__dirname, "..", "public", "shared", "radar-core.js"));
const dataDir = path.join(__dirname, "..", "public", "data");
const ID_VALUE = ["110105", "19491231", "002X"].join("");
const SHORT_ID = ID_VALUE.slice(0, 17);
const LONG_ID = ID_VALUE.slice(0, 16) + "XX";
let lib;
try {
  lib = JSON.parse(fs.readFileSync(path.join(dataDir, "library.json"), "utf8"));
} catch (e) {
  lib = JSON.parse(fs.readFileSync(path.join(dataDir, "library.seed.json"), "utf8"));
}

function fieldByKey(formId, key) {
  const form = lib.forms.find((entry) => entry.schema.form.id === formId);
  assert.ok(form, formId);
  return form.schema.fields.find((field) => field.key === key);
}

function configFor(formId, key) {
  const info = Core.resolveFieldConfig(fieldByKey(formId, key));
  assert.ok(info, formId + "/" + key);
  return info;
}

test("字段配置只接受白名单，且保留目标字段名与 ID", () => {
  const info = configFor("qingdao-archive-demo", "idNo");
  assert.equal(info.fieldId, "idNo");
  assert.equal(info.fieldLabel, "身份证号");
  assert.deepEqual(info.config.materialTypes, ["id_card"]);
  assert.equal(info.config.valueType, "id_number");
  assert.equal(info.config.minConfidence, "high");
  assert.equal(info.config.blockOnConflict, true);

  assert.equal(Core.normalizeConfig({ enabled: false }), null);
  assert.equal(Core.normalizeConfig({ enabled: true, materialTypes: ["passport"], targetLabels: ["号码"] }), null);
  assert.equal(Core.normalizeConfig({ enabled: true, materialTypes: ["id_card"], targetLabels: [] }), null);
  const sanitized = Core.normalizeConfig({
    enabled: true,
    materialTypes: ["id_card"],
    targetLabels: ["姓名"],
    valueType: "unknown",
    format: { pattern: "[", minLength: 20, maxLength: 2 },
    minRegion: "unknown",
    forbiddenContent: ["id_number", "evil"],
    minConfidence: "unknown",
    extra: "ignored"
  });
  assert.equal(sanitized.valueType, "text");
  assert.equal(sanitized.minRegion, "label_block");
  assert.equal(sanitized.minConfidence, "high");
  assert.equal(Object.prototype.hasOwnProperty.call(sanitized, "extra"), false);
  assert.ok(sanitized.forbiddenContent.indexOf("evil") < 0);
  assert.ok(sanitized.forbiddenContent.indexOf("id_number") >= 0);
  assert.ok(sanitized.format.minLength <= sanitized.format.maxLength);
});

test("规则版本稳定，配置变化会得到不同版本", () => {
  const a = configFor("qingdao-archive-demo", "idNo");
  const b = configFor("shandong-gaoling-demo", "idNo");
  assert.equal(a.ruleVersion, b.ruleVersion);
  const changed = JSON.parse(JSON.stringify(a.config));
  changed.targetLabels.push("身份证号码");
  assert.notEqual(Core.ruleVersion(changed), a.ruleVersion);
  const reordered = { blockOnConflict: a.config.blockOnConflict, minConfidence: a.config.minConfidence, enabled: true };
  Object.keys(a.config).forEach((key) => { reordered[key] = a.config[key]; });
  assert.equal(Core.ruleVersion(reordered), a.ruleVersion);
});

test("格式校验：身份证、银行卡、日期", () => {
  const id = configFor("qingdao-archive-demo", "idNo").config;
  assert.equal(Core.evaluateFormat(id, ID_VALUE).valid, true);
  assert.equal(Core.evaluateFormat(id, SHORT_ID).valid, false);
  assert.equal(Core.evaluateFormat(id, LONG_ID).valid, false);

  const bank = configFor("shandong-gaoling-demo", "bankCard").config;
  assert.equal(Core.evaluateFormat(bank, "6222021234567890123").valid, true);
  assert.equal(Core.evaluateFormat(bank, "6222 0212").valid, false);

  const dateConfig = Core.normalizeConfig({
    enabled: true,
    materialTypes: ["proof_material"],
    targetLabels: ["日期"],
    valueType: "date"
  });
  assert.equal(Core.evaluateFormat(dateConfig, "2026-02-29").valid, false);
  assert.equal(Core.evaluateFormat(dateConfig, "2026-02-28").valid, true);
});

test("高可信候选仍 needsUserConfirmation；低可信/来源不明/冲突不可写", () => {
  const config = configFor("qingdao-archive-demo", "idNo").config;
  const high = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "公民身份号码",
    sourceLocationDescription: "材料右上角",
    confidenceLevel: "high",
    materialTypeMatched: true,
    conflictFlags: []
  }, config, { fieldId: "idNo", provider: "mock" });
  assert.equal(high.found, true);
  assert.equal(high.result.writable, true);
  assert.equal(high.result.needsUserConfirmation, true);
  assert.equal(high.result.formatValid, true);
  assert.equal(high.result.materialTypeMatched, true);
  assert.deepEqual(high.result.conflictFlags, []);

  const low = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "公民身份号码",
    confidenceLevel: "low",
    materialTypeMatched: true,
    conflictFlags: []
  }, config, { fieldId: "idNo", provider: "mock" });
  assert.equal(low.result.writable, false);
  assert.equal(low.result.needsUserConfirmation, true);

  const medium = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "公民身份号码",
    confidenceLevel: "medium",
    materialTypeMatched: true,
    conflictFlags: []
  }, config, { fieldId: "idNo", provider: "mock" });
  assert.equal(medium.result.writable, false, "minConfidence=high 时中可信不能直接写");

  const wrongLabel = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "联系电话",
    confidenceLevel: "high",
    materialTypeMatched: true,
    conflictFlags: []
  }, config, { fieldId: "idNo", provider: "mock" });
  assert.equal(wrongLabel.result.writable, false);
  assert.ok(wrongLabel.result.conflictFlags.includes("SOURCE_AMBIGUOUS"));
  assert.ok(wrongLabel.result.conflictFlags.includes("LABEL_MISMATCH"));

  const conflict = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "公民身份号码",
    confidenceLevel: "high",
    materialTypeMatched: true,
    conflictFlags: ["LOW_QUALITY"]
  }, config, { fieldId: "idNo", provider: "mock" });
  assert.equal(conflict.result.writable, false);
});

test("找不到、多个候选、材料不符时不返回候选值", () => {
  const config = configFor("qingdao-archive-demo", "idNo").config;
  const missing = Core.evaluateCandidate({ candidateValue: null }, config, { fieldId: "idNo" });
  assert.equal(missing.found, false);
  assert.equal(missing.result.reason, "NOT_FOUND");
  assert.equal(missing.result.candidateValue, null);

  const multiple = Core.evaluateCandidate({ multipleCandidates: true }, config, { fieldId: "idNo" });
  assert.equal(multiple.found, false);
  assert.equal(multiple.result.reason, "MULTIPLE_CANDIDATES");

  const mismatch = Core.evaluateCandidate({ materialTypeMatched: false, candidateValue: "x" }, config, { fieldId: "idNo" });
  assert.equal(mismatch.found, false);
  assert.equal(mismatch.result.reason, "MATERIAL_MISMATCH");
});

test("回读完整包含字段、答案、来源、位置、可信度和风险", () => {
  const config = configFor("qingdao-archive-demo", "idNo").config;
  const high = Core.evaluateCandidate({
    candidateValue: ID_VALUE,
    sourceLabel: "公民身份号码",
    sourceLocationDescription: "材料右上角",
    confidenceLevel: "high",
    materialTypeMatched: true,
    conflictFlags: []
  }, config, { fieldId: "idNo", provider: "mock" });
  const text = Core.readbackText("身份证号", high.result);
  assert.ok(text.includes("材料右上角"));
  assert.ok(text.includes("公民身份号码"));
  assert.ok(text.includes(ID_VALUE));
  assert.ok(text.includes("身份证号"));
  assert.ok(text.includes("可信程度高"));
  assert.ok(text.includes("要填进去吗"));
});

test("灰度帧指标能识别空白、过暗和清晰画面", () => {
  const blank = new Uint8ClampedArray(32 * 32).fill(255);
  const blankMetrics = Core.metricsFromGrayscale(blank, 32, 32, null);
  assert.equal(blankMetrics.present, false);
  assert.equal(Core.pickGuidance(blankMetrics), "NO_MATERIAL");

  const dark = new Uint8ClampedArray(32 * 32).fill(8);
  const darkMetrics = Core.metricsFromGrayscale(dark, 32, 32, null);
  assert.equal(darkMetrics.present, false);

  const checker = new Uint8ClampedArray(32 * 32);
  for (let y = 0; y < 32; y++) {
    for (let x = 0; x < 32; x++) {
      checker[y * 32 + x] = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 ? 245 : 40;
    }
  }
  const metrics = Core.metricsFromGrayscale(checker, 32, 32, null);
  assert.equal(metrics.present, true);
  assert.ok(metrics.edgeDensity > 0.01);
  assert.ok(metrics.sharpness > 0.1);
  assert.equal(Core.pickGuidance(metrics), "READY");
});

test("引导每次只给一个动作，同状态在冷却期内不重复播报", () => {
  const base = {
    present: true, brightness: .6, glare: 0, sharpness: .5,
    stability: 1, coverage: .7, centerX: 0, centerY: 0, tilt: 0
  };
  assert.equal(Core.pickGuidance(Object.assign({}, base, { brightness: .1 })), "TOO_DARK");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { glare: .6 })), "GLARE");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { sharpness: .05 })), "BLURRY");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { stability: .2 })), "HOLD_STILL");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { tilt: .4 })), "TILTED");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { centerX: .5 })), "MOVE_LEFT");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { centerX: -.5 })), "MOVE_RIGHT");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { centerY: .5 })), "MOVE_UP");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { centerY: -.5 })), "MOVE_DOWN");
  assert.equal(Core.pickGuidance(Object.assign({}, base, { coverage: .1 })), "MOVE_CLOSER");
  assert.equal(Core.pickGuidance(base), "READY");

  const first = Core.chooseGuidance(base, null, 1000, 4000);
  assert.equal(first.speak, true);
  const same = Core.chooseGuidance(base, first, 2500, 4000);
  assert.equal(same.speak, false);
  assert.equal(same.changed, false);
  const changed = Core.chooseGuidance(Object.assign({}, base, { brightness: .1 }), first, 2600, 4000);
  assert.equal(changed.speak, true);
  assert.equal(changed.text, "光线有些暗");
});

test("API 基址兼容根路径与 /minglu 子路径", () => {
  assert.equal(Core.deriveApiBase("/user/"), "/api");
  assert.equal(Core.deriveApiBase("/user/index.html"), "/api");
  assert.equal(Core.deriveApiBase("/minglu/user/"), "/minglu/api");
  assert.equal(Core.deriveApiBase("/minglu/help/"), "/minglu/api");
});

test("失败文案覆盖未找到、服务未接通、摄像头异常和规则更新", () => {
  for (const reason of [
    "NOT_FOUND", "LOW_CONFIDENCE", "SOURCE_AMBIGUOUS", "FORMAT_MISMATCH",
    "MATERIAL_MISMATCH", "MULTIPLE_CANDIDATES", "SERVICE_NOT_CONFIGURED",
    "NETWORK", "CAMERA_DENIED", "CAMERA_PERMANENT", "CAMERA_BUSY",
    "CAMERA_UNSUPPORTED", "RULE_VERSION_MISMATCH", "RATE_LIMITED",
    "SERVICE_ERROR", "TIMEOUT", "FIELD_NOT_AUTHORIZED", "ATTEMPT_EXPIRED"
  ]) {
    const copy = Core.failureCopy(reason);
    assert.ok(copy.title && copy.text, reason);
  }
});