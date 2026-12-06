"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const Journey = require(path.join(__dirname, "..", "public", "shared", "journey.js"));
const S = Journey.STATES;
const E = Journey.EVENTS;

test("首页 → 填表 → 保存 → 提交的状态链完整", () => {
  let out = Journey.transition(S.HOME_READY, E.BEGIN_FORM, {});
  assert.equal(out.state, S.FORM_IN_PROGRESS);
  assert.ok(out.effects.includes("showFormFlow"));

  out = Journey.transition(S.FORM_IN_PROGRESS, E.FIELD_SAVE, {});
  assert.equal(out.state, S.FIELD_SAVING);
  assert.ok(out.effects.includes("haptic:ACTION_RECEIVED"));

  out = Journey.transition(S.FIELD_SAVING, E.FIELD_SAVE_OK, { persisted: true });
  assert.equal(out.state, S.FIELD_SAVED);
  assert.ok(out.effects.includes("haptic:ANSWER_SAVED"));

  out = Journey.transition(S.FIELD_SAVED, E.NEXT_FIELD, {});
  assert.equal(out.state, S.FORM_IN_PROGRESS);

  out = Journey.transition(S.FORM_IN_PROGRESS, E.REVIEW_OPEN, {});
  assert.equal(out.state, S.FINAL_REVIEW);
  out = Journey.transition(S.FINAL_REVIEW, E.SUBMIT_ASK, {
    problems: 0, pending: 0, unconfirmedCandidates: 0
  });
  assert.equal(out.state, S.SUBMIT_CONFIRMATION);
  assert.ok(out.effects.includes("haptic:FINAL_SUBMIT_CONFIRMATION"));
  out = Journey.transition(S.SUBMIT_CONFIRMATION, E.SUBMIT_DONE, { confirmed: true });
  assert.equal(out.state, S.SUBMITTED);
});

test("保存未真正落盘时不得进入 FIELD_SAVED，也不得触发成功震动", () => {
  const out = Journey.transition(S.FIELD_SAVING, E.FIELD_SAVE_OK, { persisted: false });
  assert.equal(out.state, S.FIELD_SAVING);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, "NOT_PERSISTED");
  assert.equal(out.effects.length, 0);
});

test("校验错误回到 FIELD_INVALID，并提示长震一次", () => {
  const out = Journey.transition(S.FIELD_SAVING, E.FIELD_SAVE_FAIL, { message: "不能为空" });
  assert.equal(out.state, S.FIELD_INVALID);
  assert.ok(out.effects.includes("haptic:VALIDATION_ERROR"));
});

test("材料雷达：高可信可写也仍是候选；低可信/冲突只能到 RADAR_UNCERTAIN", () => {
  let out = Journey.transition(S.FORM_IN_PROGRESS, E.RADAR_OPEN, {});
  assert.equal(out.state, S.RADAR_PREPARING);
  out = Journey.transition(S.RADAR_PREPARING, E.RADAR_CAMERA_READY, {});
  assert.equal(out.state, S.RADAR_ALIGNING);
  out = Journey.transition(S.RADAR_ALIGNING, E.RADAR_RECOGNIZE, {});
  assert.equal(out.state, S.RADAR_RECOGNIZING);

  const high = Journey.transition(S.RADAR_RECOGNIZING, E.RADAR_FOUND, {
    found: true, writable: true, needsUserConfirmation: true
  });
  assert.equal(high.state, S.RADAR_CANDIDATE_READY);
  assert.ok(high.effects.includes("showCandidate"));

  const low = Journey.transition(S.RADAR_RECOGNIZING, E.RADAR_FOUND, {
    found: true, writable: false, needsUserConfirmation: true
  });
  assert.equal(low.state, S.RADAR_UNCERTAIN);
  assert.ok(low.effects.includes("haptic:RADAR_LOW_CONFIDENCE"));

  const missing = Journey.transition(S.RADAR_RECOGNIZING, E.RADAR_FOUND, { found: false });
  assert.equal(missing.state, S.RADAR_UNCERTAIN);
  assert.equal(missing.reason, "RADAR_NOT_FOUND");
});

test("候选未确认时不能进入 FINAL_REVIEW 之后的提交", () => {
  const out = Journey.transition(S.FINAL_REVIEW, E.SUBMIT_ASK, {
    problems: 0, pending: 0, unconfirmedCandidates: 1
  });
  assert.equal(out.state, S.FINAL_REVIEW);
  assert.equal(out.allowed, false);
  assert.equal(out.reason, "HAS_UNCONFIRMED_CANDIDATE");

  const pending = Journey.transition(S.FINAL_REVIEW, E.SUBMIT_ASK, {
    problems: 0, pending: 2, unconfirmedCandidates: 0
  });
  assert.equal(pending.allowed, false);
  assert.equal(pending.reason, "HAS_PENDING_DEFERRED");
});

test("联系人回复未真正写入时不能进入 FIELD_SAVED", () => {
  const out = Journey.transition(S.REPLY_PENDING_CONFIRMATION, E.REPLY_CONFIRMED, { written: false });
  assert.equal(out.allowed, false);
  assert.equal(out.reason, "NOT_WRITTEN");
  assert.equal(out.state, S.REPLY_PENDING_CONFIRMATION);
});

test("刷新后按真实草稿恢复，不把未确认候选当成完成", () => {
  assert.equal(Journey.deriveInitialState({ answers: 0, pending: 0, unconfirmedCandidates: 0 }), S.HOME_READY);
  assert.equal(Journey.deriveInitialState({ answers: 2, pending: 0 }), S.FORM_IN_PROGRESS);
  assert.equal(Journey.deriveInitialState({ answers: 2, pending: 1 }), S.FIELD_DEFERRED);
  assert.equal(Journey.deriveInitialState({ answers: 2, unconfirmedCandidates: 1 }), S.RADAR_CANDIDATE_READY);
});

test("dispatch 保留历史，RESET 可回到首页", () => {
  let machine = Journey.create(S.HOME_READY);
  let out = Journey.dispatch(machine, E.BEGIN_FORM, {});
  assert.equal(out.machine.state, S.FORM_IN_PROGRESS);
  assert.equal(out.machine.history.length, 2);
  out = Journey.dispatch(out.machine, E.RESET, {});
  assert.equal(out.machine.state, S.HOME_READY);
  assert.equal(out.machine.history.length, 3);
});