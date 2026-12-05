"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const root = path.join(__dirname, "..");
const userPage = fs.readFileSync(path.join(root, "public/user/index.html"), "utf8");
const helpPage = fs.readFileSync(path.join(root, "public/help/index.html"), "utf8");

function functionBody(source, name) {
  const start = source.indexOf("function " + name + "(");
  assert.notEqual(start, -1, "缺少函数 " + name);
  const next = source.indexOf("\n  function ", start + 1);
  return source.slice(start, next === -1 ? source.length : next);
}

test("多标签页只广播非敏感 kind，并保留 storage 事件兜底", () => {
  const broadcast = functionBody(userPage, "broadcastDeferEvent");
  assert.match(broadcast, /postMessage\(\{ kind: String\(kind\) \}\)/);
  assert.doesNotMatch(broadcast, /ownerToken|answer|reply/i);

  const handler = functionBody(userPage, "handleDeferChannelMessage");
  assert.match(handler, /message\.kind/);
  assert.doesNotMatch(handler, /ownerToken|\.answer|reply/i);
  assert.match(userPage, /minglu\.defer\.draft\.v1\./);
  assert.match(userPage, /new BroadcastChannel\("minglu\.defer\.events\.v1"\)/);
});

test("切换或刷新表单时先保存旧草稿、停轮询，再恢复新指纹并启动核验", () => {
  const body = functionBody(userPage, "applySchema");
  const save = body.indexOf("persistDeferDraft()");
  const stop = body.indexOf("stopOwnerPolling(true)");
  const restore = body.indexOf("restoreDeferDraft(schema)");
  const start = body.indexOf("startOwnerPolling()");
  assert.ok(save >= 0 && stop > save && restore > stop && start > restore);
});

test("退出登录不把 ownerToken 拼进地址，并支持保留或清除本地草稿", () => {
  const body = functionBody(userPage, "finishLogout");
  assert.match(body, /location\.href = "login\.html"/);
  assert.doesNotMatch(body, /ownerToken/);
  assert.match(userPage, /id="logoutDialog"/);
  assert.match(userPage, /clearAllDrafts/);
  assert.match(userPage, /保留草稿并退出/);
  assert.match(userPage, /清除草稿并退出/);
});

test("网络失败路径不清空当前输入或已生成卡片", () => {
  const create = functionBody(userPage, "createHelpCard");
  assert.match(create, /当前填写内容已保留/);
  assert.match(create, /confirmBtn\.disabled = false/);

  const share = functionBody(userPage, "startShare");
  assert.doesNotMatch(share, /deferHelpSession = null/);
  assert.match(share, /请改用复制链接/);

  const poll = functionBody(userPage, "refreshOwnerStatus");
  assert.match(poll, /网络暂时断开，保留当前进度/);

  const answer = functionBody(helpPage, "submitItem");
  assert.doesNotMatch(answer, /\.value = ""/);
  assert.match(answer, /连不上服务，请检查网络后再试/);

  const decide = functionBody(userPage, "decisionError");
  assert.match(decide, /这一项还没有确认成功/);
  assert.doesNotMatch(decide, /state\.answers\s*=/);
});

test("过期、卡片丢失和限流都有明确恢复入口", () => {
  const status = functionBody(userPage, "renderHelpCardStatus");
  assert.match(status, /重新生成一张求助卡/);
  assert.match(status, /helpCardLocallyExpired/);
  assert.match(helpPage, /这个链接打不开/);
  assert.match(helpPage, /有效期已经过去/);
  assert.match(helpPage, /请求太频繁/);
  assert.match(helpPage, /重新检查/);
});

test("动态字段进入 HTML 属性时也经过转义", () => {
  assert.match(userPage, /data-jump="' \+ Minglu\.escapeHtml\(p\.key\)/);
  assert.match(userPage, /autocomplete="' \+ Minglu\.escapeHtml\(f\.autocomplete\)/);
  assert.match(userPage, /inputmode="' \+ Minglu\.escapeHtml\(f\.inputmode\)/);
});

test("隐私文案明确范围、建议性质、敏感信息和 24 小时有效期", () => {
  assert.match(userPage, /只发送这些待问项/);
  assert.match(userPage, /不要在待问项里写密码/);
  assert.match(userPage, /求助卡默认 24 小时内有效/);
  assert.match(helpPage, /回答只是建议/);
  assert.match(helpPage, /请不要上传或发送证件照片、密码、验证码/);
  assert.match(helpPage, /求助卡默认 24 小时内有效/);
});