"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(root, "public/user/index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "public/assets/minglu.css"), "utf8");
const radarUi = fs.readFileSync(path.join(root, "public/shared/radar.js"), "utf8");
const haptics = fs.readFileSync(path.join(root, "public/shared/haptics.js"), "utf8");
const radarLib = fs.readFileSync(path.join(root, "lib/radar.js"), "utf8");
const server = fs.readFileSync(path.join(root, "server.js"), "utf8");
const DeferCore = require(path.join(root, "public/shared/defer-core.js"));
const DeferStore = require(path.join(root, "public/shared/defer-store.js"));
const dataDir = path.join(root, "public/data");
let library;
try {
  library = JSON.parse(fs.readFileSync(path.join(dataDir, "library.json"), "utf8"));
} catch (e) {
  library = JSON.parse(fs.readFileSync(path.join(dataDir, "library.seed.json"), "utf8"));
}

function slice(source, startText, endText) {
  const start = source.indexOf(startText);
  assert.notEqual(start, -1, "缺少 " + startText);
  const end = source.indexOf(endText, start);
  assert.notEqual(end, -1, "缺少结束标记 " + endText);
  return source.slice(start, end);
}

test("数字盲道首屏信息架构与唯一主操作", () => {
  const dp = slice(html, '<div class="dp" id="digitalPath">', '<div id="formPicker"');
  for (const text of [
    "明路", "个人端", "无障碍表单陪填助手",
    "路已经铺好，我们慢慢来。",
    "看不清没关系。明路会把表格一项一项讲给你听。",
    "开始填表", "进入后可全程语音操作",
    "每一步都能听", "不会可以先放着", "本人确认才写入"
  ]) {
    assert.ok(dp.includes(text), "首屏缺少：" + text);
  }
  assert.equal((dp.match(/<h1/g) || []).length, 1);
  assert.match(dp, /id="dpStart"[\s\S]*?开始填表/);
  const brand = slice(dp, '<p class="dp-brand">', "</p>");
  assert.equal(brand.includes("<button"), false, "“个人端”是身份文本，不应是按钮");
  assert.equal((dp.match(/class="dp-start"/g) || []).length, 1);
});

test("路径节点是等价说明而非可点击导航，装饰元素不进无障碍树", () => {
  const dp = slice(html, '<div class="dp" id="digitalPath">', '<div id="formPicker"');
  const path = slice(dp, '<ol class="dp-path"', "</ol>");
  assert.match(path, /^<ol class="dp-path"[^>]*aria-hidden="true"/);
  assert.equal(path.includes("<button"), false);
  assert.match(path, /先听清楚[\s\S]*一句一句讲明白/);
  assert.match(path, /慢慢填写[\s\S]*一次只做一件事/);
  assert.match(path, /有人接住[\s\S]*不会的先记下来/);
  assert.match(path, /事情办成[\s\S]*最终由本人确认完成/);
  assert.ok(dp.includes("填写会按四步进行：先听清楚，慢慢填写，不会的有人接住，最后由你确认完成。"));
});

test("光路只播放一次，减少动态时直接静态显示", () => {
  assert.match(html, /sessionStorage\.getItem\("minglu\.digitalPath\.seen\.v1"\)/);
  assert.match(html, /sessionStorage\.setItem\("minglu\.digitalPath\.seen\.v1", "1"\)/);
  assert.match(html, /prefersReducedMotion\(\)/);
  assert.match(css, /\.dp-path\[data-animated="playing"\] \+ \.dp-spark/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*\.dp-spark \{ display: none !important; \}/);
  assert.match(css, /@media \(max-width: 560px\)[\s\S]*\.dp-start \{ width: 100%; \}/);
});

