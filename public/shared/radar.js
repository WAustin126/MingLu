/* ============================================================
   明路 · 材料雷达界面（radar.js）

   只做当前字段的“材料雷达”：
   - 先说明材料准备与隐私，用户主动点“继续使用摄像头”才申请权限
   - 设备端先做取景质量检查，每次只提示一个动作，并做冷却与去重
   - 上传前裁掉取景框外区域；服务端只返回当前字段的最小候选结果
   - 候选值先回读，本人点“填进去”并通过服务端确认事件后才交给页面写入

   所有失败路径都保留：重新找、听准备方法、手动填写、这项先放着。
   ============================================================ */
(function (global) {
  "use strict";

  var Core = global.MingluRadarCore;
  var hooks = {};
  var els = {};
  var canvas = null;
  var ctx = null;

  var ui = {
    mounted: false,
    open: false,
    field: null,
    config: null,
    ruleVersion: "",
    formId: "",
    trigger: null,
    stream: null,
    loop: 0,
    prevGray: null,
    lastGuidance: null,
    goodFrames: 0,
    lastReadyKey: "",
    busy: false,
    abort: null,
    candidate: null,
    attemptId: "",
    lastFailure: null,
    applied: false,
    deferred: false,
    openSeq: 0
  };

  var PREP_SPEECH = "把材料平放在稳定的桌面上，保持光线充足，避开强反光。" +
    "不需要让整张材料都清晰，只要当前这一项附近清楚。" +
    "系统会一步一步提示向左、向右、靠近、远离，或者改善光线。";

  function $(id) { return document.getElementById(id); }

  function setText(el, text) {
    if (el) { el.textContent = text == null ? "" : String(text); }
  }

  function setStep(name) {
    ["Intro", "Camera", "Busy", "Candidate", "Failure"].forEach(function (key) {
      var section = $("radarStep" + key);
      if (section) { section.hidden = key.toLowerCase() !== name.toLowerCase(); }
    });
    var title = name === "Candidate" ? $("radarCandidateTitle") :
      name === "Failure" ? $("radarFailureTitle") :
      name === "Intro" ? $("radarTitle") : null;
    if (title) {
      try { title.focus(); } catch (e) { /* ignore */ }
    }
  }

  function setServiceNote(text, isError) {
    var el = $("radarServiceNote");
    if (!el) { return; }
    el.textContent = text || "";
    el.classList.toggle("is-error", !!isError);
  }

  function announce(text) {
    if (typeof hooks.announce === "function") { hooks.announce(text); }
  }

  function speak(text) {
    if (typeof hooks.speak === "function") { hooks.speak(text); }
  }

  function haptic(eventName, id) {
    if (typeof hooks.haptic === "function") {
      hooks.haptic(eventName, { id: id });
    }
  }

  function stage(name) {
    if (typeof hooks.onStage === "function") { hooks.onStage(name); }
  }

  function apiUrl(path) {
    var base = Core.deriveApiBase(global.location && global.location.pathname);
    return base + path;
  }

  function requestJson(url, options, timeoutMs, externalSignal) {
    var opts = options || {};
    var controller = null;
    var timedOut = false;
    var aborted = false;
    var timer = 0;
    if (typeof global.AbortController === "function") {
      controller = new global.AbortController();
      if (externalSignal) {
        if (externalSignal.aborted) {
          aborted = true;
          controller.abort();
        } else if (typeof externalSignal.addEventListener === "function") {
          externalSignal.addEventListener("abort", function () {
            aborted = true;
            try { controller.abort(); } catch (e) { /* ignore */ }
          }, { once: true });
        }
      }
    }
    if (timeoutMs) {
      timer = setTimeout(function () {
        timedOut = true;
        if (controller) { try { controller.abort(); } catch (e) { /* ignore */ } }
      }, timeoutMs);
    }
    var init = {
      method: opts.method || "GET",
      headers: opts.headers || {},
      cache: "no-store",
      credentials: "same-origin"
    };
    if (opts.body !== undefined) { init.body = opts.body; }
    if (controller) { init.signal = controller.signal; }

    return fetch(url, init).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (!response.ok) {
          var err = new Error((data && data.error) || ("HTTP " + response.status));
          err.code = (data && data.code) || ("HTTP_" + response.status);
          err.status = response.status;
          throw err;
        }
        if (data === null) {
          var bad = new Error("服务返回了无法识别的内容。");
          bad.code = "INVALID_RESPONSE";
          throw bad;
        }
        return data;
      });
    }).catch(function (err) {
      clearTimeout(timer);
      if (err && err.code && err.code !== "HTTP_0") { throw err; }
      if (timedOut) {
        var timeout = new Error("请求超时。");
        timeout.code = "TIMEOUT";
        throw timeout;
      }
      if (aborted) {
        var cancel = new Error("请求已取消。");
        cancel.code = "ABORTED";
        throw cancel;
      }
      var network = new Error("网络暂时断开。");
      network.code = "NETWORK";
      throw network;
    }).then(function (data) {
      clearTimeout(timer);
      return data;
    }, function (err) {
      clearTimeout(timer);
      throw err;
    });
  }

  function stopLoop() {
    if (ui.loop) { clearInterval(ui.loop); ui.loop = 0; }
  }

  function stopCamera() {
    stopLoop();
    ui.prevGray = null;
    ui.goodFrames = 0;
    ui.lastGuidance = null;
    if (ui.stream) {
      ui.stream.getTracks().forEach(function (track) {
        try { track.stop(); } catch (e) { /* ignore */ }
      });
      ui.stream = null;
    }
    if (els.video) {
      try { els.video.pause(); } catch (e) { /* ignore */ }
      try { els.video.srcObject = null; } catch (e) { /* ignore */ }
    }
  }

  function resetView() {
    ui.field = null;
    ui.config = null;
    ui.ruleVersion = "";
    ui.formId = "";
    ui.candidate = null;
    ui.attemptId = "";
    ui.lastFailure = null;
    ui.applied = false;
    ui.deferred = false;
    ui.lastReadyKey = "";
    ui.busy = false;
    ui.abort = null;
    if (els.apply) { els.apply.disabled = false; }
    if (els.guide) { els.guide.textContent = "把材料放进取景框里"; }
    if (els.failureReason) { els.failureReason.textContent = ""; }
    if (els.candNotice) { els.candNotice.textContent = ""; }
  }

  function close() {
    var trigger = ui.trigger;
    var hadCandidate = !!(ui.candidate && !ui.applied && !ui.deferred);
    var discarded = hadCandidate ? { field: ui.field, result: ui.candidate } : null;
    stopCamera();
    if (ui.abort) { try { ui.abort.abort(); } catch (e) { /* ignore */ } }
    ui.open = false;
    if (els.dialog && els.dialog.open) {
      try { els.dialog.close(); } catch (e) { /* ignore */ }
    }
    resetView();
    if (discarded && typeof hooks.onCandidateDiscarded === "function") {
      hooks.onCandidateDiscarded(discarded);
    }
    if (trigger && typeof trigger.focus === "function" && document.contains(trigger)) {
      try { trigger.focus(); } catch (e) { /* ignore */ }
    }
  }

  function fail(reasonCode, detail) {
    stopCamera();
    ui.busy = false;
    var copy = Core.failureCopy(reasonCode);
    ui.lastFailure = { reason: reasonCode, detail: detail || "" };
    setText(els.failureTitle, copy.title);
    setText(els.failureText, copy.text);
    setText(els.failureReason, detail || "这次没有写入任何内容。");
    setStep("Failure");
    announce(copy.title + " " + copy.text);
    speak(copy.title + " " + copy.text);
  }

  function mapHttpErrorToReason(code) {
    if (code === "RADAR_NOT_CONFIGURED") { return "SERVICE_NOT_CONFIGURED"; }
    if (code === "RULE_VERSION_MISMATCH") { return "RULE_VERSION_MISMATCH"; }
    if (code === "RADAR_RATE_LIMITED") { return "RATE_LIMITED"; }
    if (code === "RADAR_TIMEOUT") { return "TIMEOUT"; }
    if (code === "FIELD_NOT_AUTHORIZED") { return "FIELD_NOT_AUTHORIZED"; }
    if (code === "ATTEMPT_EXPIRED" || code === "ATTEMPT_USED" ||
        code === "ATTEMPT_MISMATCH" || code === "CANDIDATE_NOT_WRITABLE" ||
        code === "CANDIDATE_MISMATCH") {
      return "ATTEMPT_EXPIRED";
    }
    if (code === "INVALID_IMAGE") { return "SERVICE_ERROR"; }
    return "SERVICE_ERROR";
  }

  function checkService() {
    setServiceNote("正在检查识别服务…");
    if (els.continueBtn) { els.continueBtn.disabled = true; }
    var checkSeq = ui.openSeq;
    return requestJson(apiUrl("/radar/status"), { method: "GET" }, 4000)
      .then(function (data) {
        if (!ui.open || checkSeq !== ui.openSeq) { return false; }
        if (!data || data.configured !== true) {
          setServiceNote((data && data.note) || "识别服务未接通。", true);
          fail("SERVICE_NOT_CONFIGURED");
          return false;
        }
        setServiceNote(data.provider === "mock"
          ? "识别服务已接通（测试用 mock，不是真实识别）。只处理当前字段。"
          : "识别服务已接通。只处理当前字段。");
        if (els.continueBtn) { els.continueBtn.disabled = false; }
        return true;
      })
      .catch(function (err) {
        if (!ui.open || checkSeq !== ui.openSeq) { return false; }
        if (err && err.code === "ABORTED") { return false; }
        setServiceNote("连不上识别服务。可以手动填写或先放着。", true);
        fail(err && err.code === "TIMEOUT" ? "TIMEOUT" : "NETWORK");
        return false;
      });
  }

  function open(field, config, ruleVersion) {
    if (!Core || !els.dialog) { return; }
    if (ui.open) { close(); }
    resetView();
    ui.open = true;
    ui.openSeq += 1;
    ui.field = field;
    ui.config = config;
    ui.ruleVersion = ruleVersion;
    ui.formId = hooks.getFormId ? hooks.getFormId() : "";
    ui.trigger = document.activeElement;
    stage("preparing");
    setStep("Intro");
    setText($("radarFieldName"), field && field.label ? field.label : "这一项");
    setText($("radarPermissionText"), "接下来需要使用摄像头，帮你寻找“" +
      (field && field.label ? field.label : "当前字段") +
      "”。只处理当前字段需要的内容；识别结果会先给你听，由你确认后才写入。");
    var materialNames = (config && config.materialTypes || []).map(function (key) {
      return Core.MATERIAL_TYPES[key] || key;
    }).join("、");
    setText($("radarMaterialHint"), materialNames ? "这次需要准备：" + materialNames + "。" : "");
    if (els.dialog && !els.dialog.open) {
      try { els.dialog.showModal(); } catch (e) { /* ignore */ }
    }
    checkService();
  }

  function cameraPermissionState() {
    if (!global.navigator || !global.navigator.permissions ||
        typeof global.navigator.permissions.query !== "function") {
      return Promise.resolve("unknown");
    }
    return global.navigator.permissions.query({ name: "camera" })
      .then(function (status) { return status && status.state ? status.state : "unknown"; })
      .catch(function () { return "unknown"; });
  }

  function getUserMediaCompat() {
    if (!global.navigator || !global.navigator.mediaDevices ||
        typeof global.navigator.mediaDevices.getUserMedia !== "function") {
      return Promise.reject({ name: "NotSupportedError" });
    }
    var constraints = {
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 960 }
      }
    };
    return global.navigator.mediaDevices.getUserMedia(constraints).catch(function (err) {
      if (err && (err.name === "OverconstrainedError" || err.name === "ConstraintNotSatisfiedError")) {
        return global.navigator.mediaDevices.getUserMedia({ audio: false, video: true });
      }
      throw err;
    });
  }

  function startCamera() {
    if (!ui.open) { return; }
    ui.busy = false;
    setStep("Camera");
    stage("aligning");
    if (els.guide) { els.guide.textContent = "正在打开摄像头…"; }
    speak("接下来需要使用摄像头，帮你寻找“" + (ui.field ? ui.field.label : "这一项") + "”。只处理当前这一项，识别结果会先给你听，由你确认后才写入。");
    if (!global.navigator || !global.navigator.mediaDevices ||
        typeof global.navigator.mediaDevices.getUserMedia !== "function") {
      fail("CAMERA_UNSUPPORTED");
      return;
    }
    cameraPermissionState().then(function (initialState) {
      var settled = false;
      var timer = setTimeout(function () {
        settled = true;
        fail("CAMERA_BUSY", "摄像头一直没有响应，可能被别的应用占用。");
      }, 12000);
      getUserMediaCompat().then(function (stream) {
        clearTimeout(timer);
        if (settled) {
          stream.getTracks().forEach(function (track) {
            try { track.stop(); } catch (e) { /* ignore */ }
          });
          return;
        }
        settled = true;
        ui.stream = stream;
        if (!els.video) { fail("CAMERA_UNSUPPORTED"); return; }
        els.video.srcObject = stream;
        var playStarted = false;
        function play() {
          if (playStarted) { return; }
          playStarted = true;
          var p = els.video.play();
          if (p && typeof p.catch === "function") {
            p.catch(function () { startLoop(); });
          } else {
            startLoop();
          }
        }
        if (els.video.readyState >= 2) { play(); }
        else {
          els.video.addEventListener("loadedmetadata", play, { once: true });
          setTimeout(play, 2500);
        }
        startLoop();
      }).catch(function (err) {
        clearTimeout(timer);
        if (settled) { return; }
        settled = true;
        var name = err && err.name ? err.name : "";
        if (name === "NotAllowedError" || name === "PermissionDeniedError") {
          cameraPermissionState().then(function (state) {
            fail((state === "denied" || initialState === "denied") ? "CAMERA_PERMANENT" : "CAMERA_DENIED");
          });
        } else if (name === "NotFoundError" || name === "DevicesNotFoundError") {
          fail("CAMERA_UNSUPPORTED");
        } else if (name === "NotReadableError" || name === "TrackStartError") {
          fail("CAMERA_BUSY");
        } else if (name === "NotSupportedError") {
          fail("CAMERA_UNSUPPORTED");
        } else {
          fail("CAMERA_DENIED", "摄像头没有打开。可以重试、手动填写或先放着。");
        }
      });
    });
  }

  function startLoop() {
    if (!els.video || !canvas) { return; }
    stopLoop();
    ui.prevGray = null;
    ui.lastGuidance = null;
    ui.goodFrames = 0;
    ui.loop = setInterval(tick, 450);
    tick();
  }

  function tick() {
    if (!ui.open || !ui.stream || !els.video) { return; }
    if (els.video.readyState < 2 || !els.video.videoWidth) { return; }
    var w = 160;
    var h = 120;
    if (!canvas) { canvas = document.createElement("canvas"); }
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    if (!ctx) {
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    if (!ctx) { return; }
    try {
      ctx.drawImage(els.video, 0, 0, w, h);
    } catch (e) {
      return;
    }
    var image;
    try {
      image = ctx.getImageData(0, 0, w, h);
    } catch (e) {
      return;
    }
    var gray = new Uint8ClampedArray(w * h);
    for (var i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = Math.round(image.data[p] * 0.299 + image.data[p + 1] * 0.587 + image.data[p + 2] * 0.114);
    }
    var metrics = Core.metricsFromGrayscale(gray, w, h, ui.prevGray);
    ui.prevGray = gray;
    var guide = Core.chooseGuidance(metrics, ui.lastGuidance, Date.now(), 4000);
    if (guide.changed) {
      ui.lastGuidance = guide;
      setText(els.guide, guide.text);
      if (guide.speak) { speak(guide.text); }
    }
    if (guide.code === "READY") {
      ui.goodFrames += 1;
      var readyKey = (ui.field ? ui.field.key : "field") + ":" + ui.openSeq;
      if (ui.goodFrames === 1 && ui.lastReadyKey !== readyKey) {
        ui.lastReadyKey = readyKey;
        haptic("RADAR_TARGET_FOUND", "radar-ready:" + readyKey);
      }
      if (ui.goodFrames >= 2 && !ui.busy) {
        ui.busy = true;
        stopLoop();
        var dataUrl = captureCroppedFrame();
        if (!dataUrl) {
          fail("SERVICE_ERROR", "这一帧没有取到，请重新找一次。");
          return;
        }
        recognize(dataUrl, metrics);
      }
    } else {
      ui.goodFrames = 0;
    }
  }

  function captureCroppedFrame() {
    if (!els.video || !els.video.videoWidth) { return ""; }
    var vw = els.video.videoWidth;
    var vh = els.video.videoHeight;
    var marginX = Math.round(vw * 0.12);
    var marginY = Math.round(vh * 0.12);
    var sw = Math.max(32, vw - marginX * 2);
    var sh = Math.max(32, vh - marginY * 2);
    var maxW = 1280;
    var scale = Math.min(1, maxW / sw);
    var outW = Math.max(32, Math.round(sw * scale));
    var outH = Math.max(32, Math.round(sh * scale));
    var out = document.createElement("canvas");
    out.width = outW;
    out.height = outH;
    var octx = out.getContext("2d");
    if (!octx) { return ""; }
    try {
      octx.drawImage(els.video, marginX, marginY, sw, sh, 0, 0, outW, outH);
      return out.toDataURL("image/jpeg", 0.82);
    } catch (e) {
      return "";
    }
  }

  function recognize(dataUrl, quality) {
    if (!ui.open) { return; }
    setStep("Busy");
    stage("recognizing");
    setText(els.busyText, "正在只查找「" + (ui.field ? ui.field.label : "这一项") + "」，不会读取其他内容…");
    ui.busy = true;
    if (typeof global.AbortController === "function") {
      ui.abort = new global.AbortController();
    }
    var body = JSON.stringify({
      formId: ui.formId,
      fieldId: ui.field ? ui.field.key : "",
      ruleVersion: ui.ruleVersion,
      imageDataUrl: dataUrl,
      quality: quality || {}
    });
    requestJson(apiUrl("/radar/recognize"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body
    }, 25000, ui.abort ? ui.abort.signal : null).then(function (data) {
      if (!ui.open) { return; }
      ui.busy = false;
      ui.abort = null;
      if (!data || data.found !== true) {
        fail((data && data.reason) || "NOT_FOUND");
        return;
      }
      showCandidate(data);
    }).catch(function (err) {
      if (!ui.open) { return; }
      ui.busy = false;
      ui.abort = null;
      if (err && err.code === "ABORTED") { return; }
      fail(mapHttpErrorToReason(err && err.code), err && err.message);
    });
  }

  function candidateFieldLabel() {
    return ui.field && ui.field.label ? ui.field.label : "这一项";
  }

  function showCandidate(data) {
    ui.candidate = data;
    ui.attemptId = data.attemptId || "";
    setText(els.candField, candidateFieldLabel());
    setText(els.candValue, data.candidateValue);
    setText(els.candSource, data.sourceLabel || "没有看清标签");
    setText(els.candLocation, data.sourceLocationDescription || "材料上");
    setText(els.candConfidence, Core.confidenceLabel(data.confidenceLevel) +
      (data.confidenceLevel === "high" ? "（高可信，仍需确认）" : "（需要再确认）"));
    setText(els.candRisk, Core.riskText(data));
    if (els.apply) {
      els.apply.disabled = data.writable !== true;
      els.apply.textContent = data.writable === true ? "填进去" : "这个结果不能直接写入";
    }
    var notice = "";
    if (data.demo) { notice = "这是测试用 mock 结果，不是真实识别。"; }
    if (data.writable !== true) {
      notice = "这个结果不够确定，不能直接写入。请重新听、重新找，或自己填写。";
      haptic("RADAR_LOW_CONFIDENCE", "radar-low:" + (ui.field ? ui.field.key : "") + ":" + ui.openSeq);
    } else if (data.confidenceLevel === "medium") {
      notice = "可信程度中等，建议再听一遍或重新拍摄后再决定。";
    }
    var existing = typeof hooks.getExistingValue === "function" ? hooks.getExistingValue(ui.field) : "";
    if (existing != null && String(existing).trim() && String(existing) !== String(data.candidateValue)) {
      notice += " 这一项原来有内容，填进去会替换；写入后可以撤销。";
    }
    setText(els.candNotice, notice);
    setStep("Candidate");
    var readback = Core.readbackText(candidateFieldLabel(), data);
    announce(readback);
    speak(readback);
    if (typeof hooks.onCandidate === "function") {
      hooks.onCandidate({ field: ui.field, config: ui.config, result: data });
    }
  }

  function replay() {
    if (!ui.candidate) { return; }
    speak(Core.readbackText(candidateFieldLabel(), ui.candidate));
    announce("再听一遍：" + Core.readbackText(candidateFieldLabel(), ui.candidate));
  }

  function applyCandidate() {
    if (!ui.candidate || ui.candidate.writable !== true || !ui.attemptId) { return; }
    if (els.apply) { els.apply.disabled = true; }
    setText(els.candNotice, "正在核对并写入…");
    var body = JSON.stringify({
      attemptId: ui.attemptId,
      formId: ui.formId,
      fieldId: ui.field ? ui.field.key : "",
      ruleVersion: ui.ruleVersion,
      candidateValue: ui.candidate.candidateValue
    });
    requestJson(apiUrl("/radar/confirm"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body
    }, 12000).then(function (data) {
      if (!ui.open) { return; }
      if (!data || data.confirmed !== true) {
        fail("ATTEMPT_EXPIRED", "服务端没有确认这次写入。");
        return;
      }
      ui.applied = true;
      var payload = {
        field: ui.field,
        config: ui.config,
        result: ui.candidate
      };
      var accepted = typeof hooks.onApply === "function" ? hooks.onApply(payload) : true;
      if (accepted === false) {
        ui.applied = false;
        fail("SERVICE_ERROR", "页面没有完成写入，请重新试一次。");
        return;
      }
      close();
    }).catch(function (err) {
      if (!ui.open) { return; }
      if (err && err.code === "ABORTED") { return; }
      fail(mapHttpErrorToReason(err && err.code), err && err.message);
    });
  }

  function defer() {
    var payload = {
      field: ui.field,
      config: ui.config,
      result: ui.candidate,
      failure: ui.lastFailure
    };
    ui.deferred = true;
    close();
    if (typeof hooks.onDefer === "function") { hooks.onDefer(payload); }
  }

  function manual() {
    var field = ui.field;
    close();
    if (typeof hooks.onManual === "function") { hooks.onManual(field); }
  }

  function restart() {
    if (!ui.field || !ui.config) { close(); return; }
    ui.candidate = null;
    ui.attemptId = "";
    ui.applied = false;
    setStep("Intro");
    setText($("radarFieldName"), ui.field.label);
    setServiceNote("正在重新检查识别服务…");
    if (els.continueBtn) { els.continueBtn.disabled = true; }
    checkService().then(function (ok) {
      if (!ok) { return; }
      setStep("Intro");
    });
  }

  function speakPrep() {
    speak(PREP_SPEECH);
    announce(PREP_SPEECH);
  }

  function mount(options) {
    hooks = options || {};
    els.dialog = $("radarDialog");
    if (!els.dialog) { return; }
    els.video = $("radarVideo");
    els.guide = $("radarGuide");
    els.busyText = $("radarBusyText");
    els.failureTitle = $("radarFailureTitle");
    els.failureText = $("radarFailureText");
    els.failureReason = $("radarFailureReason");
    els.candField = $("radarCandField");
    els.candValue = $("radarCandValue");
    els.candSource = $("radarCandSource");
    els.candLocation = $("radarCandLocation");
    els.candConfidence = $("radarCandConfidence");
    els.candRisk = $("radarCandRisk");
    els.candNotice = $("radarCandNotice");
    els.apply = $("radarApply");
    els.continueBtn = $("radarContinue");
    canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 120;
    ctx = canvas.getContext("2d", { willReadFrequently: true });

    $("radarClose").addEventListener("click", close);
    $("radarCancel").addEventListener("click", close);
    els.continueBtn.addEventListener("click", startCamera);
    $("radarListenPrep").addEventListener("click", speakPrep);
    $("radarListenPrep2").addEventListener("click", speakPrep);
    $("radarManual").addEventListener("click", manual);
    $("radarManual2").addEventListener("click", manual);
    $("radarDefer").addEventListener("click", defer);
    $("radarDefer2").addEventListener("click", defer);
    $("radarDefer3").addEventListener("click", defer);
    $("radarBusyCancel").addEventListener("click", function () {
      if (ui.abort) { try { ui.abort.abort(); } catch (e) { /* ignore */ } }
      ui.busy = false;
      startCamera();
    });
    $("radarApply").addEventListener("click", applyCandidate);
    $("radarReplay").addEventListener("click", replay);
    $("radarRetry").addEventListener("click", function () {
      ui.candidate = null;
      ui.attemptId = "";
      ui.applied = false;
      startCamera();
    });
    $("radarAgain").addEventListener("click", restart);
    els.dialog.addEventListener("cancel", function (event) {
      event.preventDefault();
      close();
    });
    global.addEventListener("pagehide", stopCamera);
    ui.mounted = true;
  }

  var Radar = {
    mount: mount,
    open: open,
    close: close,
    _state: ui
  };

  global.MingluRadar = Radar;
})(typeof window !== "undefined" ? window : globalThis);