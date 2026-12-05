"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const userPage = fs.readFileSync(path.join(root, "public/user/index.html"), "utf8");
const css = fs.readFileSync(path.join(root, "public/assets/minglu.css"), "utf8");

function body(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, "缺少函数 " + name);
  const next = source.indexOf("\n  function ", start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

test("动态大区域不再整块 live，保留小型状态区和错误 role", () => {
  for (const id of ["overviewArea", "deferStats", "deferList", "checkResult", "contactList", "userNoticeList"]) {
    assert.doesNotMatch(userPage, new RegExp('id="' + id + '"[^>]*aria-live'), id);
  }
  assert.match(userPage, /id="checkAnnounce" role="status" aria-live="polite"/);
  assert.match(userPage, /id="fieldAlert"/);
  assert.match(userPage, /role="alert"/);
});

test("输入控件有显式 label，Alt+D 标注且只由填表闸门放行", () => {
  assert.match(userPage, /var labelTag = isChoiceGroup \? "span" : "label"/);
  assert.match(userPage, /for="importFile"/);
  assert.match(userPage, /for="importHtml"/);
  assert.match(userPage, /for="importImage"/);
  assert.match(userPage, /for="importText"/);
  assert.match(userPage, /id="deferField" aria-keyshortcuts="Alt\+D"/);
  assert.match(userPage, /if \(k === "d"\) \{ if \(canUseFillShortcut\(\)\) \{ e\.preventDefault\(\); deferCurrent\(\); \} \}/);
});

test("关闭确认是带焦点循环的 modal，标题/摘要和状态角色完整", () => {
  assert.match(userPage, /id="deferCloseConfirm"[^>]*aria-modal="true"/);
  assert.match(userPage, /aria-describedby="deferCloseSummary"/);
  assert.match(userPage, /if \(e\.key === "Escape"\)/);
  assert.match(userPage, /if \(e\.key !== "Tab"\)/);
  assert.match(userPage, /el\.setAttribute\("role", isError \? "alert" : "status"\)/);
});

test("样式保证 44px 操作区、明显焦点和 reduced-motion", () => {
  assert.match(css, /\.dlg-tabs button \{[\s\S]*min-height: 44px/);
  assert.match(css, /\.opt-speak \{[\s\S]*min-width: 44px; min-height: 44px/);
  assert.match(css, /:focus-visible \{[\s\S]*outline: 3px solid var\(--focus\)/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*animation: none !important/);
});

test("先放着先走本地，回复回读先来源，长号码默认脱敏", () => {
  const transcript = body(userPage, "processTranscript");
  assert.ok(transcript.indexOf("isDeferPhrase(text)") < transcript.indexOf("MingluAI.voiceFill"));
  const readback = body(userPage, "speakConfirmAnswer");
  assert.ok(readback.indexOf("var source") < readback.indexOf("var text = source"));
  assert.match(readback, /要填进去吗/);
  assert.match(userPage, /replyDisplayFor\(field, item, !full\)/);
});