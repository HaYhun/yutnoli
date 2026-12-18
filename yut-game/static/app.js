/* 윷놀이 클라이언트 (화면 + 방장 컨트롤러 + 봇)
 *
 * 구조(알파): 방장 브라우저가 게임 상태를 들고 규칙을 판정하고, 서버는 메시지만 중계합니다.
 *   - 봇전: 네트워크 없이 로컬에서 방장 역할을 혼자 수행
 *   - 온라인: 방장이 방을 만들고(코드 4자리), 참가자는 의도(던지기/이동)만 방장에게 보냄
 */
(function () {
  'use strict';
  const E = window.YutEngine;
  const $ = (s, el) => (el || document).querySelector(s);
  const $$ = (s, el) => Array.from((el || document).querySelectorAll(s));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const SIDE_COLORS = ['#ef5350', '#42a5f5', '#66bb6a', '#ffca28'];
  const TS = /[?&]fast=1/.test(location.search) ? 0.06 : 1; // ?fast=1 : 테스트용으로 모든 대기시간 단축

  /* ------------------------------------------------------------------ 상태 */
  const S = {
    screen: 'main',
    mode: null,        // 'bot' | 'online'
    role: null,        // 'host' | 'guest'
    cid: null,         // 내 식별자 (방장은 'host')
    name: '',
    ws: null, pingTimer: null,
    lobby: null,       // 화면에 표시 중인 로비
    game: null,        // 화면에 표시 중인 게임 상태
    auth: null,        // (방장) 실제 게임 상태
    animSeq: 0, botTimer: null,
    queue: [], busy: false, pumping: false,
    selThrow: 0, selFrom: null,
    shownAnim: 0, lastEvtN: 0,
  };

  /* ------------------------------------------------------------------ 화면 전환 / 유틸 */
  function show(name) {
    S.screen = name;
    $$('.screen').forEach((el) => el.classList.toggle('active', el.id === 'scr-' + name));
  }
  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
  }
  function myName() {
    const v = $('#name-input').value.trim().slice(0, 10) || '플레이어';
    try { localStorage.setItem('yut.name', v); } catch (e) { /* 무시 */ }
    return v;
  }
  function seatColor(lobbyMode, i) { return SIDE_COLORS[lobbyMode === 'team' ? i % 2 : i]; }

  /* ------------------------------------------------------------------ 네트워크 */
  function wsUrl() {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  }
  function wsSend(obj) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj)); }

  function connect() {
    return new Promise((resolve, reject) => {
      if (location.protocol === 'file:') { reject(new Error('서버로 실행해야 온라인을 쓸 수 있어요 (uvicorn server:app)')); return; }
      let ws;
      try { ws = new WebSocket(wsUrl()); } catch (e) { reject(e); return; }
      let opened = false;
      ws.onopen = () => {
        opened = true; S.ws = ws; resolve(ws);
        S.pingTimer = setInterval(() => wsSend({ t: 'ping' }), 25000);
      };
      ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch (e) { return; } onServer(m); };
      ws.onerror = () => { if (!opened) reject(new Error('서버에 연결할 수 없어요')); };
      ws.onclose = () => {
        clearInterval(S.pingTimer);
        if (S.ws === ws) {
          S.ws = null;
          if (S.mode === 'online' && S.screen !== 'main' && S.screen !== 'online') { toast('서버 연결이 끊겼어요'); resetSession(); }
        }
      };
    });
  }

  function onServer(m) {
    switch (m.t) {
      case 'created': // 방장
        S.role = 'host'; S.cid = 'host';
        S.lobby = newLobby(m.code);
        S.lobby.seats[0] = { kind: 'human', cid: 'host', name: S.name };
        hostBroadcast();
        break;
      case 'joined': // 참가자
        S.role = 'guest'; S.cid = m.cid;
        $('#online-msg').textContent = '입장 중…';
        break;
      case 'error':
        $('#online-msg').textContent = m.msg; toast(m.msg);
        break;
      case 'peer_join': hostPeerJoin(m.cid, m.name); break;
      case 'peer_leave': hostPeerLeave(m.cid); break;
      case 'from': hostIntent(m.cid, m.data || {}); break;
      case 'msg':
        if (m.data && m.data.k === 'sync') enqueue(m.data);
        else if (m.data && m.data.k === 'reject') { toast(m.data.msg || '입장할 수 없어요'); resetSession(); }
        break;
      case 'closed': toast(m.reason || '방이 닫혔어요'); resetSession(); break;
      default: break;
    }
  }

  function resetSession() {
    clearTimeout(S.botTimer);
    if (S.ws) { try { wsSend({ t: 'leave' }); S.ws.close(); } catch (e) { /* 무시 */ } }
    clearInterval(S.pingTimer);
    S.ws = null; S.mode = null; S.role = null; S.cid = null;
    S.lobby = null; S.game = null; S.auth = null;
    S.queue = []; S.busy = false; S.pumping = false; S.selFrom = null; S.selThrow = 0;
    $('#overItem').hidden = true;
    $('#online-msg').textContent = '';
    show('main');
  }

  /* ------------------------------------------------------------------ 방장: 로비 / 게임 컨트롤러 */
  function newLobby(code) {
    return {
      code: code || null, mode: 'ffa', pieceCount: 4, inGame: false,
      seats: [{ kind: 'empty' }, { kind: 'empty' }, { kind: 'empty' }, { kind: 'empty' }],
    };
  }
  function snapshot(anim) {
    return { k: 'sync', lobby: clone(S.lobby), game: S.auth ? clone(S.auth) : null, anim: anim || null };
  }
  function hostBroadcast(anim) {
    const snap = snapshot(anim);
    if (S.mode === 'online') wsSend({ t: 'bcast', data: snap });
    enqueue(snap);
  }
  function hostPeerJoin(cid, name) {
    const L = S.lobby;
    const reject = (msg) => wsSend({ t: 'to', cid, data: { k: 'reject', msg } });
    if (!L) return reject('방이 준비되지 않았어요');
    if (L.inGame) return reject('이미 게임이 진행 중이에요');
    const i = L.seats.findIndex((s) => s.kind === 'empty');
    if (i < 0) return reject('방이 가득 찼어요');
    L.seats[i] = { kind: 'human', cid, name: String(name || '플레이어').slice(0, 10) };
    hostBroadcast();
  }
  function hostPeerLeave(cid) {
    const L = S.lobby; if (!L) return;
    const i = L.seats.findIndex((s) => s.cid === cid);
    if (i < 0) return;
    if (L.inGame && S.auth) { // 게임 중 이탈 → 봇이 대신
      const gi = S.auth.seats.findIndex((s) => s.cid === cid);
      if (gi >= 0) { S.auth.seats[gi].bot = true; S.auth.seats[gi].cid = null; S.auth.seats[gi].name += '(봇)'; }
      L.seats[i] = { kind: 'bot', name: '봇' + (i + 1) };
    } else {
      L.seats[i] = { kind: 'empty' };
    }
    hostBroadcast(); scheduleBot();
  }

  // 참가자/방장 입력 처리
  function hostIntent(cid, d) {
    const L = S.lobby; if (!L) return;
    if (d.k === 'sit') {
      if (L.inGame) return;
      const to = Number(d.seat);
      if (!(to >= 0 && to < 4) || L.seats[to].kind !== 'empty') return;
      const from = L.seats.findIndex((s) => s.cid === cid);
      if (from < 0) return;
      L.seats[to] = L.seats[from]; L.seats[from] = { kind: 'empty' };
      hostBroadcast();
      return;
    }
    const g = S.auth;
    if (!g || g.phase === 'over') return;
    const seat = g.seats.findIndex((s) => s.cid === cid);
    if (seat < 0 || seat !== g.turn) return;
    if (d.k === 'throw' && g.phase === 'throw') doThrow();
    else if (d.k === 'move' && g.phase === 'move') doMove(d.throwIdx, d.from);
  }

  function doThrow() {
    const g = S.auth;
    const seat = g.turn;
    const t = E.rollThrow();
    E.applyThrow(g, t);
    S.animSeq += 1;
    hostBroadcast({ seq: S.animSeq, seat, id: t.id });
    scheduleBot();
  }
  function doMove(throwIdx, from) {
    const g = S.auth;
    const m = E.getMoves(g).find((x) => x.throwIdx === throwIdx && x.from === from);
    if (!m) return;
    E.applyMove(g, m);
    hostBroadcast(null);
    scheduleBot();
  }

  function scheduleBot() {
    clearTimeout(S.botTimer);
    const g = S.auth;
    if (!g || g.phase === 'over') return;
    if (!g.seats[g.turn].bot) return;
    const delay = (g.phase === 'throw' ? 900 : 1400) * TS;
    const tick = () => {
      if (S.busy) { S.botTimer = setTimeout(tick, 250 * TS); return; }
      const gg = S.auth;
      if (!gg || gg.phase === 'over' || !gg.seats[gg.turn].bot) return;
      if (gg.phase === 'throw') doThrow();
      else {
        const m = E.chooseBotMove(gg);
        if (m) doMove(m.throwIdx, m.from);
      }
    };
    S.botTimer = setTimeout(tick, delay);
  }

  // --- 로비 조작 (방장 전용)
  function lobbyAction(a, v) {
    const L = S.lobby; if (!L || S.role !== 'host' || L.inGame) return;
    if (a === 'mode') {
      L.mode = v;
      if (v === 'team' && S.mode === 'bot') L.seats.forEach((s, i) => { if (s.kind === 'empty') L.seats[i] = { kind: 'bot', name: '봇' + (i + 1) }; });
    } else if (a === 'pieces') {
      L.pieceCount = Number(v);
    } else if (a === 'addbot') {
      if (L.seats[v].kind === 'empty') L.seats[v] = { kind: 'bot', name: '봇' + (Number(v) + 1) };
    } else if (a === 'remove') {
      if (L.seats[v].kind === 'bot') L.seats[v] = { kind: 'empty' };
    } else if (a === 'start') {
      return startGame();
    }
    hostBroadcast();
  }
  function startCheck(L) {
    const filled = L.seats.filter((s) => s.kind !== 'empty');
    if (L.mode === 'team') return filled.length === 4 ? '' : '팀전은 4자리를 모두 채워야 해요 (사람 또는 봇)';
    return filled.length >= 2 ? '' : '2명 이상 필요해요 (봇을 추가해 보세요)';
  }
  function startGame() {
    const L = S.lobby;
    if (startCheck(L)) return;
    const players = L.seats.filter((s) => s.kind !== 'empty').map((s) => ({ name: s.name, bot: s.kind === 'bot', cid: s.kind === 'human' ? s.cid : null }));
    S.auth = E.createGame({ players, mode: L.mode, pieceCount: L.pieceCount });
    L.inGame = true;
    hostBroadcast();
    scheduleBot();
  }
  function backToLobby() {
    if (S.role !== 'host') return;
    clearTimeout(S.botTimer);
    S.auth = null; S.lobby.inGame = false;
    hostBroadcast();
  }

  // 방장/참가자 공통: 입력 보내기
  function act(d) {
    if (S.role === 'host') hostIntent('host', d);
    else wsSend({ t: 'to_host', data: d });
  }

  /* ------------------------------------------------------------------ 표시 큐 (던지기 모션 → 결과 반영) */
  function enqueue(snap) { S.queue.push(snap); if (!S.pumping) pump(); }
  function pump() {
    if (!S.queue.length) { S.pumping = false; S.busy = false; render(); return; }
    S.pumping = true; S.busy = true;
    const m = S.queue.shift();
    if (m.anim && m.game) {
      const who = m.game.seats[m.anim.seat] ? m.game.seats[m.anim.seat].name : '';
      if (S.screen !== 'game') applySnap(m, true); // 화면이 아직 로비면 먼저 전환
      playThrow(who, () => {
        applySnap(m);
        if (S.queue.length) setTimeout(pump, 650 * TS); else pump();
      });
    } else {
      applySnap(m);
      pump();
    }
  }
  function applySnap(m, silent) {
    const prevGame = S.game;
    S.lobby = m.lobby; S.game = m.game;
    if (m.game) {
      if (!prevGame) { S.lastEvtN = m.game.evtSeq; S.shownAnim = 0; S.selThrow = 0; $('#banner').classList.remove('show'); }
      if (S.screen !== 'game') { show('game'); }
      if (!silent) {
        if (m.anim) S.shownAnim = m.anim.seq;
        if (m.game.evt && m.game.evt.n !== S.lastEvtN) {
          S.lastEvtN = m.game.evt.n;
          if (m.game.evt.kind !== 'extra') bigToast(m.game.evt.text);
        }
      }
      if (S.selThrow >= m.game.pending.length) S.selThrow = 0;
      S.selFrom = null;
    } else if (S.lobby) {
      if (S.screen !== 'lobby') show('lobby');
      $('#overItem').hidden = true;
    }
    if (!silent) render();
  }

  function playThrow(who, done) {
    const wrap = $('#boardWrap');
    const ov = document.createElement('div');
    ov.className = 'throw-overlay';
    ov.innerHTML = '<div class="throw-who">' + esc(who) + ' 님이 윷을 던집니다</div><div class="sticks"><div class="stick"></div><div class="stick"></div><div class="stick"></div><div class="stick"></div></div>';
    wrap.appendChild(ov);
    $$('.stick', ov).forEach((st, i) => {
      const r = () => Math.round((Math.random() - 0.5) * 70);
      try {
        st.animate([
          { transform: 'translateY(60px) rotate(' + r() + 'deg) rotateX(0deg)', opacity: 0 },
          { transform: 'translateY(-130px) rotate(' + r() + 'deg) rotateX(540deg)', opacity: 1, offset: 0.45 },
          { transform: 'translateY(0) rotate(' + r() + 'deg) rotateX(1080deg)', opacity: 1 },
        ], { duration: 850, delay: i * 70, easing: 'cubic-bezier(.2,.7,.3,1)', fill: 'both' });
      } catch (e) { /* WAAPI 미지원이면 정지 상태 */ }
    });
    setTimeout(() => { ov.remove(); done(); }, 1000 * TS);
  }
  let bigTimer = null;
  function bigToast(text) {
    const el = $('#toastBig');
    el.textContent = text; el.classList.add('show');
    clearTimeout(bigTimer);
    bigTimer = setTimeout(() => el.classList.remove('show'), 1500);
  }

  /* ------------------------------------------------------------------ 렌더링 */
  function render() {
    if (S.screen === 'lobby') renderLobby();
    else if (S.screen === 'game' && S.game) renderGame();
  }

  function renderLobby() {
    const L = S.lobby; if (!L) return;
    const isHost = S.role === 'host';
    const mySeat = L.seats.findIndex((s) => s.cid === S.cid);
    const err = startCheck(L);
    let html = '<div class="lobby-head"><button class="link" id="lb-leave">← 나가기</button></div>';
    html += '<h2>' + (S.mode === 'online' ? '대기실' : '봇전 설정') + '</h2>';
    if (L.code) {
      html += '<div class="codebox"><div><div class="lbl">방 코드 · 친구에게 알려주세요</div><div class="code">' + esc(L.code) + '</div></div>' +
        '<button class="btn small" id="lb-copy">복사</button></div>';
    }
    html += '<div class="opts"><div class="seg">' +
      '<button data-mode="ffa" class="' + (L.mode === 'ffa' ? 'on' : '') + '" ' + (isHost ? '' : 'disabled') + '>개인전</button>' +
      '<button data-mode="team" class="' + (L.mode === 'team' ? 'on' : '') + '" ' + (isHost ? '' : 'disabled') + '>2:2 팀전</button></div>';
    html += '<div class="optrow"><span>말 개수 (편당)</span>' +
      (isHost ? '<select id="lb-pieces">' + [2, 3, 4, 5].map((n) => '<option value="' + n + '"' + (n === L.pieceCount ? ' selected' : '') + '>' + n + '개</option>').join('') + '</select>' : '<b>' + L.pieceCount + '개</b>') +
      '</div></div>';
    if (L.mode === 'team') html += '<div class="hint">팀전: 1·3번 자리 = 레드팀, 2·4번 자리 = 블루팀 (같은 팀은 말을 함께 사용해요)</div>';
    html += '<div class="seats">';
    L.seats.forEach((s, i) => {
      const color = seatColor(L.mode, i);
      const me = s.cid && s.cid === S.cid;
      const teamTag = L.mode === 'team' ? '<span class="tag team' + (i % 2) + '">' + (i % 2 === 0 ? '레드' : '블루') + '</span>' : '';
      html += '<div class="seat ' + (s.kind === 'empty' ? 'empty ' : '') + (me ? 'me' : '') + '"><span class="no">' + (i + 1) + '</span><span class="dot" style="background:' + color + '"></span>';
      if (s.kind === 'human') {
        html += '<span class="nm">' + esc(s.name) + '<small>' + (s.cid === 'host' ? '방장' : '') + (me ? ' (나)' : '') + '</small></span>' + teamTag;
      } else if (s.kind === 'bot') {
        html += '<span class="nm">🤖 ' + esc(s.name) + '</span>' + teamTag + (isHost ? '<span class="acts"><button class="btn small" data-remove="' + i + '">✕</button></span>' : '');
      } else {
        html += '<span class="nm">비어 있음</span>' + teamTag + '<span class="acts">' +
          (mySeat >= 0 ? '<button class="btn small" data-sit="' + i + '">앉기</button>' : '') +
          (isHost ? '<button class="btn small" data-addbot="' + i + '">+ 봇</button>' : '') + '</span>';
      }
      html += '</div>';
    });
    html += '</div>';
    if (isHost) {
      html += '<div class="err">' + esc(err) + '</div><button class="btn big primary" id="lb-start" ' + (err ? 'disabled' : '') + '>게임 시작</button>';
    } else {
      html += '<p class="hint">방장이 시작하기를 기다리는 중…</p>';
    }
    $('#lobby-root').innerHTML = html;
  }

  /* --- 판 좌표 --- */
  const BL = 70, BR = 590, STEP = (BR - BL) / 5, MID = (BL + BR) / 2;
  const FIN_POS = [632, 632];
  function lerp(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; }
  function nodePos(n) {
    const P5 = [BR, BL], P10 = [BL, BL], P15 = [BL, BR], P0 = [BR, BR], C = [MID, MID];
    if (n === 0) return P0;
    if (n <= 5) return [BR, BR - STEP * n];
    if (n <= 10) return [BR - STEP * (n - 5), BL];
    if (n <= 15) return [BL, BL + STEP * (n - 10)];
    if (n <= 19) return [BL + STEP * (n - 15), BR];
    if (n === 20) return lerp(P5, C, 1 / 3);
    if (n === 21) return lerp(P5, C, 2 / 3);
    if (n === 22) return C;
    if (n === 23) return lerp(C, P15, 1 / 3);
    if (n === 24) return lerp(C, P15, 2 / 3);
    if (n === 25) return lerp(P10, C, 1 / 3);
    if (n === 26) return lerp(P10, C, 2 / 3);
    if (n === 27) return lerp(C, P0, 1 / 3);
    return lerp(C, P0, 2 / 3);
  }
  const NS = 'http://www.w3.org/2000/svg';
  function svg(tag, attrs, parent) {
    const el = document.createElementNS(NS, tag);
    Object.keys(attrs || {}).forEach((k) => el.setAttribute(k, attrs[k]));
    if (parent) parent.appendChild(el);
    return el;
  }
  let boardBuilt = false;
  function buildBoard() {
    if (boardBuilt) return;
    boardBuilt = true;
    const b = $('#board');
    b.innerHTML = '';
    svg('rect', { x: BL, y: BL, width: BR - BL, height: BR - BL, rx: 4, class: 'board-line' }, b);
    svg('line', { x1: BR, y1: BL, x2: BL, y2: BR, class: 'board-line' }, b);
    svg('line', { x1: BL, y1: BL, x2: BR, y2: BR, class: 'board-line' }, b);
    svg('circle', { cx: FIN_POS[0], cy: FIN_POS[1], r: 22, class: 'fin-zone' }, b);
    const ft = svg('text', { x: FIN_POS[0], y: FIN_POS[1], class: 'node-label', style: 'font-size:13px' }, b); ft.textContent = '탈출';
    for (let n = 0; n <= 28; n++) {
      const [x, y] = nodePos(n);
      const big = n === 0 || n === 5 || n === 10 || n === 15 || n === 22;
      svg('circle', { cx: x, cy: y, r: big ? 26 : 15, class: 'node' + (big ? ' big' : '') }, b);
    }
    const [sx, sy] = nodePos(0);
    const st = svg('text', { x: sx, y: sy, class: 'node-label' }, b); st.textContent = '출발';
    svg('g', { id: 'ghosts' }, b);
    svg('g', { id: 'pieces' }, b);
  }

  function myGameSeat(g) { return g.seats.findIndex((s) => s.cid === S.cid); }

  function renderGame() {
    const g = S.game;
    buildBoard();
    const meSeat = myGameSeat(g);
    const myTurn = meSeat === g.turn;
    const canThrow = !S.busy && myTurn && g.phase === 'throw';
    const canMove = !S.busy && myTurn && g.phase === 'move';
    const curSeat = g.seats[g.turn];

    $('#roomtag').textContent = S.lobby && S.lobby.code ? '방 ' + S.lobby.code : '봇전';

    // 상태 문구
    let status;
    const dot = '<span class="who" style="background:' + SIDE_COLORS[curSeat.side] + '"></span>';
    if (g.phase === 'over') status = '게임 종료';
    else if (g.phase === 'throw') status = myTurn ? dot + '내 차례 — 윷을 던지세요' + (g.throwsLeft > 1 ? ' (' + g.throwsLeft + '번)' : '') : dot + esc(curSeat.name) + ' 님이 윷을 던질 차례';
    else status = myTurn ? dot + '움직일 말을 고르세요' : dot + esc(curSeat.name) + ' 님이 말을 고르는 중…';
    $('#status').innerHTML = status;

    // 결과 배너 (글자로만)
    const bn = $('#banner');
    if (g.last) {
      const t = E.THROW_BY_ID[g.last.id];
      const who = g.seats[g.last.seat] ? g.seats[g.last.seat].name : '';
      bn.innerHTML = esc(t.name) + '<small>' + esc(who) + (t.extra ? ' · 한 번 더!' : '') + '</small>';
      bn.classList.add('show');
      if (S.shownAnim && bn.dataset.seq !== String(S.shownAnim)) {
        bn.dataset.seq = String(S.shownAnim);
        bn.classList.remove('pop'); void bn.offsetWidth; bn.classList.add('pop');
      }
    } else bn.classList.remove('show');
    bn.classList.toggle('dim', canMove); // 말 고를 때는 결과 글자를 흐리게 (도착 표시가 가려지지 않도록)

    // 던지기 버튼 / 결과 칩
    const btn = $('#btn-throw');
    btn.hidden = g.phase !== 'throw' || !myTurn;
    btn.disabled = !canThrow;
    const moves = canMove ? E.getMoves(g) : [];
    const chips = $('#chips');
    if (!g.pending.length) chips.innerHTML = '<span class="empty-note">' + (g.phase === 'over' ? '' : '아직 결과가 없어요') + '</span>';
    else {
      chips.innerHTML = g.pending.map((id, i) => {
        const t = E.THROW_BY_ID[id];
        const cls = 'chip' + (t.steps < 0 ? ' back' : '') + (canMove ? ' can' : '') + (canMove && i === S.selThrow ? ' sel' : '');
        return '<button class="' + cls + '" data-chip="' + i + '"' + (canMove ? '' : ' disabled') + '>' + esc(t.name) + '<small>' + (t.steps > 0 ? '+' : '') + t.steps + '</small></button>';
      }).join('');
    }

    // 선택 가능한 말 / 도착 예상
    const sel = moves.filter((m) => m.throwIdx === S.selThrow);
    const movableFrom = {};
    sel.forEach((m) => { movableFrom[m.from] = m; });
    const mySide = curSeat.side;

    // 편 패널
    let sh = '';
    g.sides.forEach((sd, si) => {
      const home = sd.pieces.filter((p) => p.node === E.HOME).length;
      const done = sd.pieces.filter((p) => p.node === E.FIN).length;
      const color = SIDE_COLORS[si];
      const members = g.mode === 'team' ? '<span class="members">' + g.seats.filter((p) => p.side === si).map((p) => esc(p.name) + (p.cid === S.cid ? '(나)' : '')).join(' · ') + '</span>' : '';
      const title = g.mode === 'team' ? (si === 0 ? '레드팀' : '블루팀') : esc(g.seats[si].name) + (g.seats[si].cid === S.cid ? ' (나)' : '') + (g.seats[si].bot ? ' 🤖' : '');
      let tokens = '';
      for (let i = 0; i < home; i++) {
        const movable = i === 0 && si === mySide && movableFrom.home;
        tokens += '<div class="token' + (movable ? ' movable' : '') + (movable && S.selFrom === 'home' ? ' sel' : '') + '" style="background:' + color + '"' + (movable ? ' data-home="1"' : '') + '></div>';
      }
      sh += '<div class="sideblock' + (si === mySide && g.phase !== 'over' ? ' active' : '') + '"><div class="nm"><span class="dot" style="background:' + color + '"></span>' + title + members + '</div>' +
        '<div class="tray"><span class="lbl">대기</span>' + (tokens || '<span class="lbl">-</span>') + '<span class="fin">탈출 ' + done + '/' + g.pieceCount + '</span></div></div>';
    });
    $('#sides').innerHTML = sh;

    // 기록
    $('#log').innerHTML = g.log.slice(-6).map((l) => '<li>' + esc(l) + '</li>').join('');

    renderBoardPieces(g, canMove, movableFrom);

    // 종료 오버레이
    const ov = $('#overItem');
    if (g.phase === 'over' && !S.busy) {
      ov.hidden = false;
      $('#overText').textContent = E.sideName(g, g.winner) + ' 승리!';
      $('#btn-lobby').hidden = S.role !== 'host';
      $('#overHint').textContent = S.role === 'host' ? '' : '방장이 로비로 돌아갈 때까지 기다려 주세요';
    } else ov.hidden = true;
  }

  function renderBoardPieces(g, canMove, movableFrom) {
    const pl = $('#pieces'), gl = $('#ghosts');
    pl.innerHTML = ''; gl.innerHTML = '';
    const curSide = g.seats[g.turn].side;
    g.sides.forEach((sd, si) => {
      const counts = {};
      sd.pieces.forEach((p) => { if (p.node !== E.HOME && p.node !== E.FIN) counts[p.node] = (counts[p.node] || 0) + 1; });
      Object.keys(counts).forEach((k) => {
        const node = Number(k);
        const [x, y] = nodePos(node);
        const movable = canMove && si === curSide && movableFrom[node];
        const grp = svg('g', { class: 'piece' + (movable ? ' movable' : '') + (movable && S.selFrom === node ? ' sel' : ''), transform: 'translate(' + x + ',' + y + ')', 'data-from': String(node) }, pl);
        svg('circle', { class: 'ring', r: 29 }, grp);
        if (counts[k] > 1) svg('circle', { class: 'body', r: 21, cx: -5, cy: -5, fill: SIDE_COLORS[si], opacity: 0.8 }, grp);
        svg('circle', { class: 'body', r: 21, fill: SIDE_COLORS[si] }, grp);
        if (counts[k] > 1) { const t = svg('text', {}, grp); t.textContent = '×' + counts[k]; }
      });
    });
    // 도착 예상 표시
    if (canMove && S.selFrom !== null && movableFrom[S.selFrom]) {
      const m = movableFrom[S.selFrom];
      const color = SIDE_COLORS[curSide];
      const pos = m.fin ? FIN_POS : nodePos(m.to.node);
      const gh = svg('g', { class: 'ghost', transform: 'translate(' + pos[0] + ',' + pos[1] + ')', 'data-ghost': '1' }, gl);
      svg('circle', { r: m.fin ? 26 : 22, fill: m.captures ? '#ff5252' : color, stroke: m.captures ? '#b71c1c' : color }, gh);
      const label = m.fin ? '탈출' : (m.captures ? '잡기' : (m.joins ? '업기' : ''));
      if (label) { const t = svg('text', {}, gh); t.textContent = label; }
    }
  }

  /* ------------------------------------------------------------------ 이벤트 */
  function confirmMove() {
    const g = S.game; if (!g || S.busy) return;
    const moves = E.getMoves(g).filter((m) => m.throwIdx === S.selThrow && m.from === S.selFrom);
    if (!moves.length) return;
    const m = moves[0];
    S.selFrom = null;
    act({ k: 'move', throwIdx: m.throwIdx, from: m.from });
  }
  function pickFrom(from) {
    const g = S.game; if (!g || S.busy) return;
    if (myGameSeat(g) !== g.turn || g.phase !== 'move') return;
    const ok = E.getMoves(g).some((m) => m.throwIdx === S.selThrow && m.from === from);
    if (!ok) return;
    if (S.selFrom === from) confirmMove();
    else { S.selFrom = from; render(); }
  }

  function bindEvents() {
    $('#btn-online').onclick = () => { S.name = myName(); show('online'); };
    $('#btn-bot').onclick = () => {
      S.name = myName(); S.mode = 'bot'; S.role = 'host'; S.cid = 'host';
      S.lobby = newLobby(null);
      S.lobby.seats[0] = { kind: 'human', cid: 'host', name: S.name };
      S.lobby.seats[1] = { kind: 'bot', name: '봇2' };
      hostBroadcast();
      show('lobby');
    };
    $$('[data-go]').forEach((b) => { b.onclick = () => show(b.dataset.go); });

    $('#btn-create').onclick = async () => {
      S.name = myName(); S.mode = 'online';
      $('#online-msg').textContent = '서버에 연결 중…';
      try { await connect(); wsSend({ t: 'create', name: S.name }); $('#online-msg').textContent = ''; }
      catch (e) { S.mode = null; $('#online-msg').textContent = e.message; }
    };
    $('#join-form').onsubmit = async (ev) => {
      ev.preventDefault();
      const code = $('#code-input').value.trim().toUpperCase();
      if (code.length !== 4) { $('#online-msg').textContent = '코드 4자리를 입력하세요'; return; }
      S.name = myName(); S.mode = 'online';
      $('#online-msg').textContent = '서버에 연결 중…';
      try { await connect(); wsSend({ t: 'join', code, name: S.name }); }
      catch (e) { S.mode = null; $('#online-msg').textContent = e.message; }
    };
    $('#code-input').oninput = (e) => { e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); };

    // 로비 (이벤트 위임)
    $('#lobby-root').addEventListener('click', (ev) => {
      const t = ev.target.closest('button'); if (!t) return;
      if (t.id === 'lb-leave') return resetSession();
      if (t.id === 'lb-copy') { try { navigator.clipboard.writeText(S.lobby.code); toast('코드를 복사했어요'); } catch (e) { toast(S.lobby.code); } return; }
      if (t.id === 'lb-start') return lobbyAction('start');
      if (t.dataset.mode) return lobbyAction('mode', t.dataset.mode);
      if (t.dataset.addbot !== undefined) return lobbyAction('addbot', Number(t.dataset.addbot));
      if (t.dataset.remove !== undefined) return lobbyAction('remove', Number(t.dataset.remove));
      if (t.dataset.sit !== undefined) return act({ k: 'sit', seat: Number(t.dataset.sit) });
    });
    $('#lobby-root').addEventListener('change', (ev) => { if (ev.target.id === 'lb-pieces') lobbyAction('pieces', ev.target.value); });

    // 게임
    $('#btn-leave').onclick = () => { if (confirm('게임에서 나갈까요?')) resetSession(); };
    $('#btn-throw').onclick = () => { const g = S.game; if (g && !S.busy && myGameSeat(g) === g.turn && g.phase === 'throw') act({ k: 'throw' }); };
    $('#btn-lobby').onclick = backToLobby;
    $('#chips').addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-chip]'); if (!b || S.busy) return;
      S.selThrow = Number(b.dataset.chip); S.selFrom = null; render();
    });
    $('#board').addEventListener('click', (ev) => {
      if (ev.target.closest('[data-ghost]')) return confirmMove();
      const p = ev.target.closest('.piece.movable');
      if (p) pickFrom(Number(p.dataset.from));
    });
    $('#sides').addEventListener('click', (ev) => { if (ev.target.closest('[data-home]')) pickFrom('home'); });
  }

  /* ------------------------------------------------------------------ 시작 */
  let saved = '';
  try { saved = localStorage.getItem('yut.name') || ''; } catch (e) { /* 무시 */ }
  $('#name-input').value = saved || '플레이어' + (100 + Math.floor(Math.random() * 900));
  bindEvents();
  show('main');

  // 디버그/테스트용
  window.__yut = S;
})();
