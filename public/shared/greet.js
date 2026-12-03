/**
 * 明路 · 入口语音问候（wangyi 分支新增功能，不改动原有任何逻辑）
 *
 * 做的事：填表页一打开，先主动问一句「要不要语音辅助？」
 *   - 询问是双通道的：机器朗读出问题，同时弹出大号按钮；
 *     页面在 HTTPS 下且麦克风可用时，也可以直接口头回答。
 *   - 回答「不需要」→ 接着问「要不要把字体调大？」；
 *     回答「需要」→ 沿用作品原有的大号字体（fs-2）。
 *   - 回答「需要」语音辅助 → 打开作品原有的朗读开关（setTTS）。
 *
 * 边界（和作品口径一致）：
 *   - 询问用的朗读是独立一次性播报，不预先改变页面的朗读开关；
 *     只有用户明确同意后才开启，选择权在用户。
 *   - 口头回答的识别借用本页已有的 /api/asr 链路（__mlListenOnce）；
 *     识别失败或环境不支持（如 http 打开）就静默降级为纯按钮，不挡流程。
 *   - 不写任何存储，刷新后重新询问，不替用户记住决定。
 */
(function () {
  "use strict";

  /* ---------- 一次性播报（不依赖页面朗读开关） ---------- */
  var canTTS = !!(window.speechSynthesis &&
    typeof window.SpeechSynthesisUtterance === "function");
  var heard = false;     /* 本轮问题是否真的开始播了（Chrome 未交互前可能被拦） */
  var answered = false;  /* 用户是否已作出任何选择 */

  function speakOnce(text, onEnd) {
    if (!canTTS) { if (onEnd) { onEnd(); } return; }
    try { speechSynthesis.cancel(); } catch (e) {}
    var u = new SpeechSynthesisUtterance(text);
    u.lang = "zh-CN";
    u.rate = 1.0;
    var fin = false;
    function done() {
      if (fin) { return; }
      fin = true;
      if (onEnd) { onEnd(); }
    }
    u.onstart = function () { heard = true; };
    u.onend = done;
    u.onerror = done;
    speechSynthesis.speak(u);
    /* 有些浏览器被拦截时 onend/onerror 都不来，兜底放行后续流程 */
    setTimeout(done, 5000);
  }

  /* 浏览器 autoplay 策略可能拦掉「无手势先说话」：用户第一次碰到页面
     （点/按/敲键盘）时若问题还没能播出来，就借这次交互补播一遍。 */
  function armSpeakRetry() {
    if (!canTTS) { return; }
    var evs = ["pointerdown", "keydown", "touchstart"];
    function h() {
      evs.forEach(function (n) { document.removeEventListener(n, h, true); });
      if (heard || answered) { return; }
      askQ(current);
    }
    evs.forEach(function (n) { document.addEventListener(n, h, true); });
  }

  /* ---------- 口头回答识别（借用本页录音 + /api/asr） ---------- */
  var NO_RE = /(不需要|不用|不要|不必|不用了|别开|算了|保持|标准|(^|[\s,，。])否($|[\s,，。]))/;
  var YES_RE = /(需要|要|好|是|行|可以|请|开|用|大|变大|大号|大字)/;

  function parseAnswer(t) {
    var s = String(t || "").trim();
    if (!s) { return null; }
    if (NO_RE.test(s)) { return false; } /* 否定优先，避免「不需要」被「需要」误匹配 */
    if (YES_RE.test(s)) { return true; }
    return null;
  }

  function listenAnswer(cb) {
    if (!window.__mlListenOnce || !window.isSecureContext) { cb(null); return; }
    window.__mlListenOnce(function (text) { cb(parseAnswer(text)); },
      function () { cb(null); }, 6000);
  }

  /* ---------- 弹窗（原生 dialog，样式独立注入，不碰作品 CSS 文件） ---------- */
  var style = document.createElement("style");
  style.textContent = [
    "dialog.greet-dlg { max-width:660px; width:calc(100% - 32px);",
    "  border:2px solid var(--line); border-radius:20px; padding:30px;",
    "  background:var(--paper); color:var(--ink); }",
    "dialog.greet-dlg::backdrop { background:#1b312bcc; }",
    "dialog.greet-dlg h2 { font-size:1.45rem; margin:0 0 10px; line-height:1.5; }",
    "dialog.greet-dlg .greet-desc { font-size:1.08rem; line-height:1.8; margin:0; }",
    "dialog.greet-dlg .greet-btns { display:flex; gap:14px; margin-top:26px; flex-wrap:wrap; }",
    "dialog.greet-dlg .greet-btns button { min-height:64px; min-width:190px;",
    "  font-size:1.18rem; font-weight:700; padding:14px 26px; }",
    "dialog.greet-dlg .greet-note { margin:18px 0 0; font-size:.95rem;",
    "  color:var(--muted); line-height:1.7; }"
  ].join("\n");
  document.head.appendChild(style);

  var dlg = document.createElement("dialog");
  dlg.className = "greet-dlg";
  dlg.setAttribute("aria-labelledby", "greetTitle");
  var html =
    '<h2 id="greetTitle"></h2>' +
    '<p class="greet-desc"></p>' +
    '<div class="greet-btns"></div>' +
    '<p class="greet-note"></p>';
  dlg.innerHTML = html;
  document.body.appendChild(dlg);

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) { n.className = cls; }
    if (text != null) { n.textContent = text; }
    return n;
  }
  function render(q) {
    dlg.querySelector("#greetTitle").textContent = q.title;
    dlg.querySelector(".greet-desc").textContent = q.desc;
    var row = dlg.querySelector(".greet-btns");
    row.textContent = "";
    q.buttons.forEach(function (b) {
      var btn = el("button", "btn" + (b.primary ? "" : " ghost"), b.label);
      btn.type = "button";
      btn.addEventListener("click", function () { finish(b.value); });
      row.appendChild(btn);
      if (b.primary) { btn.focus(); }
    });
    dlg.querySelector(".greet-note").textContent = q.note;
  }

  /* ---------- 两阶段询问 ---------- */
  var Q1 = {
    key: "voice",
    title: "需要语音辅助吗？",
    desc: "开启后，我会把这张表的清单和每一项的讲解读给你听。可以口头回答，也可以点下面的按钮。",
    buttons: [
      { label: "需要，开启朗读", value: true, primary: true },
      { label: "不需要", value: false }
    ],
    speech: "欢迎来到明路填表台。需要语音辅助吗？开启后，我会把这张表的清单和每一项的讲解，读给你听。可以口头回答，也可以点屏幕上的按钮。",
    note: window.isSecureContext ? "正在听你回答，也可以点按钮。" : "当前环境不能语音回答，请点按钮选择。"
  };
  var Q2 = {
    key: "font",
    title: "需要开启大号字体吗？",
    desc: "把屏幕上的文字整体调大一档，看得更清楚。可以口头回答，也可以点下面的按钮。",
    buttons: [
      { label: "需要，字体变大", value: true, primary: true },
      { label: "不需要，保持标准", value: false }
    ],
    speech: "需要开启大号字体吗？需要的话，屏幕上的文字会整体调大一档。可以口头回答，也可以点屏幕上的按钮。",
    note: window.isSecureContext ? "正在听你回答，也可以点按钮。" : "当前环境不能语音回答，请点按钮选择。"
  };

  var current = Q1;
  var retries = 0;
  var gen = 0; /* 代数计数：进入新问题后，旧问题遗留的录音回调一律作废 */

  function guarded(myGen, cb) {
    return function (val) {
      if (myGen !== gen || answered) { return; }
      cb(val);
    };
  }

  function askQ(q) {
    gen++;
    var myGen = gen;
    current = q;
    render(q);
    speakOnce(q.speech, function () {
      if (answered || myGen !== gen) { return; }
      listenAnswer(guarded(myGen, onVoiceAnswer));
    });
  }

  function onVoiceAnswer(val) {
    if (answered) { return; }
    var myGen = gen;
    if (val === null) {
      retries++;
      if (retries > 2) {
        dlg.querySelector(".greet-note").textContent = "没听清你的回答，请直接点按钮选择。";
        return; /* 只剩按钮通道 */
      }
      speakOnce("没听清，请再说一次，或者点屏幕上的按钮。",
        function () {
          if (answered || myGen !== gen) { return; }
          listenAnswer(guarded(myGen, onVoiceAnswer));
        });
      return;
    }
    finish(val);
  }

  /* ---------- 按用户的选择落地（全部复用作品原有开关） ---------- */
  function finish(want) {
    if (answered) { return; }
    answered = true;
    try { if (window.speechSynthesis) { speechSynthesis.cancel(); } } catch (e) {}
    if (current === Q1 && want) {
      /* 开启朗读：和页头「朗读」按钮走同一套 Minglu 开关 */
      if (window.Minglu && Minglu.setTTS) {
        Minglu.setTTS(true);
        var b = document.getElementById("ttsBtn");
        if (b) { b.textContent = "开启"; b.setAttribute("aria-pressed", "true"); }
        Minglu.speak("语音辅助已开启。咱们从读表清单开始，您随时可以按自己的节奏来。");
      }
    } else if (current === Q1 && !want) {
      answered = false; /* 第二个问题还在流程里 */
      askQ(Q2);
      return;
    } else if (current === Q2 && want) {
      /* 开启大号字体：作品原有 fs-2，同步页头「字号」按钮显示 */
      var h = document.documentElement;
      h.classList.remove("fs-3");
      h.classList.add("fs-2");
      var fb = document.getElementById("fontBtn");
      if (fb) { fb.textContent = Minglu && Minglu.fontSizeLabel ? Minglu.fontSizeLabel() : "大"; }
    }
    closeDlg();
  }

  function closeDlg() {
    try { if (dlg.open) { dlg.close(); } } catch (e) {}
    dlg.remove();
  }
  dlg.addEventListener("cancel", function () { answered = true; closeDlg(); });

  /* ---------- 启动 ---------- */
  try { dlg.showModal(); } catch (e) { closeDlg(); return; }
  armSpeakRetry();
  askQ(Q1);
})();
