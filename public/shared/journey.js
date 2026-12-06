/* ============================================================
   明路 · 统一状态机（journey.js）

   三感体验共用一套状态：首页、填表、保存、校验、材料雷达、
   待问、收到回复、核对与提交。页面只按状态机给出的 effects
   更新反馈，避免“保存失败也震动成功”“未确认却显示已完成”。

   刷新后没有持久化的候选值不会被当作已完成：调用
   deriveInitialState() 按草稿里真实存在的答案/待问项恢复。
   ============================================================ */
(function (global) {
  "use strict";

  var STATES = {
    HOME_READY: "HOME_READY",
    FORM_IN_PROGRESS: "FORM_IN_PROGRESS",
    FIELD_SAVING: "FIELD_SAVING",
    FIELD_SAVED: "FIELD_SAVED",
    FIELD_INVALID: "FIELD_INVALID",
    RADAR_PREPARING: "RADAR_PREPARING",
    RADAR_ALIGNING: "RADAR_ALIGNING",
    RADAR_RECOGNIZING: "RADAR_RECOGNIZING",
    RADAR_CANDIDATE_READY: "RADAR_CANDIDATE_READY",
    RADAR_UNCERTAIN: "RADAR_UNCERTAIN",
    FIELD_DEFERRED: "FIELD_DEFERRED",
    REPLY_RECEIVED: "REPLY_RECEIVED",
    REPLY_PENDING_CONFIRMATION: "REPLY_PENDING_CONFIRMATION",
    FINAL_REVIEW: "FINAL_REVIEW",
    SUBMIT_CONFIRMATION: "SUBMIT_CONFIRMATION",
    SUBMITTED: "SUBMITTED"
  };

  var EVENTS = {
    BEGIN_FORM: "BEGIN_FORM",
    FIELD_SAVE: "FIELD_SAVE",
    FIELD_SAVE_OK: "FIELD_SAVE_OK",
    FIELD_SAVE_FAIL: "FIELD_SAVE_FAIL",
    NEXT_FIELD: "NEXT_FIELD",
    RADAR_OPEN: "RADAR_OPEN",
    RADAR_CAMERA_READY: "RADAR_CAMERA_READY",
    RADAR_RECOGNIZE: "RADAR_RECOGNIZE",
    RADAR_FOUND: "RADAR_FOUND",
    RADAR_UNCERTAIN: "RADAR_UNCERTAIN",
    RADAR_CLOSE: "RADAR_CLOSE",
    DEFER_FIELD: "DEFER_FIELD",
    REPLY_ARRIVED: "REPLY_ARRIVED",
    REPLY_REVIEW: "REPLY_REVIEW",
    REPLY_CONFIRMED: "REPLY_CONFIRMED",
    REVIEW_OPEN: "REVIEW_OPEN",
    SUBMIT_ASK: "SUBMIT_ASK",
    SUBMIT_CONFIRM: "SUBMIT_CONFIRM",
    SUBMIT_DONE: "SUBMIT_DONE",
    BACK_TO_FORM: "BACK_TO_FORM",
    RESET: "RESET"
  };

  var TABLE = {
    HOME_READY: {
      BEGIN_FORM: "FORM_IN_PROGRESS"
    },
    FORM_IN_PROGRESS: {
      FIELD_SAVE: "FIELD_SAVING",
      RADAR_OPEN: "RADAR_PREPARING",
      DEFER_FIELD: "FIELD_DEFERRED",
      REPLY_ARRIVED: "REPLY_RECEIVED",
      REVIEW_OPEN: "FINAL_REVIEW"
    },
    FIELD_SAVING: {
      FIELD_SAVE_OK: "FIELD_SAVED",
      FIELD_SAVE_FAIL: "FIELD_INVALID"
    },
    FIELD_SAVED: {
      NEXT_FIELD: "FORM_IN_PROGRESS",
      RADAR_OPEN: "RADAR_PREPARING",
      DEFER_FIELD: "FIELD_DEFERRED",
      REPLY_ARRIVED: "REPLY_RECEIVED"
    },
    FIELD_INVALID: {
      FIELD_SAVE: "FIELD_SAVING",
      RADAR_OPEN: "RADAR_PREPARING",
      DEFER_FIELD: "FIELD_DEFERRED"
    },
    RADAR_PREPARING: {
      RADAR_CAMERA_READY: "RADAR_ALIGNING",
      RADAR_CLOSE: "FORM_IN_PROGRESS",
      DEFER_FIELD: "FIELD_DEFERRED"
    },
    RADAR_ALIGNING: {
      RADAR_RECOGNIZE: "RADAR_RECOGNIZING",
      RADAR_CLOSE: "FORM_IN_PROGRESS",
      DEFER_FIELD: "FIELD_DEFERRED"
    },
    RADAR_RECOGNIZING: {
      RADAR_FOUND: "RADAR_CANDIDATE_READY",
      RADAR_UNCERTAIN: "RADAR_UNCERTAIN",
      RADAR_CLOSE: "FORM_IN_PROGRESS"
    },
    RADAR_CANDIDATE_READY: {
      FIELD_SAVE: "FIELD_SAVING",
      RADAR_CLOSE: "FORM_IN_PROGRESS",
      DEFER_FIELD: "FIELD_DEFERRED"
    },
    RADAR_UNCERTAIN: {
      RADAR_OPEN: "RADAR_PREPARING",
      RADAR_CLOSE: "FORM_IN_PROGRESS",
      DEFER_FIELD: "FIELD_DEFERRED",
      FIELD_SAVE: "FIELD_SAVING"
    },
    FIELD_DEFERRED: {
      REPLY_ARRIVED: "REPLY_RECEIVED",
      BACK_TO_FORM: "FORM_IN_PROGRESS",
      REVIEW_OPEN: "FINAL_REVIEW"
    },
    REPLY_RECEIVED: {
      REPLY_REVIEW: "REPLY_PENDING_CONFIRMATION",
      REPLY_CONFIRMED: "FIELD_SAVED",
      BACK_TO_FORM: "FORM_IN_PROGRESS"
    },
    REPLY_PENDING_CONFIRMATION: {
      REPLY_CONFIRMED: "FIELD_SAVED",
      REPLY_ARRIVED: "REPLY_RECEIVED",
      BACK_TO_FORM: "FORM_IN_PROGRESS"
    },
    FINAL_REVIEW: {
      SUBMIT_ASK: "SUBMIT_CONFIRMATION",
      BACK_TO_FORM: "FORM_IN_PROGRESS"
    },
    SUBMIT_CONFIRMATION: {
      SUBMIT_DONE: "SUBMITTED",
      BACK_TO_FORM: "FORM_IN_PROGRESS"
    },
    SUBMITTED: {}
  };

  var EFFECTS = {
    BEGIN_FORM: ["showFormFlow", "focusFormTitle"],
    FIELD_SAVE: ["haptic:ACTION_RECEIVED"],
    FIELD_SAVE_OK: ["haptic:ANSWER_SAVED", "announceSaved"],
    FIELD_SAVE_FAIL: ["haptic:VALIDATION_ERROR", "focusField"],
    NEXT_FIELD: ["announceNextField"],
    RADAR_OPEN: ["openRadarIntro"],
    RADAR_CAMERA_READY: ["startGuidance"],
    RADAR_RECOGNIZE: ["stopCamera", "showBusy"],
    RADAR_FOUND: ["haptic:RADAR_TARGET_FOUND", "showCandidate"],
    RADAR_UNCERTAIN: ["haptic:RADAR_LOW_CONFIDENCE", "showUncertain"],
    RADAR_CLOSE: ["restoreFieldFocus"],
    DEFER_FIELD: ["persistDraft", "announceDeferred"],
    REPLY_ARRIVED: ["haptic:NEW_REPLY_RECEIVED", "announceReplyNoFocus"],
    REPLY_REVIEW: ["showConfirmQueue"],
    REPLY_CONFIRMED: ["haptic:ANSWER_SAVED", "persistDraft"],
    REVIEW_OPEN: ["renderReview"],
    SUBMIT_ASK: ["haptic:FINAL_SUBMIT_CONFIRMATION", "showSubmitConfirm"],
    SUBMIT_DONE: ["announceSubmitted"],
    BACK_TO_FORM: ["focusField"],
    RESET: ["showHome"]
  };

  function result(state, allowed, reason, effects) {
    return {
      state: state,
      allowed: allowed,
      reason: reason || "",
      effects: effects || []
    };
  }

  function guardSaveOk(ctx) {
    return !!(ctx && ctx.persisted === true);
  }

  function guardRadarFound(ctx) {
    return !!(ctx && ctx.found === true);
  }

  function guardReplyConfirmed(ctx) {
    return !!(ctx && ctx.written === true);
  }

  function guardSubmitAsk(ctx) {
    var c = ctx || {};
    if (Number(c.problems) > 0) { return "HAS_PROBLEMS"; }
    if (Number(c.pending) > 0) { return "HAS_PENDING_DEFERRED"; }
    if (Number(c.unconfirmedCandidates) > 0) { return "HAS_UNCONFIRMED_CANDIDATE"; }
    return "";
  }

  function transition(current, event, ctx) {
    var from = STATES[current] ? current : STATES.HOME_READY;
    if (event === EVENTS.RESET) {
      return result(STATES.HOME_READY, true, "RESET", EFFECTS.RESET);
    }
    var row = TABLE[from];
    if (!row || !row[event]) {
      return result(from, false, "UNKNOWN_TRANSITION", []);
    }

    if (event === EVENTS.FIELD_SAVE_OK && !guardSaveOk(ctx)) {
      return result(from, false, "NOT_PERSISTED", []);
    }
    if (event === EVENTS.REPLY_CONFIRMED && !guardReplyConfirmed(ctx)) {
      return result(from, false, "NOT_WRITTEN", []);
    }
    if (event === EVENTS.SUBMIT_ASK) {
      var blocked = guardSubmitAsk(ctx);
      if (blocked) { return result(from, false, blocked, []); }
    }
    if (event === EVENTS.SUBMIT_DONE && !(ctx && ctx.confirmed === true)) {
      return result(from, false, "NOT_CONFIRMED", []);
    }
    if (event === EVENTS.RADAR_FOUND) {
      if (!guardRadarFound(ctx)) {
        return result(STATES.RADAR_UNCERTAIN, true, "RADAR_NOT_FOUND", EFFECTS.RADAR_UNCERTAIN);
      }
      if (ctx.writable !== true || ctx.needsUserConfirmation !== true) {
        return result(STATES.RADAR_UNCERTAIN, true, "RADAR_NOT_WRITABLE", EFFECTS.RADAR_UNCERTAIN);
      }
      return result(STATES.RADAR_CANDIDATE_READY, true, "RADAR_READY", EFFECTS.RADAR_FOUND);
    }

    return result(row[event], true, "", EFFECTS[event] || []);
  }

  function create(initialState) {
    var state = STATES[initialState] ? initialState : STATES.HOME_READY;
    return {
      state: state,
      history: [{ event: "INIT", from: "", to: state, at: Date.now() }]
    };
  }

  function dispatch(machine, event, ctx) {
    var base = machine || create();
    var next = transition(base.state, event, ctx);
    return {
      machine: {
        state: next.state,
        history: base.history.concat([{
          event: event,
          from: base.state,
          to: next.state,
          allowed: next.allowed,
          reason: next.reason,
          at: Date.now()
        }]).slice(-40)
      },
      result: next
    };
  }

  function allowedEvents(state) {
    var row = TABLE[state] || {};
    return Object.keys(row);
  }

  function deriveInitialState(info) {
    var data = info || {};
    if (Number(data.unconfirmedCandidates) > 0) {
      return STATES.RADAR_CANDIDATE_READY;
    }
    if (Number(data.pending) > 0) {
      return STATES.FIELD_DEFERRED;
    }
    if (Number(data.answers) > 0) {
      return STATES.FORM_IN_PROGRESS;
    }
    return STATES.HOME_READY;
  }

  var Journey = {
    STATES: STATES,
    EVENTS: EVENTS,
    TABLE: TABLE,
    EFFECTS: EFFECTS,
    transition: transition,
    create: create,
    dispatch: dispatch,
    allowedEvents: allowedEvents,
    deriveInitialState: deriveInitialState
  };

  global.MingluJourney = Journey;
  if (typeof module === "object" && module.exports) {
    module.exports = Journey;
  }
})(typeof window !== "undefined" ? window : globalThis);