test("开始填表复用原选表与填表流程，不新增第二套业务入口", () => {
  const fn = slice(html, "function dpEnter(reason)", "function dpStartAnimation");
  assert.match(fn, /showPicker\(libraryEntries\)/);
  assert.match(fn, /title-picker/);
  assert.doesNotMatch(fn, /createCard|fetch\(|startFill/);
  assert.match(html, /id="startFill"/);
});

test("恢复入口读取现有草稿摘要与回复数量，不硬编码", () => {
  assert.match(html, /summarizeDrafts\(\)/);
  assert.match(html, /id="dpResume"/);
  assert.match(html, /id="dpReplyCount"/);
  assert.match(html, /dpRefreshEntries\(\)/);
});

test("数字盲道恢复入口复用草稿数据：草稿数与待确认回复数来自现有存储", () => {
  const map = new Map();
  const storage = {
    get length() { return map.size; },
    key(i) { return Array.from(map.keys())[i] || null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
  const original = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  try {
    const now = Date.now();
    const schema = {
      form: { id: "dp-test", title: "数字盲道测试表" },
      fields: [{ key: "name", type: "text", label: "姓名", required: true }]
    };
    const fp = DeferCore.formFingerprint(schema);
    const item = DeferCore.createDeferredItem({
      field: schema.fields[0], schema: schema, index: 0, now: now
    });
    item.state = "replied";
    item.reply = { value: "测试值", from: "家人", at: now, rev: 1 };
    item.replyUpdated = true;
    const saved = DeferStore.saveDraft(fp, {
      formTitle: "数字盲道测试表",
      answers: {},
      currentIndex: 0,
      pendingItems: [item],
      helpSession: null,
      lastApplied: null
    }, { now: now });
    assert.ok(saved);
    const summary = DeferStore.summarizeDrafts();
    assert.equal(summary.draftCount, 1);
    assert.equal(summary.pendingReplies, 1);
    assert.equal(summary.latestTitle, "数字盲道测试表");
  } finally {
    if (original === undefined) { delete globalThis.localStorage; }
    else { Object.defineProperty(globalThis, "localStorage", { configurable: true, value: original }); }
  }
});

test("触觉事件、设置项和保存成功门槛都接在页面里", () => {
  for (const event of [
    "ACTION_RECEIVED", "ANSWER_SAVED", "VALIDATION_ERROR",
    "NEW_REPLY_RECEIVED", "FINAL_SUBMIT_CONFIRMATION",
    "RADAR_TARGET_FOUND", "RADAR_LOW_CONFIDENCE"
  ]) {
    assert.ok(html.includes('"' + event + '"') || haptics.includes('"' + event + '"'), "页面缺少触觉事件：" + event);
  }
  assert.match(html, /id="hapticsToggle"/);
  assert.match(html, /id="hapticsNote" role="status" aria-live="polite"/);
  assert.match(html, /Haptics\.setEnabled/);
  const advance = slice(html, "function advance() {", "function getValueByKey");
  assert.ok(advance.indexOf("persistDeferDraft()") >= 0);
  assert.ok(advance.indexOf("persistDeferDraft()") < advance.indexOf('haptic("ANSWER_SAVED"'));
});

test("材料雷达只出现在已发布且有字段配置的字段，不打开页面就申请摄像头", () => {
  assert.match(html, /function radarInfoFor\(field\) \{[\s\S]*state\.source !== "published"[\s\S]*MingluRadarCore\.resolveFieldConfig\(field\)/);
  assert.match(html, /id="radarOpen">帮我从材料里找/);
  assert.match(html, /只寻找“[\s\S]*你确认后才写入；识别不到不会猜/);
  const openFn = slice(radarUi, "function open(field, config, ruleVersion) {", "function cameraPermissionState()");
  assert.equal(openFn.includes("getUserMedia"), false, "打开雷达时不能直接申请摄像头");
  assert.match(radarUi, /els\.continueBtn\.addEventListener\("click", startCamera\)/);
  assert.match(radarUi, /function startCamera\(\)[\s\S]*getUserMediaCompat\(\)/);
});

test("候选值先回读，服务端确认事件之后才交给页面写入", () => {
  assert.ok(radarUi.indexOf('apiUrl("/radar/confirm")') < radarUi.indexOf("hooks.onApply(payload)"));
  assert.match(radarUi, /Core\.readbackText\(candidateFieldLabel\(\), data\)/);
  assert.match(html, /id="radarReplay"/);
  assert.match(html, /function applyRadarCandidate\(payload\)[\s\S]*candidate\.writable !== true[\s\S]*candidate\.needsUserConfirmation !== true/);
  assert.match(html, /state\.answers\[current\.key\] = candidate\.candidateValue/);
  assert.match(html, /state\.lastRadarWrite = \{/);
  assert.match(html, /id="radarUndo">撤销刚才写入/);
  assert.match(html, /function undoRadarWrite\(\)/);
});

test("失败路径保留重新找、听准备方法、手动填写和先放着", () => {
  const failure = slice(html, 'id="radarStepFailure"', "</dialog>");
  for (const id of ["radarAgain", "radarListenPrep2", "radarManual2", "radarDefer3"]) {
    assert.ok(failure.includes('id="' + id + '"'), id);
  }
  assert.match(html, /deferRadarField\(payload\)/);
  assert.match(html, /radarContext: radarContext/);
  const radarFn = slice(html, "function deferRadarField(payload)", "function initRadar()");
  for (const key of ["expectedMaterial", "valueType", "ruleSummary", "failureCode", "attemptStatus", "confidenceLevel", "formatValid", "materialTypeMatched"]) {
    assert.ok(radarFn.includes(key + ":"), "待问上下文缺少 " + key);
  }
});

test("最终提交门禁会拦截未确认候选、待问项和必填问题", () => {
  const check = slice(html, '$("#doCheck").addEventListener("click"', '$("#checkResult").addEventListener("click"');
  assert.match(check, /state\.radarCandidate/);
  const review = slice(html, '$("#toReview").addEventListener("click"', '$("#finalSubmit").addEventListener');
  assert.match(review, /state\.radarCandidate/);
  assert.match(review, /deferredItems\(\)/);
  const submit = slice(html, '$("#finalSubmit").addEventListener("click"', '$("#reviewBack")');
  assert.match(submit, /state\.radarCandidate/);
  assert.match(submit, /deferredItems\(\)/);
  assert.match(submit, /Minglu\.checkAll/);
});

test("字段配置包含材料、标签、格式、允许区域、禁止内容和可信/冲突规则", () => {
  let count = 0;
  for (const entry of library.forms) {
    if (!entry.published) { continue; }
    for (const field of entry.schema.fields) {
      if (!field.radar) { continue; }
      count++;
      const radar = field.radar;
      assert.ok(Array.isArray(radar.materialTypes) && radar.materialTypes.length);
      assert.ok(Array.isArray(radar.targetLabels) && radar.targetLabels.length);
      assert.ok(radar.valueType);
      assert.ok(radar.format && radar.format.message);
      assert.ok(radar.minRegion);
      assert.ok(Array.isArray(radar.forbiddenContent) && radar.forbiddenContent.includes("photo"));
      assert.ok(radar.minConfidence);
      assert.equal(typeof radar.blockOnConflict, "boolean");
    }
  }
  assert.ok(count >= 4, "演示表单库应至少有 4 个材料雷达字段");
});

test("服务端拒绝非当前字段并只返回最小字段，不返回完整 OCR", () => {
  assert.match(radarLib, /if \(ruleVersion !== lookup\.ruleVersion\)/);
  assert.match(radarLib, /code: "FIELD_NOT_AUTHORIZED"/);
  assert.match(radarLib, /candidateValue: null/);
  assert.match(radarLib, /needsUserConfirmation: false/);
  for (const key of [
    "fieldId", "candidateValue", "sourceLabel", "sourceLocationDescription",
    "confidenceLevel", "formatValid", "materialTypeMatched", "conflictFlags",
    "needsUserConfirmation"
  ]) {
    assert.ok(fs.readFileSync(path.join(root, "lib/radar.js"), "utf8").includes(key));
  }
  assert.equal(/res\.end\([^)]*imageBuffer/.test(server), false);
});

test("无障碍基础：候选区有 live 状态、错误关联和关闭后焦点返回", () => {
  assert.match(html, /id="radarLive" role="status" aria-live="polite"/);
  assert.match(html, /id="radarCandNotice" role="status" aria-live="polite"/);
  assert.match(html, /id="radarClose" aria-label="关闭材料雷达"/);
  assert.match(radarUi, /if \(trigger && typeof trigger\.focus === "function" && document\.contains\(trigger\)\)/);
  assert.match(radarUi, /event\.preventDefault\(\);\s*close\(\)/);
  assert.match(css, /dialog\.radar-dialog \{[\s\S]*max-height: 92vh/);
  assert.match(css, /\.radar-actions \.btn \{ min-height: 50px; \}/);
});