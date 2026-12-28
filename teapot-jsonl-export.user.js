// ==UserScript==
// @name         티팟 JSONL 내보내기
// @namespace    teapot-jsonl-export
// @version      1.1.2
// @description  티팟 채팅방의 대화 전문을 실리태번 호환 JSONL 파일로 저장합니다.
// @match        https://teapotchat.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

// 티팟 JSONL 내보내기 — 지금 채팅방에 보이는 대화(선택된 답변만)를 처음부터 끝까지 저장
(() => {
  if (window.__tpJsonlExport) return;
  window.__tpJsonlExport = true;

  const API = "https://api.teapotchat.com";
  let capturedAuth = null; // 메모리에만 보관, 티팟 API 외에는 보내지 않음

  // ── 1. 인증 ─────────────────────────────────────────────────────
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      const url = typeof input === "string" ? input : input && (input.url || input.href);
      if (url && url.startsWith(API + "/")) {
        const h = (init && init.headers) || (input instanceof Request ? input.headers : null);
        const v = h && new Headers(h).get("Authorization");
        if (v) capturedAuth = v;
      }
    } catch (_) {}
    return origFetch.apply(this, arguments);
  };

  function readFirebaseToken() {
    return new Promise((resolve) => {
      let req;
      try { req = indexedDB.open("firebaseLocalStorageDb"); } catch (_) { return resolve(null); }
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        const done = (v) => { db.close(); resolve(v); };
        try {
          const all = db.transaction("firebaseLocalStorage", "readonly").objectStore("firebaseLocalStorage").getAll();
          all.onsuccess = () => {
            const item = (all.result || []).find((r) => r && r.value && r.value.stsTokenManager);
            const m = item && item.value.stsTokenManager;
            done(m && m.accessToken && (!m.expirationTime || m.expirationTime > Date.now() + 30000) ? "Bearer " + m.accessToken : null);
          };
          all.onerror = () => done(null);
        } catch (_) { done(null); }
      };
    });
  }

  async function api(path, query) {
    const qs = query ? "?" + new URLSearchParams(query) : "";
    const tries = [...new Set([capturedAuth, await readFirebaseToken()].filter(Boolean))];
    if (!tries.length) throw new Error("NO_AUTH");
    let last;
    for (const auth of tries) {
      const res = await origFetch.call(window, API + path + qs, { headers: { Authorization: auth } });
      if (res.ok) return res.json();
      last = res.status;
      if (last !== 401 && last !== 403) break;
    }
    throw new Error(last === 401 || last === 403 ? "NO_AUTH" : "HTTP_" + last);
  }

  // ── 2. 불러오기 ─────────────────────────────────────────────────
  async function fetchMessages(chatId, onProgress) {
    const byId = new Map();
    let before = null;
    for (;;) {
      const q = { limit: 500 };
      if (before != null) q.before_index = before;
      const d = await api(`/v1/chat/chats/${encodeURIComponent(chatId)}/messages`, q);
      const size = byId.size;
      for (const m of d.messages || []) byId.set(m.id, m);
      onProgress(byId.size);
      const next = d.next_before_index;
      if (next == null) break;
      // 끝까지 못 받았는데 완성본처럼 저장하지 않도록 중단
      if (next === before || byId.size === size) throw new Error("PAGING");
      before = next;
    }
    return [...byId.values()];
  }

  // ── 3. 변환 ─────────────────────────────────────────────────────
  const toMs = (t) => {
    if (typeof t === "number") return t;
    if (typeof t === "string") return Date.parse(t);
    const s = t && (t.seconds ?? t._seconds);
    return typeof s === "number" ? s * 1000 : NaN;
  };
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : "");
  const joinText = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").join("\n") : typeof v === "string" ? v : "");

  // 페르소나 이름: 방별 설정(states)의 user_profile이 우선, 없으면 채팅방 정보
  function profileName(o, depth = 0) {
    if (!o || typeof o !== "object" || depth > 5) return "";
    const n = o.user_profile && o.user_profile.user_name;
    if (typeof n === "string" && n.trim()) return n.trim();
    for (const v of Object.values(o)) { const r = profileName(v, depth + 1); if (r) return r; }
    return "";
  }

  function selected(m) {
    if (m.selected_response) return m.selected_response;
    const l = Array.isArray(m.llm_response) ? m.llm_response : [];
    return l[m.response_idx ?? l.length - 1] || {};
  }

  // 사이트에 같은 턴이 따로따로 여러 번 기록된 경우 하나만 남김 (바로 이어진 턴끼리만 비교)
  function dedupe(turns) {
    const out = [];
    for (const t of turns) {
      const p = out[out.length - 1];
      const u = t.user.trim(), c = t.char.trim();
      if (p) {
        const pu = p.user.trim(), pc = p.char.trim();
        // 입력과 답변이 모두 같음 → 뒤엣것을 버림
        if (u === pu && c === pc && (u || c)) continue;
        // 같은 입력을 다시 보냈는데 앞엣것은 답변이 없거나 확정되지 않음 → 실패한 앞엣것을 버림
        if (u && u === pu && c && (!pc || p.pending)) { out[out.length - 1] = t; continue; }
      }
      out.push(t);
    }
    return out;
  }

  function convert(chat, states, messages, charOnly) {
    const char = chat.oc_name || "캐릭터";
    const user = profileName(states) || profileName(chat) || chat.persona_user_name || "나";
    const createdMs = toMs(chat.time_created || chat.created_at);
    const line = (isUser, mes, ms) => ({ name: isUser ? user : char, is_user: isUser, is_system: false, send_date: iso(ms), mes, extra: {} });

    const rows = messages.filter((m) => !m.is_deleted).map((m) => ({ m, ms: toMs(m.time_created) }));
    // 티팟 화면과 같은 순서: 작성 시각순
    rows.sort((a, b) => (a.ms || 0) - (b.ms || 0) || (a.m.index ?? 0) - (b.m.index ?? 0));

    const out = [];
    let empty = 0;
    const all = rows.map(({ m, ms }) => {
      const sr = selected(m);
      let u = typeof sr.user_chat === "string" ? sr.user_chat : typeof m.user_chat === "string" ? m.user_chat : "";
      if (!u.trim() && Array.isArray(m.user_images) && m.user_images.length) u = "[사진]";
      return { user: u, char: joinText(sr.response), ms };
    });
    const turns = dedupe(all);
    for (const t of turns) {
      if (t.user.trim() && !charOnly) out.push(line(true, t.user, t.ms));
      if (t.char.trim()) out.push(line(false, t.char, t.ms));
      else empty++;
    }

    // 시작 메시지(첫 상황)는 메시지 목록이 아니라 채팅방 정보에 들어 있음
    let start = joinText(chat.start_setting && chat.start_setting.start_message);
    start = start.replace(/\{\{user\}\}/gi, () => user).replace(/\{\{char\}\}/gi, () => char);
    const sameStart = out[0] && !out[0].is_user && out[0].mes.trim() === start.trim();
    if (start.trim() && !sameStart) out.unshift(line(false, start, createdMs));

    const header = { user_name: user, character_name: char, create_date: iso(createdMs), chat_metadata: {} };
    return { text: [header, ...out].map((o) => JSON.stringify(o)).join("\n") + "\n", count: out.length, empty, char, user, dup: all.length - turns.length, turns: turns.length };
  }

  function save(text, name) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "application/x-ndjson" }));
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const safe = (s) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 60) || "chat";

  // ── 4. 화면 ─────────────────────────────────────────────────────
  const chatIdFromUrl = () => {
    const m = location.pathname.match(/^\/chat\/([^/?#]+)/);
    return m && m[1] !== "new" ? decodeURIComponent(m[1]) : null;
  };
  const ERR = {
    NO_AUTH: "로그인 정보를 못 찾았어요. 새로고침한 뒤 다시 눌러 주세요.",
    PAGING: "이전 대화를 끝까지 못 불러와서 저장하지 않았어요.",
    EMPTY: "저장할 대화를 찾지 못했어요.",
  };

  let host, btn, menu, toast, timer, running = false;
  function buildUI() {
    host = document.createElement("div");
    host.id = "tp-jsonl-export";
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .btn{position:fixed;right:14px;bottom:180px;z-index:2147483645;width:40px;height:40px;border-radius:50%;border:none;
          background:#2563eb;color:#fff;font-size:18px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.25)}
        .btn:hover{background:#1d4ed8} .btn:disabled{opacity:.6;cursor:wait}
        .toast{position:fixed;right:62px;bottom:182px;z-index:2147483645;max-width:240px;padding:8px 12px;border-radius:10px;
          background:#1f2937;color:#fff;font:13px/1.5 system-ui,"Malgun Gothic",sans-serif}
        .toast:empty{display:none}
        .menu{position:fixed;right:62px;bottom:180px;z-index:2147483646;display:flex;flex-direction:column;width:170px;padding:6px;border-radius:12px;
          background:#fff;box-shadow:0 4px 20px rgba(0,0,0,.25)}
        .menu[hidden]{display:none}
        .menu button{padding:9px 12px;border:none;border-radius:8px;background:none;color:#111;text-align:left;cursor:pointer;
          font:14px/1.4 system-ui,"Malgun Gothic",sans-serif}
        .menu button:hover,.menu button:focus-visible{background:#e8effd}
        @media (prefers-color-scheme:dark){.menu{background:#1f2937}.menu button{color:#f3f4f6}
          .menu button:hover,.menu button:focus-visible{background:#374151}}
      </style>
      <button class="btn" title="대화를 JSONL로 저장" aria-label="대화를 JSONL로 저장">⬇</button>
      <div class="menu" hidden><button class="all">전체 대화</button><button class="char">캐릭터 답변만</button></div>
      <div class="toast" role="status"></div>`;
    btn = root.querySelector(".btn");
    toast = root.querySelector(".toast");
    menu = root.querySelector(".menu");
    btn.onclick = () => { say(""); menu.hidden = !menu.hidden; };
    root.querySelector(".all").onclick = () => run(false);
    root.querySelector(".char").onclick = () => run(true);
    // 메뉴 바깥을 누르면 닫기
    document.addEventListener("pointerdown", (e) => { if (!e.composedPath().includes(host)) menu.hidden = true; }, true);
    document.documentElement.appendChild(host);
  }
  function say(t, ms) {
    clearTimeout(timer);
    toast.textContent = t;
    if (ms) timer = setTimeout(() => (toast.textContent = ""), ms);
  }

  async function run(charOnly) {
    menu.hidden = true;
    const chatId = chatIdFromUrl();
    if (!chatId || running) return;
    running = btn.disabled = true;
    try {
      say("불러오는 중…");
      const c = await api(`/v1/chat/chats/${encodeURIComponent(chatId)}`);
      const states = await api(`/v1/chat/chats/${encodeURIComponent(chatId)}/states`).catch(() => null);
      const msgs = await fetchMessages(chatId, (n) => say(`불러오는 중… (${n}턴)`));
      const r = convert(c.chat || c, states, msgs, charOnly);
      if (!r.count || (r.turns && r.empty === r.turns)) throw new Error("EMPTY");
      const d = new Date(), p = (n) => String(n).padStart(2, "0");
      save(r.text, `${safe(r.char)}_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${charOnly ? "_답변만" : ""}.jsonl`);
      say(`저장 완료: 메시지 ${r.count}개` + (r.empty ? ` (답변이 빈 턴 ${r.empty}개)` : "") + (r.dup ? ` · 중복 ${r.dup}턴 제외` : "") + (r.user === "나" ? " · 페르소나 이름을 못 찾아 '나'로 저장했어요" : ""), 6000);
    } catch (e) {
      say(ERR[e.message] || `실패했어요 (${e.message}). 잠시 후 다시 시도해 주세요.`, 10000);
    } finally { running = btn.disabled = false; }
  }

  setInterval(() => {
    if (!document.body) return;
    if (!host) buildUI();
    const inChat = !!chatIdFromUrl();
    btn.style.display = inChat ? "" : "none";
    if (!inChat) menu.hidden = true;
  }, 500);
})();
