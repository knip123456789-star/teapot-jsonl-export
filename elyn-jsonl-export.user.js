// ==UserScript==
// @name         엘린 JSONL 내보내기
// @namespace    elyn-jsonl-export
// @version      1.0.2
// @description  엘린 채팅방의 대화 전문을 실리태번 호환 JSONL 파일로 저장합니다.
// @match        https://elyn.ai/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

// 엘린 JSONL 내보내기 — 지금 채팅방에 보이는 대화(선택된 답변만)를 처음부터 끝까지 저장
(() => {
  if (window.__elynJsonlExport) return;
  window.__elynJsonlExport = true;

  const API = "https://api.elyn.ai/api/v1";

  // ── 불러오기 ────────────────────────────────────────────────────
  // 로그인 정보는 엘린 쿠키에서 그때그때 읽고, 엘린 서버에만 보냄
  function token() {
    const m = document.cookie.match(/(?:^|;\s*)elyn-access-token=([^;]+)/);
    return m && decodeURIComponent(m[1]);
  }
  async function api(path, query) {
    const t = token();
    if (!t) throw new Error("NO_AUTH");
    const res = await fetch(API + path + (query ? "?" + new URLSearchParams(query) : ""), {
      headers: { Authorization: "Bearer " + t, "X-Elyn-Client": "web" },
    });
    if (res.ok) return res.json();
    throw new Error(res.status === 401 ? "NO_AUTH" : "HTTP_" + res.status);
  }

  // 채팅방 정보에는 페르소나 번호만 있어서, 이름은 페르소나 목록에서 찾음
  async function personaName(s) {
    const own = s.persona && s.persona.name;
    if (own) return own;
    const id = s.personaId || s.persona_id || (s.persona && s.persona.id);
    const list = ((await api("/personas").catch(() => null)) || {}).personas || [];
    let p = id ? list.find((x) => x.id === id) : list.find((x) => x.isCurrentlyChosen);
    if (!p && id) {
      const d = (await api("/personas/" + encodeURIComponent(id)).catch(() => null)) || {};
      p = d.persona || (d.personas && d.personas[0]) || d;
    }
    return (p && p.name) || "";
  }

  async function load(chatId, onProgress) {
    const base = "/sessions/" + encodeURIComponent(chatId);
    const s = ((await api(base)).sessions || [])[0] || {};

    // 턴(depth)마다 지금 선택된 답변 하나만 남김
    const byDepth = new Map();
    const add = (list) => {
      const before = byDepth.size;
      for (const c of list || []) {
        const old = byDepth.get(c.depth);
        if (c.activated === false || (old && old.activated && !c.activated)) continue;
        byDepth.set(c.depth, c);
      }
      onProgress(byDepth.size);
      return byDepth.size - before;
    };
    add((await api(base + "/chats")).chats);
    // 앞부분이 잘려서 왔으면 처음까지 이어서 불러옴
    while (byDepth.size) {
      const first = Math.min(...byDepth.keys());
      if (!(first > 0)) break;
      if (!add((await api(base + "/chats", { num_latest_depth: 200, before_depth: first })).chats)) break;
    }

    const str = (v) => (typeof v === "string" ? v : "");
    return {
      char: str(s.character && s.character.name) || str(s.name) || "캐릭터",
      user: str(await personaName(s)) || "나",
      createdMs: toMs(s.createdAt || s.created_at),
      turns: [...byDepth.values()].sort((a, b) => a.depth - b.depth)
        .map((c) => ({ user: str(c.user_message), char: str(c.assistant_message), ms: toMs(c.created_at || c.createdAt) })),
    };
  }

  const chatIdFromUrl = () => {
    const m = location.pathname.match(/^\/(?:[a-z]{2}(?:-[a-z]+)?\/)?chat\/([^/?#]+)/i);
    return m && m[1] !== "new" ? decodeURIComponent(m[1]) : null;
  };

  // ── 변환 ────────────────────────────────────────────────────────
  const toMs = (t) => {
    if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
    // 시간대 표시가 없는 시각은 UTC로 봄
    if (typeof t === "string") return Date.parse(/T[\d:.]+$/.test(t) ? t + "Z" : t);
    return NaN;
  };
  const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : "");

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

  function convert({ char, user, createdMs, turns: all }, charOnly) {
    const turns = dedupe(all);
    const fill = (s) => s.replace(/\{\{user\}\}/gi, () => user).replace(/\{\{char\}\}/gi, () => char);
    const line = (isUser, mes, ms) => ({ name: isUser ? user : char, is_user: isUser, is_system: false, send_date: iso(ms), mes: fill(mes), extra: {} });
    const out = [];
    let empty = 0;
    for (const t of turns) {
      if (t.user.trim() && !charOnly) out.push(line(true, t.user, t.ms));
      if (t.char.trim()) out.push(line(false, t.char, t.ms));
      else empty++;
    }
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
  const ERR = {
    NO_AUTH: "로그인 정보를 못 찾았어요. 새로고침한 뒤 다시 눌러 주세요.",
    PAGING: "이전 대화를 끝까지 못 불러와서 저장하지 않았어요.",
    EMPTY: "저장할 대화를 찾지 못했어요.",
  };

  let host, btn, menu, toast, timer, running = false;
  function buildUI() {
    host = document.createElement("div");
    host.id = "elyn-jsonl-export";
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
      const data = await load(chatId, (n) => say(`불러오는 중… (${n}턴)`));
      const r = convert(data, charOnly);
      if (!r.count || r.empty === r.turns) throw new Error("EMPTY");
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
