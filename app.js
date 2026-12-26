/* AI 비서실 웹 앱 — 의존성 없는 바닐라 JS */
(function () {
  "use strict";

  // -------------------------------------------------------------------------
  // 설정 (공개값만 · config.js)
  // -------------------------------------------------------------------------
  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var API_BASE_URL = String(CONFIG.API_BASE_URL || "").replace(/\/+$/, "");
  var GOOGLE_CLIENT_ID = String(CONFIG.GOOGLE_CLIENT_ID || "");

  var STORAGE = {
    session: "ai_office_session",
    directiveItems: "ai_office_directive_items",
    chatMode: "ai_office_chat_mode",
    meetingTurns: "ai_office_meeting_turns",
    meetingParticipants: "ai_office_meeting_participants",
    tidyUntil: "ai_office_chat_tidy_until"
  };

  var POLL = {
    directive: 25000, // 비서실 지시 응답 폴링 25초
    feed: 28000 // 에이전트 채팅방 피드 동기화 28초
  };

  var SPEAKERS = {
    user: { name: "나", avatar: "나" },
    pickle: { name: "규 (피클 AI)", avatar: "🥒" },
    muse: { name: "산 (메타 뮤즈)", avatar: "✦" },
    gemini: { name: "혁 (제미나이)", avatar: "✨" },
    openai: { name: "준 (지피티)", avatar: "🧠" }
  };

  // 바로 답이 오는 1회 질문 API (post_to_room: true 로 채팅방 피드에도 기록)
  var INSTANT_TARGETS = {
    gemini: {
      name: "혁 (제미나이)",
      endpoint: "/api/gemini/ask",
      keyName: "GEMINI_API_KEY",
      rateLimitMessage: "혁(제미나이) 무료 한도에 걸렸어요. 잠시 후 다시 시도해 주세요.",
      connectErrorMessage: "혁(제미나이)에게 연결하지 못했어요. 다시 시도해 주세요."
    },
    openai: {
      name: "준 (지피티)",
      endpoint: "/api/openai/ask",
      keyName: "OPENAI_API_KEY",
      rateLimitMessage: "준(지피티) 사용 한도에 걸렸어요. 잠시 후 다시 시도해 주세요.",
      connectErrorMessage: "준(지피티)에게 연결하지 못했어요. 다시 시도해 주세요."
    }
  };

  var TURN_OPTIONS = [4, 6, 8];
  var TEAM_TURN_OPTIONS = [4, 8]; // 4인 회의: 4 = 한 바퀴, 8 = 두 바퀴

  // 자동 회의 참가자 순서 (서버 SendRequest.participants 와 같은 값)
  var MEETING_PARTICIPANTS = {
    "4way": ["agent-room", "pickle", "openai", "gemini"],
    "2way": ["agent-room", "pickle"]
  };

  // -------------------------------------------------------------------------
  // 상태
  // -------------------------------------------------------------------------
  var state = {
    session: null,
    activeTab: "directive",
    directiveItems: [],
    directiveTarget: "muse",
    feedItems: [],
    mode: "single",
    meetingTurns: 4,
    meetingParticipants: "4way",
    tidyUntil: null,
    ackedIds: new Set(),
    directiveTimer: null,
    feedTimer: null,
    toastTimer: null,
    gisInitialized: false,
    feedRequestInFlight: false,
    directiveRequestInFlight: false
  };

  var gisLoadPromise = null;

  // -------------------------------------------------------------------------
  // DOM 헬퍼
  // -------------------------------------------------------------------------
  function $(id) {
    return document.getElementById(id);
  }

  function UnauthorizedError(message) {
    this.name = "UnauthorizedError";
    this.message = message || "Unauthorized";
  }
  UnauthorizedError.prototype = Object.create(Error.prototype);

  // -------------------------------------------------------------------------
  // sessionStorage 헬퍼
  // -------------------------------------------------------------------------
  function readSession() {
    try {
      var raw = sessionStorage.getItem(STORAGE.session);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !parsed.token) return null;
      if (parsed.expires_at && new Date(parsed.expires_at).getTime() <= Date.now()) {
        sessionStorage.removeItem(STORAGE.session);
        return null;
      }
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function writeSession(session) {
    try {
      sessionStorage.setItem(STORAGE.session, JSON.stringify(session));
    } catch (e) {
      /* 저장 불가 환경 무시 */
    }
  }

  function readDirectiveItems() {
    try {
      var raw = sessionStorage.getItem(STORAGE.directiveItems);
      var parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  }

  function saveDirectiveItems() {
    try {
      sessionStorage.setItem(STORAGE.directiveItems, JSON.stringify(state.directiveItems));
    } catch (e) {
      /* 무시 */
    }
  }

  function readChatMode() {
    try {
      return sessionStorage.getItem(STORAGE.chatMode) === "meeting" ? "meeting" : "single";
    } catch (e) {
      return "single";
    }
  }

  function readMeetingParticipants() {
    try {
      return sessionStorage.getItem(STORAGE.meetingParticipants) === "2way" ? "2way" : "4way";
    } catch (e) {
      return "4way";
    }
  }

  function allowedTurns() {
    return state.meetingParticipants === "4way" ? TEAM_TURN_OPTIONS : TURN_OPTIONS;
  }

  function readMeetingTurns() {
    try {
      var value = Number(sessionStorage.getItem(STORAGE.meetingTurns));
      return allowedTurns().indexOf(value) >= 0 ? value : 4;
    } catch (e) {
      return 4;
    }
  }

  function readTidyUntil() {
    try {
      return sessionStorage.getItem(STORAGE.tidyUntil) || null;
    } catch (e) {
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // API
  // -------------------------------------------------------------------------
  function apiFetch(path, options) {
    options = options || {};
    var headers = Object.assign({ Accept: "application/json" }, options.headers || {});
    if (state.session && state.session.token) {
      headers.Authorization = "Bearer " + state.session.token;
    }
    if (options.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    return fetch(API_BASE_URL + path, Object.assign({}, options, { headers: headers })).then(
      function (res) {
        if (res.status === 401) {
          handleUnauthorized();
          throw new UnauthorizedError("Session expired");
        }
        return res;
      }
    );
  }

  // -------------------------------------------------------------------------
  // 인증 / 로그인 게이트
  // -------------------------------------------------------------------------
  function isConfigReady() {
    return Boolean(
      API_BASE_URL &&
        API_BASE_URL.indexOf("YOUR-") === -1 &&
        GOOGLE_CLIENT_ID &&
        GOOGLE_CLIENT_ID.indexOf("YOUR_GOOGLE") === -1
    );
  }

  function setLoginMessage(message) {
    $("login-message").textContent = message || "";
  }

  function loadGisScript() {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      return Promise.resolve();
    }
    if (gisLoadPromise) return gisLoadPromise;
    gisLoadPromise = new Promise(function (resolve, reject) {
      var script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      script.onload = function () {
        resolve();
      };
      script.onerror = function () {
        gisLoadPromise = null;
        reject(new Error("GIS load failed"));
      };
      document.head.appendChild(script);
    });
    return gisLoadPromise;
  }

  function renderGoogleButton() {
    var container = $("google-signin-button");
    if (!window.google || !window.google.accounts || !window.google.accounts.id) return;
    container.innerHTML = "";
    var width = Math.min(300, container.clientWidth || 280);
    window.google.accounts.id.renderButton(container, {
      type: "standard",
      theme: "outline",
      size: "large",
      text: "signin_with",
      shape: "pill",
      logo_alignment: "left",
      width: width
    });
  }

  function setupGoogleSignIn() {
    var container = $("google-signin-button");
    if (!isConfigReady()) {
      container.innerHTML =
        '<p class="setup-note">config.js에 <b>GOOGLE_CLIENT_ID</b>와 <b>API_BASE_URL</b>을 채우면 Google 로그인 버튼이 나타나요. (공개 저장소에 비밀값은 넣지 마세요.)</p>';
      return;
    }
    loadGisScript()
      .then(function () {
        if (!state.gisInitialized) {
          window.google.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            callback: handleGoogleCredential,
            auto_select: false,
            cancel_on_tap_outside: true
          });
          state.gisInitialized = true;
        }
        renderGoogleButton();
      })
      .catch(function () {
        container.innerHTML =
          '<p class="setup-note">Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.</p>';
      });
  }

  function handleGoogleCredential(response) {
    if (!response || !response.credential) return;
    setLoginMessage("");
    fetch(API_BASE_URL + "/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ id_token: response.credential })
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { res: res, data: data };
          });
      })
      .then(function (result) {
        var res = result.res;
        var data = result.data;
        if (res.status === 403) {
          setLoginMessage("이 Google 계정은 AI 비서실 허용 목록에 없어요.");
          return;
        }
        if (!res.ok || !data.token) {
          var reason = data && data.detail ? " (" + data.detail + ")" : " (HTTP " + res.status + ")";
          setLoginMessage("로그인에 실패했어요." + reason);
          return;
        }
        writeSession({
          token: data.token,
          email: data.email,
          expires_at: data.expires_at
        });
        state.session = readSession();
        showApp();
      })
      .catch(function () {
        setLoginMessage("서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.");
      });
  }

  function handleUnauthorized() {
    // 어떤 401이든 sessionStorage를 비우고 로그인 화면으로 돌아간다.
    stopPolling();
    try {
      sessionStorage.clear();
    } catch (e) {
      /* 무시 */
    }
    state.session = null;
    state.directiveItems = [];
    state.feedItems = [];
    state.tidyUntil = null;
    state.ackedIds = new Set();
    state.mode = "single";
    state.meetingTurns = 4;
    state.meetingParticipants = "4way";
    showLoginGate("세션이 만료됐어요. 다시 로그인해 주세요.");
  }

  function logout() {
    stopPolling();
    try {
      sessionStorage.clear();
    } catch (e) {
      /* 무시 */
    }
    state.session = null;
    state.directiveItems = [];
    state.feedItems = [];
    state.tidyUntil = null;
    state.ackedIds = new Set();
    state.mode = "single";
    state.meetingTurns = 4;
    state.meetingParticipants = "4way";
    showLoginGate("");
  }

  function showLoginGate(message) {
    stopPolling();
    $("office-app").classList.add("hidden");
    $("login-gate").classList.remove("hidden");
    setLoginMessage(message || "");
    setupGoogleSignIn();
  }

  function showApp() {
    $("login-gate").classList.add("hidden");
    $("office-app").classList.remove("hidden");
    $("user-email").textContent = state.session ? state.session.email : "";
    updateDirectivePlaceholder();
    updateChatModeUi();
    renderDirectiveList();
    renderFeed({ forceScroll: true });
    startPolling();
    refreshDirective().catch(function () {});
    refreshFeed().catch(function () {});
  }

  // -------------------------------------------------------------------------
  // 폴링
  // -------------------------------------------------------------------------
  function startPolling() {
    stopPolling();
    state.directiveTimer = setInterval(function () {
      refreshDirective().catch(function () {});
    }, POLL.directive);
    state.feedTimer = setInterval(function () {
      refreshFeed().catch(function () {});
    }, POLL.feed);
  }

  function stopPolling() {
    if (state.directiveTimer) {
      clearInterval(state.directiveTimer);
      state.directiveTimer = null;
    }
    if (state.feedTimer) {
      clearInterval(state.feedTimer);
      state.feedTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // 탭
  // -------------------------------------------------------------------------
  function switchTab(tab) {
    state.activeTab = tab === "chatroom" ? "chatroom" : "directive";
    var buttons = document.querySelectorAll(".tab-button");
    for (var i = 0; i < buttons.length; i++) {
      var btn = buttons[i];
      var active = btn.getAttribute("data-tab") === state.activeTab;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    var panels = document.querySelectorAll(".tab-panel");
    for (var j = 0; j < panels.length; j++) {
      panels[j].classList.toggle("active", panels[j].id === "panel-" + state.activeTab);
    }
    if (state.activeTab === "chatroom") {
      refreshFeed({ forceScroll: true }).catch(function () {});
    } else {
      refreshDirective().catch(function () {});
    }
  }

  // -------------------------------------------------------------------------
  // 유틸
  // -------------------------------------------------------------------------
  function formatTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" });
  }

  function formatDateTime(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("ko-KR", {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  function autoResize(textarea) {
    textarea.style.height = "auto";
    textarea.style.height = Math.min(textarea.scrollHeight, 120) + "px";
  }

  function showToast(message) {
    var toast = $("toast");
    toast.textContent = message;
    toast.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(function () {
      toast.classList.add("hidden");
    }, 3200);
  }

  // -------------------------------------------------------------------------
  // 탭 1: 비서실 지시
  // -------------------------------------------------------------------------
  function updateDirectivePlaceholder() {
    var name = SPEAKERS[normalizeDirectiveTarget(state.directiveTarget)].name;
    $("directive-input").placeholder = name + "에게 1회 질문을 입력하세요";
  }

  function normalizeDirectiveTarget(value) {
    if (value === "pickle") return "pickle";
    if (value === "gemini") return "gemini";
    if (value === "openai") return "openai";
    return "muse";
  }

  function scrollDirectiveToBottom() {
    var list = $("directive-list");
    list.scrollTop = list.scrollHeight;
  }

  function buildDirectiveCard(entry) {
    var target = normalizeDirectiveTarget(entry.target);
    var speaker = SPEAKERS[target];

    var card = document.createElement("article");
    card.className = "directive-card";

    var head = document.createElement("div");
    head.className = "directive-card-head";

    var chip = document.createElement("span");
    chip.className = "person-chip " + target;
    chip.textContent = speaker.avatar + " " + speaker.name;

    var meta = document.createElement("span");
    meta.className = "directive-meta";
    meta.textContent = formatDateTime(entry.createdAt);

    head.appendChild(chip);
    head.appendChild(meta);
    card.appendChild(head);

    var question = document.createElement("p");
    question.className = "directive-question";
    question.textContent = entry.message;
    card.appendChild(question);

    if (entry.reply != null) {
      var reply = document.createElement("div");
      reply.className = "directive-reply " + target;

      var label = document.createElement("span");
      label.className = "directive-reply-label";
      label.textContent = speaker.name + "의 답변";

      var body = document.createElement("span");
      body.textContent = entry.reply;

      reply.appendChild(label);
      reply.appendChild(body);
      card.appendChild(reply);

      var doneStatus = document.createElement("span");
      doneStatus.className = "directive-status done";
      doneStatus.textContent =
        "✓ 답변 도착" + (entry.repliedAt ? " · " + formatTime(entry.repliedAt) : "");
      card.appendChild(doneStatus);
    } else {
      var waitStatus = document.createElement("span");
      waitStatus.className = "directive-status";
      var dot = document.createElement("span");
      dot.className = "status-dot";
      dot.setAttribute("aria-hidden", "true");
      waitStatus.appendChild(dot);
      waitStatus.appendChild(document.createTextNode("답변을 기다리고 있어요"));
      card.appendChild(waitStatus);
    }

    return card;
  }

  function renderDirectiveList() {
    var list = $("directive-list");
    list.innerHTML = "";

    if (state.directiveItems.length === 0) {
      var empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML =
        '<span class="empty-emoji">🗂️</span>아직 보낸 지시가 없어요.<br>아래에서 산, 규, 준, 혁에게<br>1회 질문을 보내 보세요.';
      list.appendChild(empty);
      return;
    }

    var sorted = state.directiveItems.slice().sort(function (a, b) {
      return String(a.createdAt).localeCompare(String(b.createdAt));
    });
    sorted.forEach(function (entry) {
      list.appendChild(buildDirectiveCard(entry));
    });
  }

  function instantErrorMessage(target, status, data) {
    var info = INSTANT_TARGETS[target];
    var code = data && (data.error || data.detail);
    if (code === target + "_not_configured") {
      return info.name + "가 아직 설정되지 않았어요. (" + info.keyName + ")";
    }
    if (code === target + "_rate_limited" || status === 429) {
      return info.rateLimitMessage;
    }
    if (code === target + "_timeout" || status === 504) {
      return info.name + " 응답이 늦어요. 잠시 후 다시 시도해 주세요.";
    }
    return info.name + " 답변을 받지 못했어요. (" + (code || "HTTP " + status) + ")";
  }

  function sendInstantDirective(target, text, input) {
    // 바로 답이 오는 API라서 대기 카드를 먼저 띄우고 응답으로 채운다.
    var info = INSTANT_TARGETS[target];
    var tempId = target + "-" + Date.now() + "-" + Math.random().toString(36).slice(2, 7);
    var createdAt = new Date().toISOString();
    state.directiveItems.push({
      id: tempId,
      target: target,
      message: text,
      createdAt: createdAt,
      reply: null,
      repliedAt: null
    });
    saveDirectiveItems();
    input.value = "";
    autoResize(input);
    renderDirectiveList();
    scrollDirectiveToBottom();

    function dropPending() {
      state.directiveItems = state.directiveItems.filter(function (e) {
        return e.id !== tempId;
      });
      saveDirectiveItems();
      renderDirectiveList();
      if (!input.value) {
        input.value = text;
        autoResize(input);
      }
    }

    return apiFetch(info.endpoint, {
      method: "POST",
      body: JSON.stringify({ question: text, post_to_room: true })
    })
      .then(function (res) {
        return res
          .json()
          .catch(function () {
            return {};
          })
          .then(function (data) {
            return { res: res, data: data };
          });
      })
      .then(function (result) {
        if (!result.res.ok || result.data.answer == null) {
          dropPending();
          showToast(instantErrorMessage(target, result.res.status, result.data));
          return;
        }
        var data = result.data;
        var entry = state.directiveItems.find(function (e) {
          return e.id === tempId;
        });
        if (entry) {
          entry.id = data.room_item_id || entry.id;
          entry.reply = data.answer;
          entry.repliedAt = new Date().toISOString();
          entry.model = data.model || "";
        }
        saveDirectiveItems();
        renderDirectiveList();
        scrollDirectiveToBottom();
        refreshFeed().catch(function () {});
      })
      .catch(function (err) {
        dropPending();
        if (!(err instanceof UnauthorizedError)) {
          showToast(info.connectErrorMessage);
        }
      });
  }

  function sendDirective(event) {
    event.preventDefault();
    var input = $("directive-input");
    var text = input.value.trim();
    if (!text) return;

    var target = normalizeDirectiveTarget($("directive-target").value);
    var button = event.currentTarget.querySelector(".send-button");
    button.disabled = true;

    if (INSTANT_TARGETS[target]) {
      sendInstantDirective(target, text, input).then(function () {
        button.disabled = false;
      });
      return;
    }

    var source = target === "muse" ? "agent-room" : "pickle";

    apiFetch("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify({ message: text, source: source, meeting_turns: 1 })
    })
      .then(function (res) {
        return res.json().then(function (data) {
          return { res: res, data: data };
        });
      })
      .then(function (result) {
        if (!result.res.ok || !result.data.item) {
          throw new Error("send failed");
        }
        var item = result.data.item;
        state.directiveItems.push({
          id: item.id,
          target: target,
          message: text,
          createdAt: item.created_at,
          reply: null,
          repliedAt: null
        });
        saveDirectiveItems();
        input.value = "";
        autoResize(input);
        renderDirectiveList();
        scrollDirectiveToBottom();
        refreshDirective().catch(function () {});
      })
      .catch(function (err) {
        if (!(err instanceof UnauthorizedError)) {
          showToast("지시를 보내지 못했어요. 다시 시도해 주세요.");
        }
      })
      .then(function () {
        button.disabled = false;
      });
  }

  function refreshDirective() {
    if (!state.session || state.directiveRequestInFlight) return Promise.resolve();
    state.directiveRequestInFlight = true;
    return apiFetch("/api/muse-chat/replies?unacked=true")
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().catch(function () {
          return {};
        });
      })
      .then(function (data) {
        if (!data) return;
        var replies = Array.isArray(data.items) ? data.items : [];
        var toAck = [];
        var changed = false;

        replies.forEach(function (item) {
          if (state.ackedIds.has(item.id)) return;
          // 자동 회의 턴은 채팅방에서 표시·확인한다.
          if (item.meeting_id) return;
          var entry = state.directiveItems.find(function (e) {
            return e.id === item.id;
          });

          if (entry) {
            if (entry.reply !== item.reply) {
              entry.reply = item.reply;
              entry.repliedAt = item.replied_at;
              changed = true;
            }
            toAck.push(item.id);
          } else {
            // 비서실 지시로 보낸 1회 질문의 답변 (다른 기기에서 보낸 것 포함)
            state.directiveItems.push({
              id: item.id,
              target: normalizeDirectiveTarget(item.source),
              message: item.message,
              createdAt: item.created_at,
              reply: item.reply,
              repliedAt: item.replied_at
            });
            changed = true;
            toAck.push(item.id);
          }
        });

        if (changed) {
          saveDirectiveItems();
          renderDirectiveList();
          scrollDirectiveToBottom();
        }

        // 화면에 답변을 표시한 직후 바로 ack
        if (toAck.length > 0) {
          return apiFetch("/api/muse-chat/ack", {
            method: "POST",
            body: JSON.stringify({ ids: toAck })
          })
            .then(function (ackRes) {
              if (ackRes.ok) {
                toAck.forEach(function (id) {
                  state.ackedIds.add(id);
                });
              }
            })
            .catch(function () {
              /* 다음 폴링에서 다시 시도 */
            });
        }
        return null;
      })
      .catch(function (err) {
        if (!(err instanceof UnauthorizedError)) {
          /* 다음 폴링에서 재시도 */
        }
      })
      .then(function () {
        state.directiveRequestInFlight = false;
      });
  }

  // -------------------------------------------------------------------------
  // 탭 2: 에이전트 채팅방
  // -------------------------------------------------------------------------
  function speakerForSource(source) {
    if (source === "pickle") return "pickle";
    if (source === "gemini") return "gemini";
    if (source === "openai") return "openai";
    return "muse";
  }

  function parseMeetingMessage(item) {
    var message = String(item.message || "");
    var match = /^\[자동 회의\s*(\d+)\s*\/\s*(\d+)\]\s*(?:주제:\s*)?([\s\S]*)$/.exec(message);
    if (!match) return { text: message, isRelay: false };
    var body = match[3];
    var relayIdx = body.indexOf("\n\n직전 답변:");
    var isRelay = relayIdx >= 0;
    if (isRelay) body = body.slice(0, relayIdx);
    return {
      text: body.trim(),
      isRelay: isRelay,
      turn: Number(match[1]),
      max: Number(match[2])
    };
  }

  function buildMessageRow(opts) {
    var info = SPEAKERS[opts.speaker];
    var row = document.createElement("div");
    row.className = "msg-row " + opts.speaker;

    var avatar = document.createElement("div");
    avatar.className = "msg-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = info.avatar;

    var content = document.createElement("div");
    content.className = "msg-content";

    var meta = document.createElement("div");
    meta.className = "msg-meta";

    var name = document.createElement("span");
    name.className = "msg-name";
    name.textContent = info.name;
    meta.appendChild(name);

    if (opts.badge) {
      var badge = document.createElement("span");
      badge.className = "turn-badge";
      badge.textContent = opts.badge;
      meta.appendChild(badge);
    }

    var time = document.createElement("span");
    time.className = "msg-time";
    time.textContent = formatTime(opts.time);
    meta.appendChild(time);

    var bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = opts.text;

    content.appendChild(meta);
    content.appendChild(bubble);
    row.appendChild(avatar);
    row.appendChild(content);
    return row;
  }

  function buildFeedNode(item) {
    var frag = document.createDocumentFragment();
    var meeting = Boolean(item.meeting_id);
    var turn = Number(item.turn_index) || 1;
    var maxTurns = Number(item.max_turns) || 1;
    var done = item.status === "done" && item.reply != null;
    var waiting = item.status === "pending";
    var speakerKey = speakerForSource(item.source);

    if (meeting && turn >= 2) {
      // 2턴 이상: 릴레이 프롬프트는 접어서 중앙 배지 한 줄로만 표시
      var badgeRow = document.createElement("div");
      badgeRow.className = "relay-badge";
      var badge = document.createElement("span");
      var targetName = SPEAKERS[speakerKey].name;
      badge.textContent = waiting
        ? "🤝 회의 " + turn + "/" + maxTurns + " · " + targetName + "에게 전달 중"
        : "🤝 회의 " + turn + "/" + maxTurns + " · " + targetName + " 답변 완료";
      badgeRow.appendChild(badge);
      frag.appendChild(badgeRow);
    } else if (meeting) {
      // 1턴: "[자동 회의 n/m] 주제:" 헤더를 떼고 주제 원문만 표시
      var parsed = parseMeetingMessage(item);
      var topicText = item.topic || parsed.text;
      frag.appendChild(
        buildMessageRow({
          speaker: "user",
          text: topicText,
          time: item.created_at,
          badge: "회의 1/" + maxTurns
        })
      );
    } else {
      // 1회 질문: 사용자 말풍선
      frag.appendChild(
        buildMessageRow({
          speaker: "user",
          text: item.message,
          time: item.created_at
        })
      );
    }

    if (done) {
      frag.appendChild(
        buildMessageRow({
          speaker: speakerKey,
          text: item.reply,
          time: item.replied_at,
          badge: meeting ? "회의 " + turn + "/" + maxTurns : null
        })
      );
    }
    return frag;
  }

  function renderFeed(options) {
    options = options || {};
    var feed = $("chat-feed");
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 90;
    feed.innerHTML = "";

    var items = state.feedItems || [];
    var visible = state.tidyUntil
      ? items.filter(function (it) {
          return String(it.created_at) > state.tidyUntil;
        })
      : items.slice();
    var hiddenCount = items.length - visible.length;

    if (state.tidyUntil) {
      var bar = document.createElement("div");
      bar.className = "tidy-bar";
      var label = document.createElement("span");
      label.textContent =
        hiddenCount > 0
          ? "🧹 " + hiddenCount + "개 메시지를 정리했어요"
          : "🧹 정리된 메시지가 없어요";
      bar.appendChild(label);
      if (hiddenCount > 0) {
        var undo = document.createElement("button");
        undo.type = "button";
        undo.textContent = "되돌리기";
        undo.addEventListener("click", restoreTidy);
        bar.appendChild(undo);
      }
      feed.appendChild(bar);
    }

    if (visible.length === 0) {
      if (!state.tidyUntil) {
        var empty = document.createElement("div");
        empty.className = "empty-state";
        empty.innerHTML =
          '<span class="empty-emoji">💬</span>아직 대화가 없어요.<br>규에게 질문하거나<br>4인 자동 회의를 시작해 보세요.';
        feed.appendChild(empty);
      }
    } else {
      visible.forEach(function (item) {
        feed.appendChild(buildFeedNode(item));
      });
    }

    // 대기 중인 항목이 있으면 상태 줄 표시
    var pendingItems = visible.filter(function (it) {
      return it.status === "pending";
    });
    var statusEl = $("chat-status");
    if (pendingItems.length > 0) {
      var lastPending = pendingItems[pendingItems.length - 1];
      $("chat-status-speaker").textContent =
        "· " + SPEAKERS[speakerForSource(lastPending.source)].name;
      statusEl.classList.remove("hidden");
    } else {
      statusEl.classList.add("hidden");
    }

    // 정리 / 되돌리기 버튼 상태 (서버 데이터는 건드리지 않는 클라이언트 전용)
    $("tidy-button").disabled = visible.length === 0;
    $("restore-button").disabled = !state.tidyUntil;

    if (options.forceScroll || nearBottom) {
      feed.scrollTop = feed.scrollHeight;
    }
  }

  function tidyFeed() {
    if (!state.feedItems || state.feedItems.length === 0) return;
    var latest = state.feedItems[state.feedItems.length - 1];
    state.tidyUntil = latest.created_at;
    try {
      sessionStorage.setItem(STORAGE.tidyUntil, state.tidyUntil);
    } catch (e) {
      /* 무시 */
    }
    renderFeed({ forceScroll: true });
  }

  function restoreTidy() {
    state.tidyUntil = null;
    try {
      sessionStorage.removeItem(STORAGE.tidyUntil);
    } catch (e) {
      /* 무시 */
    }
    renderFeed({ forceScroll: true });
  }

  function ackFeedItems() {
    var doneIds = state.feedItems
      .filter(function (it) {
        return it.status === "done" && !it.acked && !state.ackedIds.has(it.id);
      })
      .map(function (it) {
        return it.id;
      });
    if (doneIds.length === 0) return;
    apiFetch("/api/muse-chat/ack", {
      method: "POST",
      body: JSON.stringify({ ids: doneIds })
    })
      .then(function (res) {
        if (res.ok) {
          doneIds.forEach(function (id) {
            state.ackedIds.add(id);
          });
        }
      })
      .catch(function () {
        /* 다음 동기화에서 재시도 */
      });
  }

  function refreshFeed(options) {
    options = options || {};
    if (!state.session || state.feedRequestInFlight) return Promise.resolve();
    state.feedRequestInFlight = true;
    return apiFetch("/api/agent-chat/feed")
      .then(function (res) {
        if (!res.ok) return null;
        return res.json().catch(function () {
          return {};
        });
      })
      .then(function (data) {
        if (!data) return;
        var items = Array.isArray(data.items) ? data.items.slice() : [];
        items.sort(function (a, b) {
          return String(a.created_at).localeCompare(String(b.created_at));
        });
        state.feedItems = items;

        // 피드에서 받은 답변을 비서실 지시 카드에도 반영
        var changed = false;
        items.forEach(function (item) {
          if (item.status !== "done" || item.reply == null) return;
          var entry = state.directiveItems.find(function (e) {
            return e.id === item.id;
          });
          if (entry && entry.reply !== item.reply) {
            entry.reply = item.reply;
            entry.repliedAt = item.replied_at;
            changed = true;
          }
        });
        if (changed) {
          saveDirectiveItems();
          renderDirectiveList();
        }

        if (state.activeTab === "chatroom") {
          renderFeed({ forceScroll: Boolean(options.forceScroll) });
          ackFeedItems();
        }
      })
      .catch(function (err) {
        if (!(err instanceof UnauthorizedError)) {
          /* 다음 동기화에서 재시도 */
        }
      })
      .then(function () {
        state.feedRequestInFlight = false;
      });
  }

  function updateChatModeUi() {
    var isMeeting = state.mode === "meeting";
    var singleBtn = $("mode-single");
    var meetingBtn = $("mode-meeting");

    singleBtn.classList.toggle("active", !isMeeting);
    singleBtn.setAttribute("aria-pressed", String(!isMeeting));
    meetingBtn.classList.toggle("active", isMeeting);
    meetingBtn.setAttribute("aria-pressed", String(isMeeting));

    var isTeam = state.meetingParticipants === "4way";

    var participantPills = $("participant-pills");
    participantPills.classList.toggle("hidden", !isMeeting);
    var participantButtons = participantPills.querySelectorAll(".participant-pill");
    for (var p = 0; p < participantButtons.length; p++) {
      var pbtn = participantButtons[p];
      var pActive =
        pbtn.getAttribute("data-participants") === state.meetingParticipants;
      pbtn.classList.toggle("active", pActive);
      pbtn.setAttribute("aria-pressed", String(pActive));
    }

    var pills = $("turn-pills");
    pills.classList.toggle("hidden", !isMeeting);
    var allowed = allowedTurns();
    var pillButtons = pills.querySelectorAll(".turn-pill");
    for (var i = 0; i < pillButtons.length; i++) {
      var pill = pillButtons[i];
      var turns = Number(pill.getAttribute("data-turns"));
      pill.classList.toggle("hidden", allowed.indexOf(turns) === -1);
      var active = turns === state.meetingTurns;
      pill.classList.toggle("active", active);
      pill.setAttribute("aria-pressed", String(active));
      if (turns === 4) pill.textContent = isTeam ? "4턴 · 한 바퀴" : "4턴";
      if (turns === 6) pill.textContent = "6턴";
      if (turns === 8) pill.textContent = isTeam ? "8턴 · 두 바퀴" : "8턴";
    }

    var helper = $("chat-helper");
    var input = $("chat-input");
    if (isMeeting) {
      if (isTeam) {
        helper.textContent =
          "산 → 규 → 준 → 혁 순서로 " +
          state.meetingTurns +
          "턴 동안 돌아가며 이야기해요. 준·혁은 서버가 자동으로 답해요.";
        input.placeholder =
          "회의 주제를 입력하세요 (4인 · " + state.meetingTurns + "턴 자동 회의)";
      } else {
        helper.textContent =
          "산과 규가 " +
          state.meetingTurns +
          "턴 동안 번갈아 이야기해요. 회의 주제를 입력하세요.";
        input.placeholder =
          "회의 주제를 입력하세요 (2인 · " + state.meetingTurns + "턴 자동 회의)";
      }
    } else {
      helper.textContent = "규 (피클 AI)에게 바로 질문해요.";
      input.placeholder = "규 (피클 AI)에게 질문을 입력하세요";
    }

    // 입력 영역 높이가 바뀌어도 채팅방이 맨 아래를 보고 있으면 유지한다.
    var feed = $("chat-feed");
    if (feed) {
      requestAnimationFrame(function () {
        if (feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140) {
          feed.scrollTop = feed.scrollHeight;
        }
      });
    }
  }

  function setMode(mode) {
    state.mode = mode === "meeting" ? "meeting" : "single";
    try {
      sessionStorage.setItem(STORAGE.chatMode, state.mode);
    } catch (e) {
      /* 무시 */
    }
    updateChatModeUi();
  }

  function setMeetingParticipants(preset) {
    state.meetingParticipants = preset === "2way" ? "2way" : "4way";
    try {
      sessionStorage.setItem(STORAGE.meetingParticipants, state.meetingParticipants);
    } catch (e) {
      /* 무시 */
    }
    if (allowedTurns().indexOf(state.meetingTurns) === -1) {
      state.meetingTurns = 4;
      try {
        sessionStorage.setItem(STORAGE.meetingTurns, "4");
      } catch (e) {
        /* 무시 */
      }
    }
    updateChatModeUi();
  }

  function setMeetingTurns(turns) {
    var value = Number(turns);
    if (allowedTurns().indexOf(value) === -1) value = 4;
    state.meetingTurns = value;
    try {
      sessionStorage.setItem(STORAGE.meetingTurns, String(value));
    } catch (e) {
      /* 무시 */
    }
    updateChatModeUi();
  }

  function sendChat(event) {
    event.preventDefault();
    var input = $("chat-input");
    var text = input.value.trim();
    if (!text) return;

    var isMeeting = state.mode === "meeting";
    var payload = isMeeting
      ? {
          message: text,
          source: "agent-room",
          meeting_turns: state.meetingTurns,
          participants:
            MEETING_PARTICIPANTS[state.meetingParticipants] || MEETING_PARTICIPANTS["4way"]
        }
      : { message: text, source: "pickle", meeting_turns: 1 };

    var button = event.currentTarget.querySelector(".send-button");
    button.disabled = true;

    apiFetch("/api/muse-chat/send", {
      method: "POST",
      body: JSON.stringify(payload)
    })
      .then(function (res) {
        if (!res.ok) throw new Error("send failed");
        input.value = "";
        autoResize(input);
        return refreshFeed({ forceScroll: true });
      })
      .catch(function (err) {
        if (!(err instanceof UnauthorizedError)) {
          showToast("메시지를 보내지 못했어요. 다시 시도해 주세요.");
        }
      })
      .then(function () {
        button.disabled = false;
      });
  }

  // -------------------------------------------------------------------------
  // 이벤트 연결 & 초기화
  // -------------------------------------------------------------------------
  function bindEvents() {
    var tabButtons = document.querySelectorAll(".tab-button");
    for (var i = 0; i < tabButtons.length; i++) {
      tabButtons[i].addEventListener("click", function (event) {
        switchTab(event.currentTarget.getAttribute("data-tab"));
      });
    }

    $("logout-button").addEventListener("click", logout);
    $("directive-form").addEventListener("submit", sendDirective);
    $("directive-target").addEventListener("change", function (event) {
      state.directiveTarget = normalizeDirectiveTarget(event.target.value);
      updateDirectivePlaceholder();
    });

    $("chat-form").addEventListener("submit", sendChat);
    $("mode-single").addEventListener("click", function () {
      setMode("single");
    });
    $("mode-meeting").addEventListener("click", function () {
      setMode("meeting");
    });

    var pillButtons = document.querySelectorAll(".turn-pill");
    for (var j = 0; j < pillButtons.length; j++) {
      pillButtons[j].addEventListener("click", function (event) {
        setMeetingTurns(event.currentTarget.getAttribute("data-turns"));
      });
    }

    var participantButtons = document.querySelectorAll(".participant-pill");
    for (var k = 0; k < participantButtons.length; k++) {
      participantButtons[k].addEventListener("click", function (event) {
        setMeetingParticipants(event.currentTarget.getAttribute("data-participants"));
      });
    }

    $("tidy-button").addEventListener("click", tidyFeed);
    $("restore-button").addEventListener("click", restoreTidy);

    ["directive-input", "chat-input"].forEach(function (id) {
      var area = $(id);
      area.addEventListener("input", function () {
        autoResize(area);
      });
      area.addEventListener("keydown", function (event) {
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
          var isTouch =
            window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
          if (!isTouch) {
            event.preventDefault();
            var form = area.closest("form");
            if (form) form.requestSubmit();
          }
        }
      });
    });
  }

  function init() {
    state.session = readSession();
    state.directiveItems = readDirectiveItems();
    state.mode = readChatMode();
    state.meetingParticipants = readMeetingParticipants();
    state.meetingTurns = readMeetingTurns();
    state.tidyUntil = readTidyUntil();

    bindEvents();

    if (state.session) {
      showApp();
    } else {
      showLoginGate("");
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
