/*
 * 윷놀이 규칙 엔진 (브라우저 / Node 공용)
 *
 * 판 번호
 *   0        : 출발/탈출구 (오른쪽 아래)
 *   1~19     : 바깥 길 (반시계). 5, 10, 15 는 모서리
 *   20,21    : 5번 모서리에서 중앙으로 가는 지름길 (route 'A')
 *   22       : 중앙
 *   23,24    : 중앙에서 15번 모서리로 (route 'A')
 *   25,26    : 10번 모서리에서 중앙으로 (route 'B')
 *   27,28    : 중앙에서 출발점으로 (route 'B')
 *   HOME(-1) : 아직 올리지 않은 말,  FIN(99) : 탈출 완료
 *
 * 규칙 요약
 *   - 결과 10종(빽모-5 빽윷-4 빽걸-3 빽개-2 빽도-1 도 개 걸 윷 모) 확률 동일
 *   - 모/윷/빽모/빽윷 → 한 번 더, 상대 말 잡기 → 한 번 더
 *   - 같은 편 말이 같은 칸에 있으면 업혀서 함께 이동
 *   - 탈출: 탈출구(0)에 도달했을 때 남은 이동수가 양수이거나,
 *           탈출구에 서 있는 말이 양수를 던졌을 때. (딱 맞게 도착하면 탈출구에 머묾)
 *   - 빽: 올라와 있는 말이 있어야 사용 가능, 시작점 뒤로 넘어가는 빽은 빽도(-1)만 인정
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.YutEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOME = -1;
  const FIN = 99;

  const THROWS = [
    { id: 'backmo',  name: '빽모', steps: -5, extra: true },
    { id: 'backyut', name: '빽윷', steps: -4, extra: true },
    { id: 'backgul', name: '빽걸', steps: -3, extra: false },
    { id: 'backgae', name: '빽개', steps: -2, extra: false },
    { id: 'backdo',  name: '빽도', steps: -1, extra: false },
    { id: 'do',      name: '도',   steps: 1,  extra: false },
    { id: 'gae',     name: '개',   steps: 2,  extra: false },
    { id: 'gul',     name: '걸',   steps: 3,  extra: false },
    { id: 'yut',     name: '윷',   steps: 4,  extra: true },
    { id: 'mo',      name: '모',   steps: 5,  extra: true },
  ];
  const THROW_BY_ID = {};
  THROWS.forEach((t) => { THROW_BY_ID[t.id] = t; });

  /* ---------- 판 이동 ---------- */

  // 한 칸 앞으로. first=true 이면 이번 이동의 첫 걸음(모서리/중앙에서 지름길 선택 가능)
  function stepFwd(node, route, first) {
    if (first) {
      if (node === 5 && route === 'O') return [20, 'A'];
      if (node === 10 && route === 'O') return [25, 'B'];
      if (node === 22) return [27, 'B'];
    }
    if (route === 'A') {
      if (node === 24) return [15, 'O'];
      return [node + 1, 'A'];
    }
    if (route === 'B') {
      if (node === 25) return [26, 'B'];
      if (node === 26) return [22, 'B'];
      if (node === 22) return [27, 'B'];
      if (node === 27) return [28, 'B'];
      if (node === 28) return [0, 'B'];
    }
    if (node === 19) return [0, 'O'];
    return [node + 1, 'O'];
  }

  // 한 칸 뒤로
  function stepBack(node, route) {
    if (route === 'A') {
      if (node === 20) return [5, 'O'];
      return [node - 1, 'A'];
    }
    if (route === 'B') {
      if (node === 25) return [10, 'O'];
      if (node === 26) return [25, 'B'];
      if (node === 22) return [26, 'B'];
      if (node === 27) return [22, 'B'];
      if (node === 28) return [27, 'B'];
      if (node === 0) return [28, 'B'];
    }
    if (node === 0) return [19, 'O'];
    return [node - 1, 'O'];
  }

  // 앞으로 n칸. 결과: {fin:true} | {node, route}
  function simulateForward(node, route, n) {
    let cur = node, r = route, first = true;
    for (let i = 0; i < n; i++) {
      if (cur === 0) return { fin: true }; // 탈출구에서 남은 이동수가 양수
      const nx = stepFwd(cur, r, first);
      cur = nx[0]; r = nx[1]; first = false;
    }
    return { node: cur, route: r };
  }

  // 뒤로 n칸. 시작점(0) 뒤로 넘어가는 이동은 n===1(빽도)일 때만 인정. 불가면 null
  function simulateBack(node, route, n) {
    let cur = node, r = route;
    for (let i = 0; i < n; i++) {
      if (cur === 0 && n > 1) return null;
      const nx = stepBack(cur, r);
      cur = nx[0]; r = nx[1];
    }
    return { node: cur, route: r };
  }

  // 탈출까지 남은 걸음 수(최단). 봇 평가용
  function distToExit(node, route) {
    if (node === 0) return 1;
    const opts = [stepFwd(node, route, false)];
    if (node === 5 || node === 10 || node === 22) opts.push(stepFwd(node, route, true));
    let best = Infinity;
    for (const o of opts) best = Math.min(best, 1 + distToExit(o[0], o[1]));
    return best;
  }

  /* ---------- 게임 상태 ---------- */

  function log(state, msg) {
    state.log.push(msg);
    if (state.log.length > 40) state.log.shift();
  }
  function setEvt(state, kind, text) {
    state.evtSeq += 1;
    state.evt = { n: state.evtSeq, kind, text };
  }

  // players: [{name, bot, cid}]  (2~4명). mode: 'ffa' | 'team'(4명 필요, 좌석 0·2 vs 1·3)
  function createGame(opts) {
    const players = opts.players;
    const mode = opts.mode === 'team' ? 'team' : 'ffa';
    const pieceCount = opts.pieceCount || 4;
    if (mode === 'team' && players.length !== 4) throw new Error('팀전은 4명이 필요합니다');
    if (players.length < 2 || players.length > 4) throw new Error('인원은 2~4명');
    const sideCount = mode === 'team' ? 2 : players.length;
    const sides = [];
    for (let s = 0; s < sideCount; s++) {
      const pieces = [];
      for (let i = 0; i < pieceCount; i++) pieces.push({ id: s * 10 + i, node: HOME, route: 'O' });
      sides.push({ pieces });
    }
    const seats = players.map((p, i) => ({
      name: p.name, bot: !!p.bot, cid: p.cid || null,
      side: mode === 'team' ? i % 2 : i,
    }));
    return {
      mode, pieceCount, seats, sides,
      turn: 0, turnNo: 1, phase: 'throw', throwsLeft: 1, pending: [],
      last: null, winner: null, log: ['게임 시작!'], evtSeq: 0, evt: null,
    };
  }

  function sideName(state, s) {
    if (state.mode === 'team') {
      const names = state.seats.filter((p) => p.side === s).map((p) => p.name).join(' · ');
      return (s === 0 ? '레드팀' : '블루팀') + ' (' + names + ')';
    }
    return state.seats[s].name;
  }

  function rollThrow(rng) {
    const r = (rng || Math.random)();
    return THROWS[Math.min(THROWS.length - 1, Math.floor(r * THROWS.length))];
  }

  function nextTurn(state) {
    state.turn = (state.turn + 1) % state.seats.length;
    state.turnNo += 1;
    state.phase = 'throw';
    state.throwsLeft = 1;
    state.pending = [];
  }

  // 현재 차례 플레이어가 id 결과로 할 수 있는 이동 목록
  function movesForThrow(state, id) {
    const t = THROW_BY_ID[id];
    const side = state.seats[state.turn].side;
    const sd = state.sides[side];
    const groups = [];
    const home = sd.pieces.find((p) => p.node === HOME);
    if (home && t.steps > 0) groups.push({ from: 'home', ids: [home.id], node: HOME, route: 'O' });
    const byNode = {};
    sd.pieces.forEach((p) => {
      if (p.node === HOME || p.node === FIN) return;
      (byNode[p.node] = byNode[p.node] || []).push(p);
    });
    Object.keys(byNode).forEach((k) => {
      const ps = byNode[k];
      groups.push({ from: Number(k), ids: ps.map((p) => p.id), node: Number(k), route: ps[0].route });
    });

    const res = [];
    for (const g of groups) {
      let dest;
      if (t.steps > 0) {
        dest = g.from === 'home' ? { node: t.steps, route: 'O' } : simulateForward(g.node, g.route, t.steps);
      } else {
        dest = g.from === 'home' ? null : simulateBack(g.node, g.route, -t.steps);
      }
      if (!dest) continue;
      let captures = 0;
      let joins = 0;
      if (!dest.fin) {
        state.sides.forEach((o, oi) => {
          o.pieces.forEach((p) => {
            if (p.node !== dest.node) return;
            if (oi !== side) captures += 1;
            else if (!g.ids.includes(p.id)) joins += 1;
          });
        });
      }
      res.push({
        from: g.from, ids: g.ids, route: g.route,
        fin: !!dest.fin, to: dest.fin ? null : { node: dest.node, route: dest.route },
        captures, joins,
      });
    }
    return res;
  }

  function getMoves(state) {
    if (state.phase !== 'move') return [];
    const out = [];
    state.pending.forEach((id, idx) => {
      movesForThrow(state, id).forEach((m) => { m.throwIdx = idx; m.throwId = id; out.push(m); });
    });
    return out;
  }

  // 쓸 수 없는 결과(빽 등) 버리고, 할 일이 없으면 다음 차례로
  function normalize(state) {
    if (state.phase !== 'move') return;
    state.pending = state.pending.filter((id) => {
      const ok = movesForThrow(state, id).length > 0;
      if (!ok) log(state, THROW_BY_ID[id].name + ' → 움직일 수 있는 말이 없어 무효');
      return ok;
    });
    if (state.pending.length === 0) {
      if (state.throwsLeft > 0) state.phase = 'throw';
      else nextTurn(state);
    }
  }

  function applyThrow(state, t) {
    if (state.phase !== 'throw') throw new Error('던질 차례가 아닙니다');
    const who = state.seats[state.turn].name;
    state.throwsLeft -= 1;
    state.pending.push(t.id);
    state.last = { seat: state.turn, id: t.id };
    log(state, who + ': ' + t.name);
    if (t.extra) {
      state.throwsLeft += 1;
      log(state, who + ': ' + t.name + ' → 한 번 더!');
      setEvt(state, 'extra', t.name + '! 한 번 더');
    }
    if (state.throwsLeft === 0) {
      state.phase = 'move';
      normalize(state);
    }
    return state;
  }

  function applyMove(state, mv) {
    if (state.phase !== 'move') throw new Error('이동 단계가 아닙니다');
    const seat = state.seats[state.turn];
    const side = seat.side;
    const sd = state.sides[side];
    const id = state.pending[mv.throwIdx];
    if (id === undefined) throw new Error('없는 결과');
    state.pending.splice(mv.throwIdx, 1);
    const t = THROW_BY_ID[id];
    const pieces = sd.pieces.filter((p) => mv.ids.includes(p.id));
    let captured = 0;

    if (mv.fin) {
      pieces.forEach((p) => { p.node = FIN; p.route = 'O'; });
      log(state, seat.name + ': ' + t.name + ' → 말 ' + pieces.length + '개 탈출!');
      setEvt(state, 'fin', '탈출! ×' + pieces.length);
    } else {
      state.sides.forEach((o, oi) => {
        if (oi === side) return;
        o.pieces.forEach((p) => {
          if (p.node === mv.to.node) { p.node = HOME; p.route = 'O'; captured += 1; }
        });
      });
      const joined = sd.pieces.some((p) => p.node === mv.to.node && !mv.ids.includes(p.id));
      pieces.forEach((p) => { p.node = mv.to.node; p.route = mv.to.route; });
      sd.pieces.forEach((p) => { if (p.node === mv.to.node) p.route = mv.to.route; });
      if (captured) {
        state.throwsLeft += 1;
        log(state, seat.name + ': 말 ' + captured + '개를 잡았다! 한 번 더!');
        setEvt(state, 'capture', '잡았다! 한 번 더');
      } else if (joined) {
        log(state, seat.name + ': 말을 업었다');
        setEvt(state, 'stack', '업었다!');
      }
    }

    if (sd.pieces.every((p) => p.node === FIN)) {
      state.phase = 'over';
      state.winner = side;
      state.pending = [];
      state.throwsLeft = 0;
      log(state, sideName(state, side) + ' 승리!');
      return state;
    }
    if (state.throwsLeft > 0) {
      state.phase = 'throw';
    } else {
      state.phase = 'move';
      normalize(state);
    }
    return state;
  }

  /* ---------- 봇 ---------- */

  // 다음 한 번의 던지기로 node 칸이 공격받을 확률(0~1)
  function attackProb(state, side, node) {
    let hits = 0;
    state.sides.forEach((sd, si) => {
      if (si === side) return;
      const seen = {};
      let hasHome = false;
      sd.pieces.forEach((p) => {
        if (p.node === FIN) return;
        if (p.node === HOME) { hasHome = true; return; }
        if (seen[p.node]) return;
        seen[p.node] = true;
        THROWS.forEach((t) => {
          const d = t.steps > 0 ? simulateForward(p.node, p.route, t.steps) : simulateBack(p.node, p.route, -t.steps);
          if (d && !d.fin && d.node === node) hits += 1;
        });
      });
      if (hasHome) THROWS.forEach((t) => { if (t.steps > 0 && t.steps === node) hits += 1; });
    });
    return Math.min(1, hits / 10);
  }

  function chooseBotMove(state, rng) {
    const rand = rng || Math.random;
    const moves = getMoves(state);
    if (!moves.length) return null;
    const side = state.seats[state.turn].side;
    let best = null, bestScore = -Infinity;
    moves.forEach((m) => {
      const size = m.ids.length;
      const before = m.from === 'home' ? 21 : distToExit(m.from, m.route);
      let s = 0;
      if (m.fin) {
        s += 60 + 20 * size;
      } else {
        const after = distToExit(m.to.node, m.to.route);
        s += (before - after) * 2;
        if (m.captures) s += 45 + 15 * m.captures;
        if (m.joins) s += 8;
        s -= attackProb(state, side, m.to.node) * 26 * size * (m.captures ? 0.5 : 1);
      }
      if (m.from === 'home') s += 6;
      s += rand() * 3;
      if (s > bestScore) { bestScore = s; best = m; }
    });
    return best;
  }

  /* ---------- 검증(테스트용) ---------- */
  function checkInvariants(state) {
    const owner = {};
    state.sides.forEach((sd, si) => {
      if (sd.pieces.length !== state.pieceCount) throw new Error('말 개수가 바뀜');
      sd.pieces.forEach((p) => {
        if (p.node === HOME || p.node === FIN) return;
        if (!(p.node >= 0 && p.node <= 28)) throw new Error('잘못된 칸 ' + p.node);
        if (owner[p.node] !== undefined && owner[p.node] !== si) throw new Error('한 칸에 서로 다른 편 말 ' + p.node);
        owner[p.node] = si;
      });
    });
  }

  return {
    HOME, FIN, THROWS, THROW_BY_ID,
    stepFwd, stepBack, simulateForward, simulateBack, distToExit,
    createGame, sideName, rollThrow, applyThrow, getMoves, applyMove, normalize,
    chooseBotMove, attackProb, checkInvariants,
  };
});
