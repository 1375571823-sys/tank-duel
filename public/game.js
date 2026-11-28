/* 坦克对决 · 客户端
 * 渲染 / 输入 / 网络同步（本地预测 + 快照插值）
 */
(function () {
  'use strict';

  var C = window.Core;
  var $ = function (s) { return document.querySelector(s); };
  var cv = $('#cv');
  var ctx = cv.getContext('2d', { alpha: false });

  /* ================================================================ 尺寸 */

  var VW = 0, VH = 0, DPR = 1, SCALE = 1, OX = 0, OY = 0;

  function fit() {
    VW = window.innerWidth;
    VH = window.innerHeight;
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.round(VW * DPR);
    cv.height = Math.round(VH * DPR);
    cv.style.width = VW + 'px';
    cv.style.height = VH + 'px';
    SCALE = Math.min(VW, VH) / C.W * 0.94;
    OX = (VW - C.W * SCALE) / 2;
    OY = (VH - C.H * SCALE) / 2;
    vignette = null;
  }

  var vignette = null;

  /* ================================================================ 音效 */

  var audioCtx = null, muted = false;

  function ensureAudio() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) {
      try { audioCtx = new AC(); } catch (e) { audioCtx = null; }
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function tone(f1, f2, dur, type, vol) {
    if (muted) return;
    var ac = ensureAudio();
    if (!ac) return;
    try {
      var t = ac.currentTime;
      var o = ac.createOscillator();
      var g = ac.createGain();
      o.type = type || 'square';
      o.frequency.setValueAtTime(Math.max(20, f1), t);
      if (f2 && f2 !== f1) o.frequency.exponentialRampToValueAtTime(Math.max(20, f2), t + dur);
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol || 0.06, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g);
      g.connect(ac.destination);
      o.start(t);
      o.stop(t + dur + 0.03);
    } catch (e) { /* ignore */ }
  }

  /* ================================================================ 状态 */

  var ws = null, open = false, myId = 0, mySlot = 0, roomCode = '', winScore = C.ROUND_SCORE;
  var players = [], latest = null, snaps = [], screen = 'menu';
  var pendingAction = null, pingMs = 0;
  var cd = 0, lastCd = -1;

  /* 赛制状态：当前地图 / 地图总数 / 单图比分 / 总比分 / 我的技能 */
  var mapIndex = 0, mapName = '', mapsTotal = C.MAX_MAPS;
  var roundScore = [0, 0], seriesScore = [0, 0];
  var walls = C.MAPS[0].walls;
  var mySkills = {}, opSkills = {};
  var myStats = { maxHp: C.TANK.hp, maxBullets: C.TANK.maxBullets, fireCd: C.TANK.fireCd, shots: 1, spread: 0.2, bounces: C.BULLET.bounces, pierce: 0, split: 0 };

  function recalcMyStats() {
    var scratch = { skills: {}, hp: 1 };
    myStats = C.buildStats(scratch);
    return myStats;
  }
  recalcMyStats();

  var pred = { x: C.SPAWNS[0].x, y: C.SPAWNS[0].y, dir: 0, alive: true };

  var particles = [], flashes = [], shake = 0;

  /* 本地即时表现（不等服务器）：
     ghosts = 自己发射的预测子弹，predHits = 本地预判命中点（用于去重服务器事件） */
  var ghosts = [], predHits = [], myFireAt = 0;

  /* ================================================================ 网络 */

  function send(o) {
    if (ws && ws.readyState === 1) { ws.send(JSON.stringify(o)); return true; }
    return false;
  }

  /* 先把长连接建起来：页面一打开就握手，玩家点按钮时基本已就绪。
     隧道/弱网下握手可能要 1~3 秒，所以点击时若还没连上就排队等 open。 */
  function connect() {
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    var sock;
    try {
      sock = new WebSocket(proto + location.host);
    } catch (e) {
      toast('连接失败，请检查网络后刷新');
      return;
    }
    ws = sock;
    sock.onopen = function () {
      open = true;
      var f = pendingAction;
      pendingAction = null;
      if (f) f();
    };
    sock.onmessage = onMessage;
    sock.onclose = function () {
      open = false;
      if (ws === sock) ws = null;
      if (screen === 'play' || screen === 'wait') {
        toast('与服务器断开连接');
        showScreen('menu');
      }
    };
    sock.onerror = function () { /* onclose 统一处理 */ };
  }

  function withSocket(fn) {
    if (ws && ws.readyState === 1) { fn(); return; }
    pendingAction = fn;
    connect();
    if (!(ws && ws.readyState === 1)) {
      toast(ws && ws.readyState === 0 ? '正在连接服务器，稍等一下…' : '连接失败，请刷新页面重试');
    }
  }

  /* 调试用：window.__net() 查看连接状态（不影响游戏逻辑） */
  window.__net = function () {
    return { open: open, rs: ws ? ws.readyState : -1, screen: screen, pending: !!pendingAction };
  };

  /* 调试用：window.__feel() 查看预测/本地开火状态，用于自动化验证手感 */
  window.__feel = function () {
    var srv = latest && latest.p ? findRow(latest.p, mySlot) : null;
    return {
      screen: screen,
      cd: cd,
      ping: pingMs,
      ghosts: ghosts.length,
      interp: Math.round(interpDelay()),
      pred: { x: Math.round(pred.x), y: Math.round(pred.y) },
      server: srv ? { x: srvd(srv[1]), y: srvd(srv[2]) } : null,
      lead: srv ? Math.round(Math.hypot(pred.x - srv[1], pred.y - srv[2])) : null,
      skills: mySkills,
      map: mapIndex + '/' + mapsTotal
    };
  };
  function srvd(v) { return Math.round(v); }

  /* 调试用：服务端开了 ALLOW_DEV_CMDS=1 时可以直接让本局结束，便于自动化验证升级界面 */
  window.__devwin = function () {
    if (ws && ws.readyState === 1) send({ t: 'devwin' });
    return true;
  };

  function onMessage(e) {
    var m;
    try { m = JSON.parse(e.data); } catch (err) { return; }
    switch (m.t) {
      case 'you': myId = m.id; break;
      case 'room': onRoom(m); break;
      case 's': onState(m); break;
      case 'draft': onDraft(m); break;
      case 'draftWait': showDraftWait(m.name); break;
      case 'err': toast(m.msg || '出错了'); break;
      case 'peerLeft': toast((m.name || '对手') + ' 离开了房间'); break;
      case 'rematchWait': toast('等待对方准备…'); break;
      case 'pong': pingMs = Math.max(1, Math.round(performance.now() - m.c)); break;
      default: break;
    }
  }

  function findRow(arr, id) {
    for (var i = 0; i < arr.length; i++) if (arr[i][0] === id) return arr[i];
    return null;
  }

  function onRoom(m) {
    players = m.players || [];
    roomCode = m.code;
    winScore = m.winScore || C.ROUND_SCORE;
    mapsTotal = m.mapsTotal || C.MAX_MAPS;
    if (typeof m.map === 'number') {
      mapIndex = m.map;
      mapName = m.mapName || '';
      walls = C.MAPS[mapIndex % C.MAPS.length].walls;
    }
    roundScore = m.roundScore || [0, 0];
    seriesScore = m.seriesScore || [0, 0];

    var me = null, op = null;
    for (var i = 0; i < players.length; i++) {
      if (players[i].id === myId) me = players[i]; else op = players[i];
    }
    if (me) {
      mySlot = me.slot;
      mySkills = me.skills || {};
      recalcMyStats();
    }
    if (op) opSkills = op.skills || {};

    if (m.phase === 'playing') {
      if (screen !== 'play') enterPlay();
    } else if (m.phase === 'waiting') {
      if (screen !== 'wait') { showScreen('wait'); renderWait(); }
      else renderWait();
    } else if (m.phase === 'seriesover') {
      /* 具体结果由 round 事件给出，这里只兜底 */
      if (screen === 'menu' || screen === 'wait') renderWait();
    }
  }

  function renderWait() {
    $('#wait-code').textContent = roomCode || '----';
    $('#wait-link').textContent = shareLink();
    var op = null;
    for (var i = 0; i < players.length; i++) if (players[i].id !== myId) op = players[i];
    $('#wait-text').textContent = op ? '对手已就位，马上开始…' : '等待对手进入房间…';
  }

  function shareLink() {
    return location.origin + '/?r=' + (roomCode || '');
  }

  function enterPlay() {
    snaps.length = 0;
    latest = null;
    particles.length = 0;
    flashes.length = 0;
    ghosts.length = 0;
    predHits.length = 0;
    myFireAt = 0;
    shake = 0;
    picked = false;
    var sp = C.SPAWNS[mySlot % 2];
    pred.x = sp.x; pred.y = sp.y; pred.dir = sp.dir; pred.alive = true;
    cd = 3.2;
    lastCd = -1;
    lastHpA = lastHpB = lastScoreA = lastScoreB = -1;

    var me = null, op = null;
    for (var i = 0; i < players.length; i++) {
      if (players[i].id === myId) me = players[i]; else op = players[i];
    }
    $('#name-me').textContent = me ? (me.name || '你') : '你';
    $('#name-op').textContent = op ? op.name : '对手';
    $('#score-me').textContent = '0';
    $('#score-op').textContent = '0';
    $('#map-tag').textContent = '第 ' + (mapIndex + 1) + '/' + mapsTotal + ' 张 · ' + mapName;
    renderSkillChips();

    showScreen('play');
    ensureAudio();
    var hint = $('#hint');
    if (hint) {
      hint.style.opacity = '1';
      setTimeout(function () { hint.style.opacity = '0'; }, 4500);
    }
    toast((mapIndex > 0 ? '第 ' + (mapIndex + 1) + ' 张地图：' : '') + mapName + ' · 先到 ' + winScore + ' 分');
  }

  function onState(m) {
    snaps.push({ at: performance.now(), p: m.p, b: m.b || [] });
    if (snaps.length > 30) snaps.shift();
    latest = m;
    if (typeof m.cd === 'number') cd = m.cd;
    if (m.ev) for (var i = 0; i < m.ev.length; i++) onEvent(m.ev[i]);
  }

  function onEvent(ev) {
    if (ev.k === 'shot') {
      if (ev.s === mySlot) return;   /* 自己开火的火花/声音已经在本地放过，避免重复 */
      flashes.push({ x: ev.x, y: ev.y, life: 0.1, max: 0.1 });
      tone(430, 170, 0.06, 'square', 0.035);
    } else if (ev.k === 'hit') {
      if (claimPredHit(ev.x, ev.y)) return;   /* 本地已经出过火花 */
      spawnBurst(ev.x, ev.y, 8, '#ffe0a8', 150);
      shake = Math.max(shake, 5);
      tone(200, 90, 0.08, 'triangle', 0.05);
    } else if (ev.k === 'kill') {
      spawnBurst(ev.x, ev.y, 26, '#ffb066', 260);
      spawnBurst(ev.x, ev.y, 14, '#fff1cf', 130);
      shake = Math.max(shake, 14);
      tone(150, 40, 0.35, 'sawtooth', 0.075);
    } else if (ev.k === 'split') {
      spawnBurst(ev.x, ev.y, 6, '#a8f0ff', 130);
      tone(620, 320, 0.07, 'square', 0.03);
    } else if (ev.k === 'round') {
      onRoundEnd(ev);
    } else if (ev.k === 'pick') {
      if (ev.slot !== mySlot) {
        var d2 = C.skillDef(ev.id);
        toast('对手获得升级：' + (d2 ? d2.name : ev.id));
      }
    } else if (ev.k === 'over') {
      endMatch(ev);
    }
  }

  /* 一张地图打完 */
  function onRoundEnd(ev) {
    seriesScore = ev.seriesScore || seriesScore;
    roundScore = ev.roundScore || roundScore;
    var win = ev.winSlot === mySlot;
    if (ev.last) {
      endSeries(ev);
      return;
    }
    if (win) {
      tone(880, 1180, 0.14, 'sine', 0.07);
      toast('第 ' + (ev.map + 1) + ' 张「' + ev.mapName + '」你赢了 · 选升级');
    } else {
      tone(300, 160, 0.3, 'sine', 0.055);
      toast('第 ' + (ev.map + 1) + ' 张「' + ev.mapName + '」对手先到 ' + winScore + ' 分');
    }
  }

  /* 整场打完（8 张地图） */
  function endSeries(ev) {
    if (screen === 'over') return;
    var winnerSlot = (ev.seriesWinner !== undefined && ev.seriesWinner !== null) ? ev.seriesWinner : ev.seriesWinnerSlot;
    var win = winnerSlot === mySlot;
    var title = $('#over-title');
    title.textContent = win ? '总冠军' : '惜败';
    title.className = 'result' + (win ? '' : ' lose');
    var sc = ev.seriesScore || seriesScore;
    /* 左边永远是自己，和 HUD 的左右位置一致 */
    $('#over-score').textContent = (sc[mySlot] | 0) + ' : ' + (sc[1 - mySlot] | 0);
    $('#over-sub').textContent = mapsTotal + ' 张地图打完 · ' +
      (win ? '一路升级到底，赢得漂亮' : (ev.seriesWinnerName || '对手') + ' 拿下总冠军');
    showScreen('over');
    if (win) {
      tone(660, 660, 0.12, 'sine', 0.07);
      setTimeout(function () { tone(880, 880, 0.12, 'sine', 0.07); }, 120);
      setTimeout(function () { tone(1180, 1180, 0.24, 'sine', 0.07); }, 250);
    } else {
      tone(320, 110, 0.4, 'sine', 0.06);
    }
  }

  /* ------------------------------------------------ 升级抽卡 */

  var picked = false;

  function onDraft(m) {
    if (m.slot !== mySlot) { showDraftWait('对手'); return; }
    var opts = m.options || [];
    var box = $('#draft-opts');
    box.innerHTML = '';
    picked = false;
    $('#draft-kicker').textContent = '第 ' + ((m.map | 0) + 1) + ' 张「' + (m.mapName || mapName) + '」· 你赢了';
    $('#draft-title').textContent = '选一个升级';
    $('#draft-tip').textContent = '选完立刻进入下一张地图';
    for (var i = 0; i < opts.length; i++) addDraftCard(box, opts[i]);
    showScreen('draft');
    ensureAudio();
    tone(880, 1180, 0.1, 'sine', 0.06);
  }

  function addDraftCard(box, id) {
    var def = C.skillDef(id);
    if (!def) return;
    var lv = mySkills[id] | 0;
    var b = document.createElement('button');
    b.className = 'draft-card';
    b.type = 'button';
    b.setAttribute('data-id', id);
    b.innerHTML = '<span class="ic">' + def.icon + '</span>' +
      '<span class="bd"><span class="nm">' + def.name +
      (lv > 0 ? '<em>已有 ' + lv + '</em>' : '') + '</span>' +
      '<span class="ds">' + def.desc + '</span></span>';
    b.addEventListener('click', function () { pickSkill(id, b); });
    box.appendChild(b);
  }

  function pickSkill(id, el) {
    if (picked) return;
    picked = true;
    var def = C.skillDef(id);
    el.classList.add('sel');
    var cards = document.querySelectorAll('.draft-card');
    for (var i = 0; i < cards.length; i++) cards[i].disabled = true;
    $('#draft-kicker').textContent = '已选：' + (def ? def.name : id);
    $('#draft-title').textContent = '准备下一张地图…';
    send({ t: 'pick', id: id });
    tone(700, 1000, 0.12, 'sine', 0.05);
  }

  function showDraftWait(name) {
    $('#draft-kicker').textContent = '「' + (name || '对手') + '」赢下了这张地图';
    $('#draft-title').textContent = '对手正在选升级';
    $('#draft-opts').innerHTML = '<div class="draft-wait">对手正在挑技能…<br>马上进入下一张地图</div>';
    $('#draft-tip').textContent = '每赢一张地图，赢家都能叠一个升级';
    showScreen('draft');
  }

  function renderSkillChips() {
    var el = $('#skills-me');
    var s = '';
    for (var i = 0; i < C.SKILLS.length; i++) {
      var d = C.SKILLS[i];
      var lv = mySkills[d.id] | 0;
      if (lv > 0) s += '<i>' + d.icon + ' ' + lv + '</i>';
    }
    el.innerHTML = s;
  }

  function endMatch(ev) {
    if (screen === 'over') return;
    var win = ev.winnerSlot === mySlot;
    var title = $('#over-title');
    title.textContent = win ? '胜利' : '失败';
    title.className = 'result' + (win ? '' : ' lose');
    var sc = ev.score || [0, 0];
    $('#over-score').textContent = sc[0] + ' : ' + sc[1];
    $('#over-sub').textContent = win ? '干得漂亮，再来一局？' : '差一点，再来一局翻盘？';
    showScreen('over');
    if (win) {
      tone(660, 660, 0.12, 'sine', 0.07);
      setTimeout(function () { tone(880, 880, 0.12, 'sine', 0.07); }, 120);
      setTimeout(function () { tone(1180, 1180, 0.24, 'sine', 0.07); }, 250);
    } else {
      tone(320, 110, 0.4, 'sine', 0.06);
    }
  }

  /* ================================================================ 输入 */

  var input = { mx: 0, my: 0, fire: false };
  var keys = {}, mouseFire = false, btnFire = false;
  var stick = { active: false, id: null, x0: 0, y0: 0 };

  function recomputeInput() {
    input.fire = !!(keys[' '] || keys['j'] || mouseFire || btnFire);
    if (stick.active) return;
    var x = 0, y = 0;
    if (keys['a'] || keys['arrowleft']) x -= 1;
    if (keys['d'] || keys['arrowright']) x += 1;
    if (keys['w'] || keys['arrowup']) y -= 1;
    if (keys['s'] || keys['arrowdown']) y += 1;
    input.mx = x;
    input.my = y;
  }

  function stickStart(id, x, y) {
    stick.active = true;
    stick.id = id;
    stick.x0 = x;
    stick.y0 = y;
    var el = $('#stick');
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.classList.remove('hide');
    $('#knob').style.transform = 'translate(0px,0px)';
    input.mx = 0;
    input.my = 0;
  }

  function stickMove(x, y) {
    var R = 56;
    var dx = x - stick.x0, dy = y - stick.y0;
    var d = Math.sqrt(dx * dx + dy * dy);
    var nx = d > 0.5 ? dx / d : 0;
    var ny = d > 0.5 ? dy / d : 0;
    var cl = Math.min(d, R);
    $('#knob').style.transform = 'translate(' + (nx * cl).toFixed(1) + 'px,' + (ny * cl).toFixed(1) + 'px)';
    var mag = Math.min(1, d / R);
    input.mx = nx * mag;
    input.my = ny * mag;
  }

  function stickStop() {
    stick.active = false;
    stick.id = null;
    $('#stick').classList.add('hide');
    if (!keys['a'] && !keys['d'] && !keys['w'] && !keys['s'] &&
      !keys['arrowleft'] && !keys['arrowright'] && !keys['arrowup'] && !keys['arrowdown']) {
      input.mx = 0;
      input.my = 0;
    }
    recomputeInput();
  }

  function bindInput() {
    window.addEventListener('keydown', function (e) {
      var k = String(e.key || '').toLowerCase();
      keys[k] = true;
      if (k === ' ' || k === 'spacebar' || k.indexOf('arrow') === 0) e.preventDefault();
      if (screen === 'play') ensureAudio();
      recomputeInput();
    });
    window.addEventListener('keyup', function (e) {
      keys[String(e.key || '').toLowerCase()] = false;
      recomputeInput();
    });

    window.addEventListener('touchstart', function (e) {
      if (screen !== 'play') return;
      for (var i = 0; i < e.changedTouches.length; i++) {
        var t = e.changedTouches[i];
        var tg = t.target;
        if (tg && tg.closest && tg.closest('.fire, .mute')) continue;
        if (!stick.active && t.clientX < VW * 0.58) {
          stickStart(t.identifier, t.clientX, t.clientY);
          e.preventDefault();
        }
      }
    }, { passive: false });

    window.addEventListener('touchmove', function (e) {
      if (!stick.active) return;
      for (var i = 0; i < e.changedTouches.length; i++) {
        var t = e.changedTouches[i];
        if (t.identifier === stick.id) {
          stickMove(t.clientX, t.clientY);
          e.preventDefault();
        }
      }
    }, { passive: false });

    function touchEnd(e) {
      if (!stick.active) return;
      for (var i = 0; i < e.changedTouches.length; i++) {
        if (e.changedTouches[i].identifier === stick.id) stickStop();
      }
    }
    window.addEventListener('touchend', touchEnd);
    window.addEventListener('touchcancel', touchEnd);

    var fireEl = $('#fire');
    fireEl.addEventListener('touchstart', function (e) {
      e.preventDefault();
      btnFire = true;
      fireEl.classList.add('on');
      ensureAudio();
      recomputeInput();
    }, { passive: false });
    fireEl.addEventListener('touchend', function (e) {
      e.preventDefault();
      btnFire = false;
      fireEl.classList.remove('on');
      recomputeInput();
    }, { passive: false });
    fireEl.addEventListener('touchcancel', function () {
      btnFire = false;
      fireEl.classList.remove('on');
      recomputeInput();
    });

    cv.addEventListener('mousedown', function (e) {
      if (screen !== 'play') return;
      ensureAudio();
      if (e.clientX < VW * 0.58) stickStart('mouse', e.clientX, e.clientY);
      else { mouseFire = true; recomputeInput(); }
    });
    window.addEventListener('mousemove', function (e) {
      if (stick.active && stick.id === 'mouse') stickMove(e.clientX, e.clientY);
    });
    window.addEventListener('mouseup', function () {
      if (stick.id === 'mouse') stickStop();
      if (mouseFire) { mouseFire = false; recomputeInput(); }
    });

    window.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  /* ================================================================ 预测 */

  function predict(dt) {
    if (!latest || !latest.p) return;
    var mine = findRow(latest.p, mySlot);
    if (!mine) return;
    if (!mine[6]) {
      pred.alive = false;
      pred.x = mine[1];
      pred.y = mine[2];
      ghosts.length = 0;
      return;
    }
    if (!pred.alive) {
      pred.alive = true;
      pred.x = mine[1];
      pred.y = mine[2];
      pred.dir = mine[3];
    }
    if (cd > 0.05) return;
    C.moveTank(pred, input.mx, input.my, dt, walls);

    var ex = mine[1] - pred.x, ey = mine[2] - pred.y;
    var d2 = ex * ex + ey * ey;
    var moving = (input.mx * input.mx + input.my * input.my) > 0.02;

    if (moving) {
      /* 服务器看到的是 RTT/2 之前的我，位置天生落后；移动中一旦"吸附"就会来回抖，
         所以只在离谱漂移（>240px，说明被墙卡住）时才硬校正。 */
      if (d2 > 57600) {
        pred.x = mine[1];
        pred.y = mine[2];
        pred.dir = mine[3];
      }
    } else if (d2 > 6400) {
      pred.x = mine[1];
      pred.y = mine[2];
      pred.dir = mine[3];
    } else if (d2 > 4) {
      /* 停下来后慢慢贴合服务器位置，玩家察觉不到 */
      pred.x += ex * 0.25;
      pred.y += ey * 0.25;
    }
  }

  /* 自己还在飞的子弹：本地 ghost 和服务器同 slot 子弹是同一批的两个副本，取较大值 */
  function ownBullets() {
    var srv = 0;
    if (latest && latest.b) {
      for (var i = 0; i < latest.b.length; i++) if (latest.b[i][3] === mySlot) srv++;
    }
    return Math.max(ghosts.length, srv);
  }

  /* 本地开火：不等服务器回包，立刻出膛、出声、出火花，同时把这一发报给服务器裁决。
     子弹属性（多发 / 分裂 / 穿墙 / 弹射次数）从本地技能算，和服务器保持一致。 */
  function localFire(now) {
    if (cd > 0.05 || !pred.alive) return;
    if (now < myFireAt) return;
    if (ownBullets() >= myStats.maxBullets) return;
    myFireAt = now + myStats.fireCd * 1000 + 12;

    var shots = C.spawnShots({
      x: pred.x, y: pred.y, dir: pred.dir,
      shots: myStats.shots, spread: myStats.spread, bounces: myStats.bounces,
      pierce: myStats.pierce, split: myStats.split
    });
    for (var i = 0; i < shots.length; i++) {
      var s = shots[i];
      ghosts.push({
        x: s.x, y: s.y, px: s.x, py: s.y,
        vx: s.vx, vy: s.vy, life: s.life, bounces: s.bounces,
        pierce: s.pierce, split: s.split, hitWall: false
      });
    }
    var m = shots[0];
    flashes.push({ x: m.x, y: m.y, life: 0.1, max: 0.1 });
    shake = Math.max(shake, 2.5);
    tone(430, 170, 0.06, 'square', 0.035);
    send({
      t: 'shot',
      x: Math.round(m.x * 10) / 10,
      y: Math.round(m.y * 10) / 10,
      dir: Math.round(pred.dir * 1000) / 1000,
      lag: Math.round(pingMs || 0)
    });
  }

  function stepGhosts(dt) {
    if (!ghosts.length) return;
    var list = viewPlayers();
    for (var i = ghosts.length - 1; i >= 0; i--) {
      var g = ghosts[i];
      g.px = g.x; g.py = g.y;
      var alive = C.stepBullet(g, dt, walls);

      /* 撞墙分裂：本地立刻看到两颗子弹出膛 */
      if (alive && g.hitWall && g.split > 0) {
        var kids = C.splitBullets(g);
        for (var q = 0; q < kids.length; q++) {
          var k = kids[q];
          ghosts.push({
            x: k.x, y: k.y, px: k.x, py: k.y,
            vx: k.vx, vy: k.vy, life: k.life, bounces: k.bounces,
            pierce: k.pierce, split: k.split, hitWall: false
          });
        }
        if (ghosts.length > 24) ghosts.splice(0, ghosts.length - 24);
        ghosts.splice(ghosts.indexOf(g), 1);
        spawnBurst(g.x, g.y, 4, '#a8f0ff', 110);
        continue;
      }

      var hit = false;
      if (alive) {
        for (var j = 0; j < list.length; j++) {
          var t = list[j];
          if (t.slot === mySlot || !t.alive || t.inv) continue;
          var rr = C.TANK.r + C.BULLET.r;
          var dx = t.x - g.x, dy = t.y - g.y;
          if (dx * dx + dy * dy <= rr * rr) { hit = true; break; }
        }
      }
      if (alive && !hit) continue;
      if (hit) {
        spawnBurst(g.x, g.y, 8, '#ffe0a8', 150);
        shake = Math.max(shake, 4);
        tone(200, 90, 0.08, 'triangle', 0.045);
        predHits.push({ x: g.x, y: g.y, at: performance.now() });
        if (predHits.length > 8) predHits.shift();
      } else {
        spawnBurst(g.x, g.y, 3, '#9fe4ff', 70);
      }
      ghosts.splice(ghosts.indexOf(g), 1);
    }
  }

  /* 服务器稍后确认的那一发命中，位置和刚才本地预判的几乎重合 → 不再重复放特效 */
  function claimPredHit(x, y) {
    var now = performance.now();
    for (var i = predHits.length - 1; i >= 0; i--) {
      var h = predHits[i];
      if (now - h.at > 900) { predHits.splice(i, 1); continue; }
      var dx = h.x - x, dy = h.y - y;
      if (dx * dx + dy * dy < 6400) { predHits.splice(i, 1); return true; }
    }
    return false;
  }

  /* ================================================================ 采样 */

  /* 网络抖动导致缓冲区见底时，用最后两帧的速度外推位置（最多 180ms）。
     没有这一步，丢一个包对手就会"卡住不动"再跳一下，看起来就是卡顿。 */
  function extrapolated(last, prev) {
    var over = Math.min(180, Math.max(0, performance.now() - interpDelay() - last.at));
    var dt = prev ? last.at - prev.at : 40;
    if (!(dt > 0)) dt = 40;
    var k = over / dt;
    var rows = function (A, B) {
      var out = [];
      for (var i = 0; i < (A || []).length; i++) {
        var r = A[i].slice();
        var q = B ? findRow(B, r[0]) : null;
        if (q) {
          r[1] += (r[1] - q[1]) * k;
          r[2] += (r[2] - q[2]) * k;
        }
        out.push(r);
      }
      return out;
    };
    return { at: last.at + over, p: rows(last.p, prev && prev.p), b: rows(last.b, prev && prev.b), ev: [], cd: last.cd };
  }

  function sample() {
    if (!snaps.length) return null;
    var target = performance.now() - interpDelay();
    var last = snaps[snaps.length - 1];
    if (target > last.at) {
      return { a: extrapolated(last, snaps[snaps.length - 2] || null), b: null, k: 0 };
    }
    var a = null, b = null;
    for (var i = snaps.length - 1; i >= 0; i--) {
      if (snaps[i].at <= target) { a = snaps[i]; b = snaps[i + 1] || null; break; }
    }
    if (!a) { a = snaps[0]; b = snaps[1] || null; }
    var k = 0;
    if (b && b.at > a.at) k = Math.max(0, Math.min(1, (target - a.at) / (b.at - a.at)));
    return { a: a, b: b, k: k };
  }

  /* 快照插值延迟：延迟越高越平滑、对手看起来越"过去"。按实测 RTT 自适应，
     弱网留足余量防抖动，局域网/低延迟则压到 55ms 以内，追人更跟手。 */
  function interpDelay() {
    var d = 55 + pingMs * 0.13;
    if (d < 55) d = 55;
    if (d > 135) d = 135;
    return d;
  }

  function angDelta(a, b) {
    var d = (b - a) % (Math.PI * 2);
    if (d > Math.PI) d -= Math.PI * 2;
    if (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  function viewPlayers() {
    var out = [];
    var s = sample();
    if (!s) return out;
    var A = s.a.p || [];
    for (var i = 0; i < A.length; i++) {
      var pa = A[i];
      var pb = s.b ? findRow(s.b.p || [], pa[0]) : null;
      var x = pa[1], y = pa[2], dir = pa[3];
      if (pb) {
        x += (pb[1] - pa[1]) * s.k;
        y += (pb[2] - pa[2]) * s.k;
        dir += angDelta(pa[3], pb[3]) * s.k;
      }
      var live = (latest && findRow(latest.p, pa[0])) || pa;
      out.push({
        slot: pa[0], x: x, y: y, dir: dir,
        hp: live[4], score: live[5], alive: !!live[6], inv: !!live[7],
        maxHp: live[8] || C.TANK.hp
      });
    }
    for (var j = 0; j < out.length; j++) {
      if (out[j].slot === mySlot && out[j].alive && pred.alive) {
        out[j].x = pred.x;
        out[j].y = pred.y;
        out[j].dir = pred.dir;
      }
    }
    return out;
  }

  function viewBullets() {
    var out = [];
    var s = sample();
    if (!s) return out;
    var A = s.a.b || [];
    for (var i = 0; i < A.length; i++) {
      var ba = A[i];
      if (ba[3] === mySlot) continue;   /* 自己的子弹用本地预测的那份渲染，避免重影 */
      var bb = s.b ? findRow(s.b.b || [], ba[0]) : null;
      var x = ba[1], y = ba[2];
      if (bb) {
        x += (bb[1] - ba[1]) * s.k;
        y += (bb[2] - ba[2]) * s.k;
      }
      out.push({ x: x, y: y, px: ba[1], py: ba[2], slot: ba[3] });
    }
    return out;
  }

  /* ================================================================ 绘制 */

  function roundRect(x, y, w, h, r) {
    r = Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
  }

  function spawnBurst(x, y, n, color, speed) {
    for (var i = 0; i < n; i++) {
      var a = Math.random() * Math.PI * 2;
      var v = speed * (0.35 + Math.random() * 0.9);
      particles.push({
        x: x, y: y,
        vx: Math.cos(a) * v,
        vy: Math.sin(a) * v,
        life: 0.45 + Math.random() * 0.5,
        max: 0.95,
        c: color,
        s: 1.8 + Math.random() * 2.6
      });
    }
    if (particles.length > 260) particles.splice(0, particles.length - 260);
  }

  function drawFloor() {
    var g = ctx.createRadialGradient(C.W / 2, C.H / 2, 40, C.W / 2, C.H / 2, C.W * 0.78);
    g.addColorStop(0, '#12203a');
    g.addColorStop(1, '#070c16');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, C.W, C.H);

    ctx.strokeStyle = 'rgba(90,150,215,0.07)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (var x = 48; x < C.W; x += 48) { ctx.moveTo(x, 0); ctx.lineTo(x, C.H); }
    for (var y = 48; y < C.H; y += 48) { ctx.moveTo(0, y); ctx.lineTo(C.W, y); }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(90,150,215,0.09)';
    ctx.beginPath();
    ctx.arc(C.W / 2, C.H / 2, 200, 0, Math.PI * 2);
    ctx.moveTo(C.W / 2 + 120, C.H / 2);
    ctx.arc(C.W / 2, C.H / 2, 120, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawWalls() {
    ctx.save();
    for (var i = 0; i < walls.length; i++) {
      var w = walls[i];
      ctx.fillStyle = '#1b283c';
      roundRect(w.x, w.y, w.w, w.h, 5);
      ctx.fill();
      ctx.strokeStyle = 'rgba(104,176,240,0.55)';
      ctx.lineWidth = 1.4;
      ctx.shadowColor = 'rgba(70,150,220,0.55)';
      ctx.shadowBlur = 9;
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = 'rgba(160,210,255,0.18)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(w.x + 3, w.y + 1.5);
      ctx.lineTo(w.x + w.w - 3, w.y + 1.5);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawTankShape(x, y, dir, slot, alpha, now) {
    var main = slot === 0 ? '#4fc3ff' : '#ff9d4f';
    var deep = slot === 0 ? '#0f4a72' : '#7c3d12';

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(dir);
    ctx.globalAlpha = alpha;

    ctx.fillStyle = '#0d1726';
    roundRect(-17, -18, 34, 9, 4);
    ctx.fill();
    roundRect(-17, 9, 34, 9, 4);
    ctx.fill();

    ctx.fillStyle = 'rgba(130,180,225,0.32)';
    for (var i = -14; i <= 12; i += 7) {
      ctx.fillRect(i, -17, 3, 7);
      ctx.fillRect(i, 10, 3, 7);
    }

    var g = ctx.createLinearGradient(0, -13, 0, 13);
    g.addColorStop(0, main);
    g.addColorStop(1, deep);
    ctx.fillStyle = g;
    ctx.shadowColor = main;
    ctx.shadowBlur = 13;
    roundRect(-15, -13, 32, 26, 7);
    ctx.fill();
    ctx.shadowBlur = 0;

    ctx.fillStyle = '#e9f4ff';
    roundRect(14, -3.5, 18, 7, 3);
    ctx.fill();

    ctx.beginPath();
    ctx.arc(-1, 0, 8.6, 0, Math.PI * 2);
    ctx.fillStyle = '#0b1626';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(-1, 0, 5.4, 0, Math.PI * 2);
    ctx.fillStyle = main;
    ctx.fill();

    ctx.restore();
  }

  function drawHealthBar(x, y, hp, max, slot) {
    var w = 44, h = 5;
    var ratio = Math.max(0, Math.min(1, hp / max));
    ctx.fillStyle = 'rgba(4,10,20,0.7)';
    roundRect(x - w / 2, y, w, h, 2.5);
    ctx.fill();
    if (ratio > 0) {
      ctx.fillStyle = slot === 0 ? '#4fc3ff' : '#ff9d4f';
      roundRect(x - w / 2 + 0.5, y + 0.5, (w - 1) * ratio, h - 1, 2);
      ctx.fill();
    }
  }

  function drawParticles(dt) {
    for (var i = particles.length - 1; i >= 0; i--) {
      var p = particles[i];
      p.life -= dt;
      if (p.life <= 0) { particles.splice(i, 1); continue; }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= 0.93;
      p.vy *= 0.93;
      var a = Math.max(0, Math.min(1, p.life / 0.6));
      ctx.globalAlpha = a;
      ctx.fillStyle = p.c;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.s * (0.4 + a * 0.8), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (var j = flashes.length - 1; j >= 0; j--) {
      var f = flashes[j];
      f.life -= dt;
      if (f.life <= 0) { flashes.splice(j, 1); continue; }
      var fa = f.life / f.max;
      ctx.globalAlpha = fa;
      var rg = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, 26);
      rg.addColorStop(0, 'rgba(255,240,200,0.9)');
      rg.addColorStop(1, 'rgba(255,180,90,0)');
      ctx.fillStyle = rg;
      ctx.beginPath();
      ctx.arc(f.x, f.y, 26, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }

  function drawScene(now, dt) {
    drawFloor();
    drawWalls();

    var list = viewPlayers();

    // 菜单背景：两辆车对望
    if (!list.length) {
      var bob = Math.sin(now / 700) * 3;
      drawTankShape(C.SPAWNS[0].x, C.SPAWNS[0].y + bob, 0.05 * Math.sin(now / 900), 0, 1, now);
      drawTankShape(C.SPAWNS[1].x, C.SPAWNS[1].y - bob, Math.PI + 0.05 * Math.sin(now / 900 + 1), 1, 1, now);
      drawParticles(dt);
      return;
    }

    var bullets = viewBullets();
    for (var i = 0; i < bullets.length; i++) {
      var bl = bullets[i];
      var col = bl.slot === 0 ? '#9fe4ff' : '#ffcf9b';
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.35;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(bl.px, bl.py);
      ctx.lineTo(bl.x, bl.y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.shadowColor = col;
      ctx.shadowBlur = 12;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(bl.x, bl.y, C.BULLET.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(bl.x, bl.y, C.BULLET.r * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    /* 自己刚打出去的预测子弹：本地立刻可见，不等服务器 */
    for (var gi = 0; gi < ghosts.length; gi++) {
      var gh = ghosts[gi];
      var gcol = mySlot === 0 ? '#9fe4ff' : '#ffcf9b';
      ctx.strokeStyle = gcol;
      ctx.globalAlpha = 0.4;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(gh.px, gh.py);
      ctx.lineTo(gh.x, gh.y);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.shadowColor = gcol;
      ctx.shadowBlur = 12;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(gh.x, gh.y, C.BULLET.r, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = gcol;
      ctx.beginPath();
      ctx.arc(gh.x, gh.y, C.BULLET.r * 0.55, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
    }

    for (var k = 0; k < list.length; k++) {
      var t = list[k];
      if (!t.alive) {
        drawTankShape(t.x, t.y, t.dir, t.slot, 0.22, now);
        ctx.beginPath();
        ctx.arc(t.x, t.y, 26, 0, Math.PI * 2);
        ctx.strokeStyle = t.slot === 0 ? 'rgba(79,195,255,0.22)' : 'rgba(255,157,79,0.22)';
        ctx.lineWidth = 2;
        ctx.stroke();
        continue;
      }
      drawTankShape(t.x, t.y, t.dir, t.slot, 1, now);
      drawHealthBar(t.x, t.y - 40, t.hp, t.maxHp || C.TANK.hp, t.slot);
      if (t.inv) {
        ctx.beginPath();
        ctx.arc(t.x, t.y, 27 + Math.sin(now / 150) * 2, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(150,220,255,' + (0.28 + 0.18 * Math.sin(now / 90)).toFixed(2) + ')';
        ctx.lineWidth = 2;
        ctx.stroke();
      }
      if (t.slot === mySlot) {
        ctx.beginPath();
        ctx.arc(t.x, t.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.65)';
        ctx.fill();
      }
    }

    drawParticles(dt);
  }

  function render(now, dt) {
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = '#070c16';
    ctx.fillRect(0, 0, VW, VH);

    var sx = 0, sy = 0;
    if (shake > 0.2) {
      shake = Math.max(0, shake - dt * 46);
      sx = (Math.random() - 0.5) * shake;
      sy = (Math.random() - 0.5) * shake;
    } else shake = 0;

    ctx.save();
    ctx.translate(OX + sx, OY + sy);
    ctx.scale(SCALE, SCALE);
    drawScene(now, dt);
    ctx.restore();

    if (!vignette) {
      var vg = ctx.createRadialGradient(VW / 2, VH / 2, Math.min(VW, VH) * 0.32, VW / 2, VH / 2, Math.max(VW, VH) * 0.72);
      vg.addColorStop(0, 'rgba(0,0,0,0)');
      vg.addColorStop(1, 'rgba(0,0,0,0.55)');
      vignette = vg;
    }
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, VW, VH);
  }

  /* ================================================================ HUD */

  var hudLast = 0, lastHpA = -1, lastHpB = -1, lastScoreA = -1, lastScoreB = -1;
  var lastHpAMax = -1, lastHpBMax = -1, lastSkillSig = '';

  function setPips(el, hp, max, cls) {
    if (el._hp === hp && el._max === max) return;
    el._hp = hp;
    el._max = max;
    var s = '';
    for (var i = 0; i < max; i++) s += '<i class="' + (i < hp ? 'on ' + (cls || '') : '') + '"></i>';
    el.innerHTML = s;
  }

  function hudTick(now) {
    if (screen !== 'play') return;
    if (now - hudLast < 70) return;
    hudLast = now;
    if (!latest || !latest.p) return;

    var me = null, op = null;
    for (var i = 0; i < latest.p.length; i++) {
      if (latest.p[i][0] === mySlot) me = latest.p[i]; else op = latest.p[i];
    }
    if (me) {
      var meMax = me[8] || C.TANK.hp;
      if (me[4] !== lastHpA || meMax !== lastHpAMax) {
        lastHpA = me[4]; lastHpAMax = meMax;
        setPips($('#pips-me'), me[4], meMax, '');
      }
      if (me[5] !== lastScoreA) { lastScoreA = me[5]; $('#score-me').textContent = me[5]; }
      $('#dead-tip').classList.toggle('hide', !!me[6]);
    }
    if (op) {
      var opMax = op[8] || C.TANK.hp;
      if (op[4] !== lastHpB || opMax !== lastHpBMax) {
        lastHpB = op[4]; lastHpBMax = opMax;
        setPips($('#pips-op'), op[4], opMax, 'op');
      }
      if (op[5] !== lastScoreB) { lastScoreB = op[5]; $('#score-op').textContent = op[5]; }
    }

    var t = cd > 0 ? Math.ceil(cd) : 0;
    if (t !== lastCd) {
      lastCd = t;
      var el = $('#cd');
      if (t > 0) {
        el.textContent = t;
        el.classList.remove('hide');
        el.style.animation = 'none';
        void el.offsetWidth;
        el.style.animation = '';
      } else {
        el.classList.add('hide');
      }
    }

    $('#room-tag').textContent = roomCode || '----';
    $('#ping-tag').textContent = open ? pingMs + 'ms' : '离线';

    var sig = JSON.stringify(mySkills);
    if (sig !== lastSkillSig) { lastSkillSig = sig; renderSkillChips(); }
    if (mapName) {
      var tag = $('#map-tag');
      tag.textContent = '第 ' + (mapIndex + 1) + '/' + mapsTotal + ' 张 · ' + mapName;
      tag.classList.remove('hide');
    }
  }

  /* ================================================================ 主循环 */

  var lastFrame = performance.now();
  var lastInputSent = 0, lastPingAt = 0;

  function loop(now) {
    requestAnimationFrame(loop);
    var dt = (now - lastFrame) / 1000;
    lastFrame = now;
    if (!isFinite(dt) || dt <= 0) dt = 0.016;
    if (dt > 0.05) dt = 0.05;

    if (screen === 'play') predict(dt);
    if (screen === 'play') {
      if (input.fire) localFire(now);
      stepGhosts(dt);
    }
    render(now, dt);
    hudTick(now);

    if (screen === 'play' && open) {
      if (now - lastInputSent > 50) {
        lastInputSent = now;
        send({
          t: 'input',
          mx: Math.round(input.mx * 100) / 100,
          my: Math.round(input.my * 100) / 100,
          fire: input.fire
        });
      }
      if (now - lastPingAt > 2000) {
        lastPingAt = now;
        send({ t: 'ping', c: now });
      }
    }
  }

  /* ================================================================ 界面 */

  function showScreen(name) {
    screen = name;
    ['menu', 'wait', 'over', 'draft'].forEach(function (k) {
      var el = document.getElementById('screen-' + k);
      if (el) el.classList.toggle('hide', k !== name);
    });
    $('#hud').classList.toggle('hide', name !== 'play');
    $('#touch').classList.toggle('hide', name !== 'play');
    if (name !== 'play') {
      $('#stick').classList.add('hide');
      stick.active = false;
      stick.id = null;
      input.mx = 0;
      input.my = 0;
    }
    if (recBtn) recBtn();
  }

  var toastTimer = null;
  function toast(msg) {
    var el = $('#toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 2200);
  }

  function copyText(text) {
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.top = '-1000px';
        document.body.appendChild(ta);
        ta.select();
        ta.setSelectionRange(0, text.length);
        document.execCommand('copy');
        document.body.removeChild(ta);
        toast('链接已复制 · 微信里点右上角 ··· 发送给朋友');
      } catch (e) {
        toast('复制失败，请长按上面的链接手动复制');
      }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('链接已复制 · 微信里点右上角 ··· 发送给朋友');
      }, fallback);
    } else fallback();
  }

  function getName() {
    var v = ($('#name').value || '').trim().slice(0, 12);
    if (!v) v = '车手' + Math.floor(Math.random() * 89 + 10);
    return v;
  }

  var recBtn = null;

  function bindUI() {
    var savedName = '';
    try { savedName = localStorage.getItem('td_name') || ''; } catch (e) { /* ignore */ }
    if (savedName) $('#name').value = savedName;
    else $('#name').value = '车手' + Math.floor(Math.random() * 89 + 10);

    var m = /[?&]r=([A-Za-z0-9]{1,6})/.exec(location.search);
    if (m) {
      $('#code').value = m[1].toUpperCase();
      toast('输入昵称后点「加入」进入房间');
    }

    $('#btn-create').addEventListener('click', function () {
      var name = getName();
      try { localStorage.setItem('td_name', name); } catch (e) { /* ignore */ }
      ensureAudio();
      tone(700, 900, 0.06, 'sine', 0.04);
      withSocket(function () { send({ t: 'create', name: name, bot: false }); });
    });

    $('#btn-bot').addEventListener('click', function () {
      var name = getName();
      try { localStorage.setItem('td_name', name); } catch (e) { /* ignore */ }
      ensureAudio();
      withSocket(function () { send({ t: 'create', name: name, bot: true }); });
    });

    $('#btn-join').addEventListener('click', function () {
      var code = ($('#code').value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length < 4) { toast('请输入 4 位房间号'); return; }
      var name = getName();
      try { localStorage.setItem('td_name', name); } catch (e) { /* ignore */ }
      ensureAudio();
      withSocket(function () { send({ t: 'join', code: code, name: name }); });
    });

    /* 房间号输入：安卓/iOS 输入法在「组字」（composition）期间如果被改写 value，
       会把拼音/联想词反复提交，看起来就是"一下子打出一大串"。
       所以组字期间不动 value，只在 compositionend / 普通输入后规范化，并且硬性截到 4 位。 */
    var codeEl = $('#code');
    var composing = false;
    var normalizeCode = function () {
      var v = String(codeEl.value || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (v !== codeEl.value) codeEl.value = v;
    };
    codeEl.addEventListener('compositionstart', function () { composing = true; });
    codeEl.addEventListener('compositionend', function () { composing = false; normalizeCode(); });
    codeEl.addEventListener('input', function () {
      if (composing || codeEl.isComposing) return;
      normalizeCode();
    });
    codeEl.addEventListener('paste', function (e) {
      e.preventDefault();
      var t = '';
      try { t = (e.clipboardData || window.clipboardData).getData('text') || ''; } catch (err) { t = ''; }
      var m2 = /[A-Za-z0-9]{4}/.exec(t) || [];
      codeEl.value = (m2[0] || t).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    });
    /* 点进去全选：链接里带过来的房间号，直接打字就是替换，不会越打越长 */
    codeEl.addEventListener('focus', function () { try { codeEl.select(); } catch (err) { /* ignore */ } });
    codeEl.addEventListener('blur', normalizeCode);
    codeEl.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); $('#btn-join').click(); }
    });
    $('#name').addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.keyCode === 13) { e.preventDefault(); $('#btn-create').click(); }
    });

    $('#btn-copy').addEventListener('click', function () {
      copyText(shareLink());
    });

    $('#btn-cancel').addEventListener('click', function () {
      send({ t: 'leave' });
      showScreen('menu');
    });

    $('#btn-again').addEventListener('click', function () {
      send({ t: 'rematch' });
      toast('已请求重开，等待对方…');
    });

    $('#btn-back').addEventListener('click', function () {
      send({ t: 'leave' });
      showScreen('menu');
    });

    $('#btn-mute').addEventListener('click', function (e) {
      e.stopPropagation();
      muted = !muted;
      this.textContent = muted ? '🔇' : '🔊';
    });

    recBtn = function () {
      var name = roomCode || '----';
      if (screen === 'wait' || screen === 'play') {
        try { document.title = '坦克对决 · 房间 ' + name; } catch (e) { /* ignore */ }
      } else {
        try { document.title = '坦克对决 · 点开链接就能打'; } catch (e) { /* ignore */ }
      }
    };
  }

  /* ================================================================ 启动 */

  fit();
  window.addEventListener('resize', fit);
  window.addEventListener('orientationchange', function () { setTimeout(fit, 200); });

  bindUI();
  bindInput();
  connect(); /* 预热：进页面就开始握手，点「创建房间」时通常已经连上 */
  document.addEventListener('touchstart', function () { ensureAudio(); }, { passive: true, once: true });
  document.addEventListener('click', function () { ensureAudio(); }, { passive: true, once: true });
  requestAnimationFrame(loop);
})();
