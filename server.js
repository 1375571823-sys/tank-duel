/* 坦克对决 · 服务端（零第三方依赖）
 * - 静态文件服务（HTML/CSS/JS/共享核心）
 * - WebSocket 房间匹配 + 服务端权威 40Hz 模拟
 * - 8 张地图循环、每张地图先到 N 分算一轮，赢家抽技能叠加，打完 8 张出总冠军
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const Core = require('./shared/core.js');
const WS = require('./ws.js');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const WIN_SCORE = Math.max(1, Number(process.env.ROUND_SCORE || Core.ROUND_SCORE));      // 单图目标分
const SERIES_MAPS = Math.min(Core.MAX_MAPS, Math.max(1, Number(process.env.MAPS_PER_SERIES || Core.MAX_MAPS)));
const DRAFT_TIMEOUT = 15000;

/* ------------------------------------------------------------------ 静态文件 */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

function sendFile(res, file, cache) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404');
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': cache || 'no-cache'
    });
    fs.createReadStream(file).pipe(res);
  });
}

function handleStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent((req.url || '/').split('?')[0]);
  } catch (e) {
    res.writeHead(400); res.end('bad request'); return;
  }

  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (pathname === '/core.js') {
    sendFile(res, path.join(__dirname, 'shared', 'core.js'), 'public, max-age=0');
    return;
  }
  if (pathname === '/' || pathname === '') pathname = '/index.html';

  const target = path.join(PUBLIC_DIR, path.normalize(pathname).replace(/^(\.\.[/\\])+/, ''));
  if (!target.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  sendFile(res, target, pathname === '/index.html' ? 'no-cache' : 'public, max-age=60');
}

const server = http.createServer(handleStatic);

/* ------------------------------------------------------------------ 房间模型 */

const rooms = new Map();
let nextPlayerId = 1;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode() {
  for (let attempt = 0; attempt < 500; attempt++) {
    let code = '';
    for (let i = 0; i < 4; i++) code += CODE_CHARS[(Math.random() * CODE_CHARS.length) | 0];
    if (!rooms.has(code)) return code;
  }
  return 'R' + Date.now().toString(36).slice(-3).toUpperCase();
}

function cleanName(raw) {
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 12);
  return s || '无名车手';
}

function makePlayer(name, ws, bot) {
  return {
    id: nextPlayerId++,
    name: cleanName(name),
    ws: ws || null,
    bot: !!bot,
    slot: 0,
    score: 0,
    series: 0,
    skills: {},
    tank: null,
    wantRematch: false,
    input: { mx: 0, my: 0, fire: false },
    botTimer: 0,
    botSide: 1,
    lastSeen: Date.now()
  };
}

function newRoom(code, now) {
  return {
    code,
    players: [],
    bullets: [],
    events: [],
    hist: [],
    phase: 'waiting',
    mapIndex: 0,
    round: 1,
    draft: null,
    upgradeAt: 0,
    tick: 0,
    freezeUntil: 0,
    nextBulletId: 1,
    createdAt: now,
    walls: Core.MAPS[0].walls
  };
}

function roomWalls(room) { return Core.MAPS[room.mapIndex % Core.MAPS.length].walls; }

/* 立即把当前状态推给房间内所有连接（回合切换在 tick 之外发生时用） */
function flushState(room) {
  const json = JSON.stringify(stateMsg(room));
  for (const p of room.players) if (p.ws && !p.ws.closed) p.ws.send(json);
}

function broadcastRoom(room) {
  const msg = {
    t: 'room',
    code: room.code,
    phase: room.phase,
    map: room.mapIndex,
    mapName: Core.MAPS[room.mapIndex % Core.MAPS.length].name,
    mapsTotal: SERIES_MAPS,
    roundScore: room.players.map((p) => p.score),
    seriesScore: room.players.map((p) => p.series),
    winScore: WIN_SCORE,
    players: room.players.map((p) => ({
      id: p.id, name: p.name, slot: p.slot, bot: p.bot, score: p.score,
      series: p.series, skills: p.skills || {},
      online: p.bot ? true : !!p.ws
    }))
  };
  const json = JSON.stringify(msg);
  for (const p of room.players) if (p.ws) p.ws.send(json);
}

function addPlayer(room, player) {
  player.room = room;
  player.slot = room.players.length;
  room.players.push(player);
  return player;
}

function resetSeries(room) {
  room.mapIndex = 0;
  room.round = 1;
  room.draft = null;
  room.upgradeAt = 0;
  room.walls = roomWalls(room);
  room.players.forEach((p, idx) => {
    p.slot = idx;
    p.score = 0;
    p.series = 0;
    p.skills = {};
    p.tank = null;
    p.wantRematch = false;
  });
}

function removePlayer(room, player, silent) {
  const i = room.players.indexOf(player);
  if (i < 0) return;
  room.players.splice(i, 1);
  if (player.ws) player.ws.player = null;

  const humans = room.players.filter((p) => !p.bot);
  if (humans.length === 0) {
    rooms.delete(room.code);
    return;
  }
  // 有人离开：整场作废，回到等待状态，房间号保留
  room.phase = 'waiting';
  room.bullets = [];
  room.events = [];
  resetSeries(room);
  if (!silent) {
    const json = JSON.stringify({ t: 'peerLeft', name: player.name });
    for (const p of room.players) if (p.ws) p.ws.send(json);
  }
  broadcastRoom(room);
}

/* 把玩家已选技能套用到新坦克上 */
function applySkills(tank, skills) {
  tank.skills = {};
  const ids = Object.keys(skills || {});
  for (const id of ids) {
    const lv = skills[id] | 0;
    for (let i = 0; i < lv; i++) Core.applySkill(tank, id);
  }
  tank.hp = tank.maxHp;
  return tank;
}

/* 开始（或重开）当前这张地图 */
function startRound(room) {
  room.phase = 'playing';
  room.bullets = [];
  room.events = [];
  room.hist = [];
  room.draft = null;
  room.upgradeAt = 0;
  room.tick = 0;
  room.nextBulletId = 1;
  room.walls = roomWalls(room);
  room.freezeUntil = Date.now() + 2800;
  room.players.forEach((p, idx) => {
    p.slot = idx;
    p.score = 0;
    p.wantRematch = false;
    const t = Core.newTank(idx);
    applySkills(t, p.skills);
    t.invulnUntil = room.freezeUntil + Core.TANK.invuln * 1000;
    p.tank = t;
    p.input.mx = 0; p.input.my = 0; p.input.fire = false;
    p.botTimer = 0;
  });
  broadcastRoom(room);
  const json = JSON.stringify(stateMsg(room));
  for (const p of room.players) if (p.ws) p.ws.send(json);
}

/* 一轮结束 → 进入升级阶段（或整场结束） */
function endRound(room, winPlayer, now) {
  winPlayer.series++;
  room.phase = 'upgrade';
  room.bullets = [];
  room.upgradeAt = now;
  const lastMap = room.mapIndex + 1 >= SERIES_MAPS;

  const leader = room.players.reduce((a, b) => (b.series > a.series ? b : a), room.players[0]);
  const options = Core.draftSkills(winPlayer.tank, 3);
  room.draft = { winnerId: winPlayer.id, winnerSlot: winPlayer.slot, options };
  if (lastMap) room.phase = 'seriesover';

  pushEvent(room, {
    k: 'round', winSlot: winPlayer.slot, name: winPlayer.name,
    map: room.mapIndex, mapName: Core.MAPS[room.mapIndex % Core.MAPS.length].name,
    roundScore: room.players.map((p) => p.score),
    seriesScore: room.players.map((p) => p.series),
    last: lastMap ? 1 : 0,
    seriesWinner: lastMap ? leader.slot : -1,
    seriesWinnerName: lastMap ? leader.name : ''
  });
  broadcastRoom(room);

  if (lastMap) {
    room.phase = 'seriesover';
    room.draft = null;
    return;
  }
  // 把候选技能发给赢家（对手只看到"对方在选"）
  const dm = { t: 'draft', slot: winPlayer.slot, options, map: room.mapIndex, mapName: Core.MAPS[room.mapIndex % Core.MAPS.length].name };
  const json = JSON.stringify(dm);
  for (const p of room.players) {
    if (!p.ws) continue;
    if (p.id === winPlayer.id) p.ws.send(json);
    else p.ws.send(JSON.stringify({ t: 'draftWait', name: winPlayer.name }));
  }
  // 机器人赢了就自己选，别让人干等
  if (winPlayer.bot) {
    setTimeout(() => {
      if (rooms.get(room.code) !== room || room.phase !== 'upgrade') return;
      const pick = room.draft && room.draft.options[0];
      if (pick) doPick(room, winPlayer, pick, Date.now());
    }, 1100);
  }
}

function doPick(room, player, id, now) {
  if (room.phase !== 'upgrade' || !room.draft) return;
  const options = room.draft.options || [];
  if (!options.includes(id)) return;
  if (player.id !== room.draft.winnerId) return;

  player.skills = player.skills || {};
  player.skills[id] = (player.skills[id] | 0) + 1;
  if (player.tank) Core.applySkill(player.tank, id);

  pushEvent(room, { k: 'pick', slot: player.slot, name: player.name, id });
  broadcastRoom(room);
  flushState(room);   /* 先把 pick 事件发出去，startRound 会清空事件队列 */

  room.mapIndex = (room.mapIndex + 1) % Core.MAPS.length;
  room.round++;
  startRound(room);
}

/* ------------------------------------------------------------------ 游戏模拟 */

let eventSeq = 0;
function pushEvent(room, ev) {
  ev.seq = ++eventSeq;
  room.events.push(ev);
  if (room.events.length > 40) room.events.shift();
}

function countBullets(room, ownerId) {
  let n = 0;
  for (const b of room.bullets) if (b.owner === ownerId) n++;
  return n;
}

/* 机器人开火：用和真人一样的 spawnShots */
function fire(room, p, now) {
  const t = p.tank;
  if (!t || !t.alive) return;
  if (now < (t.fireAt || 0)) return;
  if (countBullets(room, p.id) >= t.maxBullets) return;
  t.fireAt = now + t.fireCd * 1000;
  const shots = Core.spawnShots(t);
  for (const s of shots) {
    room.bullets.push({
      id: room.nextBulletId++,
      x: s.x, y: s.y, vx: s.vx, vy: s.vy,
      life: s.life, bounces: s.bounces, pierce: s.pierce, split: s.split,
      owner: p.id, slot: p.slot, lag: 0
    });
  }
  const m = shots[0];
  pushEvent(room, { k: 'shot', x: Math.round(m.x), y: Math.round(m.y), s: p.slot });
}

/* 位置校验：客户端报的炮口点是它"当时看到的自己"的位置。
   RTT 500ms 时这个点可能比服务器慢半拍（网络延迟），也可能领先半拍（客户端预测），
   所以只要它落在"当前位置"或"最近 450ms 走过的位置"附近就认。 */
const SHOT_TOLERANCE = 150;   // px

function shotPosOk(room, p, x, y, now) {
  const t = p.tank;
  if (Math.hypot(x - t.x, y - t.y) <= SHOT_TOLERANCE) return true;
  const h = room.hist;
  for (let i = h.length - 1; i >= 0; i--) {
    if (now - h[i].at > 450) break;
    const q = h[i].pos[p.slot];
    if (q && q.alive && Math.hypot(x - q.x, y - q.y) <= SHOT_TOLERANCE) return true;
  }
  return false;
}

function fireFromClient(room, p, m, now) {
  const t = p.tank;
  if (!t || !t.alive) return;
  if (now < room.freezeUntil) return;
  if (now < (t.fireAt || 0)) return;
  if (countBullets(room, p.id) >= t.maxBullets) return;

  const x = Number(m.x), y = Number(m.y), dir = Number(m.dir);
  if (!isFinite(x) || !isFinite(y) || !isFinite(dir)) return;
  if (x < 0 || y < 0 || x > Core.W || y > Core.H) return;
  if (!shotPosOk(room, p, x, y, now)) return;

  const lag = Math.min(400, Math.max(0, Math.round(Number(m.lag) || 0)));
  t.fireAt = now + t.fireCd * 1000;

  /* 服务器自己算方向的子弹（保证技能一致）；客户端报的位置/朝向只用来校准起点 */
  const shots = Core.spawnShots({ x, y, dir, shots: t.shots, spread: t.spread, bounces: t.bounces, pierce: t.pierce, split: t.split });
  for (const s of shots) {
    room.bullets.push({
      id: room.nextBulletId++,
      x: s.x, y: s.y, vx: s.vx, vy: s.vy,
      life: s.life, bounces: s.bounces, pierce: s.pierce, split: s.split,
      owner: p.id, slot: p.slot, lag
    });
  }
  pushEvent(room, { k: 'shot', x: Math.round(x), y: Math.round(y), s: p.slot });
}

/* 延迟补偿：把挨打的一方拨回到射手当时看到的位置再判命中。
   历史里存的是每个 tick 结束时各坦克的位置，按 slot 取。 */
function tankPosAt(room, slot, at) {
  const h = room.hist;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].at <= at) return h[i].pos[slot] || null;
  }
  return null;
}

function angDiff(a, b) {
  let d = (a - b) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function botThink(room, p, dt, now) {
  const t = p.tank;
  if (!t) return;
  const walls = room.walls;
  if (!t.alive) { p.input.mx = 0; p.input.my = 0; p.input.fire = false; return; }
  const foe = room.players.find((q) => q.id !== p.id && q.tank && q.tank.alive);
  if (!foe) { p.input.mx = 0; p.input.my = 0; p.input.fire = false; return; }
  const ft = foe.tank;
  const dx = ft.x - t.x, dy = ft.y - t.y;
  const d = Math.hypot(dx, dy) || 1;

  p.botTimer -= dt;
  if (p.botTimer <= 0) {
    p.botTimer = 1.1 + Math.random() * 0.9;
    p.botSide = Math.random() < 0.5 ? 1 : -1;
  }

  const nx = dx / d, ny = dy / d;
  const aim = Math.atan2(dy, dx);
  const aimErr = Math.abs(angDiff(t.dir, aim));
  /* 穿墙弹不需要视线 */
  const clear = t.pierce ? true : !Core.blocked(t.x, t.y, ft.x, ft.y, walls);
  const reloaded = now >= (t.fireAt || 0);

  let mx = 0, my = 0, fire = false;

  if (clear) {
    if (d < 112) { mx = -nx; my = -ny; }                 // 贴脸 → 先退开
    else if (!reloaded) { mx = -ny * p.botSide; my = nx * p.botSide; } // 装填中 → 侧向游走
    else if (aimErr > 0.1) { mx = nx; my = ny; }         // 装填完 → 转身对准（靠移动转向）
    else { fire = true; }                                // 对准了 → 站定开火
  } else {
    mx = nx; my = ny;                                    // 没视野 → 绕过去
  }

  if (mx || my) {
    const base = Math.atan2(my, mx);
    const offs = [0, 0.785, -0.785, 1.571, -1.571, 2.356, -2.356, 3.1416];
    let chosen = base;
    for (let i = 0; i < offs.length; i++) {
      const a = base + offs[i] * p.botSide;
      if (!Core.hits(t.x + Math.cos(a) * 48, t.y + Math.sin(a) * 48, Core.TANK.r + 1, walls)) {
        chosen = a;
        break;
      }
    }
    mx = Math.cos(chosen);
    my = Math.sin(chosen);
  }

  p.input.mx = mx;
  p.input.my = my;
  p.input.fire = fire;
}

function respawn(room, p, now) {
  const t = p.tank;
  const sp = Core.SPAWNS[p.slot % 2];
  t.x = sp.x;
  t.y = sp.y;
  t.dir = sp.dir;
  t.hp = t.maxHp;
  t.alive = true;
  t.invulnUntil = now + Core.TANK.invuln * 1000;
  t.fireAt = 0;
}

function damageTank(room, victim, bullet, now) {
  const t = victim.tank;
  t.hp -= 1;
  pushEvent(room, { k: 'hit', x: Math.round(bullet.x), y: Math.round(bullet.y), s: victim.slot });
  if (t.hp > 0) {
    if (t.shieldMs > 0) t.invulnUntil = now + t.shieldMs;   // 应激护盾
    return;
  }

  t.hp = 0;
  t.alive = false;
  t.respawnAt = now + Core.TANK.respawn * 1000;
  const killer = room.players.find((q) => q.id === bullet.owner);
  if (killer && killer !== victim) {
    killer.score++;
    if (killer.tank && killer.tank.heal > 0) {
      killer.tank.hp = Math.min(killer.tank.maxHp, killer.tank.hp + killer.tank.heal);
    }
  }

  pushEvent(room, {
    k: 'kill', x: Math.round(t.x), y: Math.round(t.y),
    by: killer ? killer.id : 0, bySlot: killer ? killer.slot : -1, s: victim.slot
  });

  const winner = room.players.find((q) => q.score >= WIN_SCORE);
  if (winner && room.phase === 'playing') endRound(room, winner, now);
}

function stepRoom(room, dt, now) {
  const frozen = now < room.freezeUntil;
  const walls = room.walls;

  for (const p of room.players) {
    const t = p.tank;
    if (!t) continue;
    if (!t.alive) {
      if (now >= t.respawnAt) respawn(room, p, now);
      continue;
    }
    if (p.bot) botThink(room, p, dt, now);
    if (frozen) { p.input.mx = 0; p.input.my = 0; continue; }

    if (p.bot && p.input.fire) fire(room, p, now);   // 真人的开火走 shot 消息
    Core.moveTank(t, p.input.mx || 0, p.input.my || 0, dt, walls);
  }

  /* 记录本 tick 位置，供延迟补偿回拨使用（约保留 1 秒） */
  const pos = [];
  for (const p of room.players) {
    pos[p.slot] = p.tank ? { x: p.tank.x, y: p.tank.y, alive: p.tank.alive } : null;
  }
  room.hist.push({ at: now, pos });
  if (room.hist.length > 40) room.hist.shift();

  for (let i = room.bullets.length - 1; i >= 0; i--) {
    const b = room.bullets[i];
    let dead = !Core.stepBullet(b, dt, walls);

    /* 弹墙分裂：撞墙后变成两颗 */
    if (!dead && b.hitWall && b.split > 0 && room.bullets.length < 48) {
      const kids = Core.splitBullets(b);
      room.bullets.splice(i, 1);
      for (const k of kids) {
        room.bullets.push({
          id: room.nextBulletId++,
          x: k.x, y: k.y, vx: k.vx, vy: k.vy,
          life: k.life, bounces: k.bounces, pierce: k.pierce, split: k.split,
          owner: b.owner, slot: b.slot, lag: b.lag || 0
        });
      }
      pushEvent(room, { k: 'split', x: Math.round(b.x), y: Math.round(b.y), s: b.slot });
      continue;
    }

    if (!dead) {
      const back = b.lag ? Math.min(250, b.lag / 2) : 0;
      for (const p of room.players) {
        if (p.id === b.owner) continue;
        const t = p.tank;
        if (!t || !t.alive) continue;
        if (now < t.invulnUntil) continue;
        let tx = t.x, ty = t.y;
        if (back > 12) {
          const past = tankPosAt(room, p.slot, now - back);
          if (past && past.alive) { tx = past.x; ty = past.y; }
        }
        const rr = Core.TANK.r + Core.BULLET.r;
        const dx = tx - b.x, dy = ty - b.y;
        if (dx * dx + dy * dy <= rr * rr) {
          damageTank(room, p, b, now);
          dead = true;
          break;
        }
      }
    }
    if (dead) room.bullets.splice(i, 1);
  }

  room.tick++;
}

const r1 = (v) => Math.round(v * 10) / 10;
const r3 = (v) => Math.round(v * 1000) / 1000;

function stateMsg(room) {
  const now = Date.now();
  const players = room.players.map((p) => {
    const t = p.tank || Core.newTank(p.slot);
    return [
      p.slot,
      r1(t.x), r1(t.y), r3(t.dir),
      Math.max(0, t.hp), p.score,
      t.alive ? 1 : 0,
      t.alive && now < t.invulnUntil ? 1 : 0,
      t.maxHp,
      t.maxBullets
    ];
  });
  const bullets = room.bullets.map((b) => [b.id, r1(b.x), r1(b.y), b.slot, b.pierce ? 1 : 0]);
  const msg = {
    t: 's',
    k: room.tick,
    m: room.mapIndex,
    cd: Math.max(0, Math.round(((room.freezeUntil - now) / 1000) * 10) / 10),
    p: players,
    b: bullets
  };
  if (room.events.length) {
    msg.ev = room.events;
    room.events = [];
  }
  return msg;
}

let lastTick = Date.now();
const TICK_MS = 25;   /* 40Hz：远程坦克更顺，服务器施加输入也更跟手 */

setInterval(() => {
  const now = Date.now();
  let dt = (now - lastTick) / 1000;
  lastTick = now;
  if (dt <= 0) return;
  if (dt > 0.25) dt = 0.25;

  for (const room of rooms.values()) {
    /* 赢家太久不选技能 → 自动帮他选，别卡住整场 */
    if (room.phase === 'upgrade' && now - room.upgradeAt > DRAFT_TIMEOUT && room.draft) {
      const winner = room.players.find((p) => p.id === room.draft.winnerId);
      const pick = room.draft.options[0];
      if (winner && pick) doPick(room, winner, pick, now);
      else if (pick) { room.mapIndex = (room.mapIndex + 1) % Core.MAPS.length; startRound(room); }
    }
    if (room.phase !== 'playing') continue;
    try {
      stepRoom(room, dt, now);
    } catch (e) {
      console.error('[tick]', e && e.stack || e);
      continue;
    }
    const json = JSON.stringify(stateMsg(room));
    let sent = false;
    for (const p of room.players) {
      if (p.ws && !p.ws.closed) { p.ws.send(json); sent = true; }
    }
    room.lastSent = sent;
  }
}, TICK_MS);

// 清理空房间
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    const humans = room.players.filter((p) => !p.bot && p.ws && !p.ws.closed);
    if (humans.length === 0) rooms.delete(code);
    else if (now - room.createdAt > 6 * 3600 * 1000) rooms.delete(code);
  }
}, 30000).unref();

/* ------------------------------------------------------------------ 协议 */

function sendErr(ws, msg) {
  try { ws.send(JSON.stringify({ t: 'err', msg })); } catch (e) { /* ignore */ }
}

function onMessage(conn, raw) {
  let m;
  try { m = JSON.parse(raw); } catch (e) { return; }
  if (!m || typeof m.t !== 'string') return;
  const now = Date.now();
  const player = conn.player;

  switch (m.t) {
    case 'create': {
      if (player) removePlayer(player.room, player, true);
      const p = makePlayer(m.name, conn, false);
      conn.player = p;
      conn.send(JSON.stringify({ t: 'you', id: p.id }));
      const room = newRoom(newCode(), now);
      rooms.set(room.code, room);
      addPlayer(room, p);
      if (m.bot) {
        addPlayer(room, makePlayer('电脑 AI', null, true));
        broadcastRoom(room);
        setTimeout(() => {
          if (rooms.get(room.code) === room && room.phase === 'waiting' && room.players.length === 2) startRound(room);
        }, 450);
      } else {
        broadcastRoom(room);
      }
      break;
    }
    case 'join': {
      if (player) removePlayer(player.room, player, true);
      const code = String(m.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      const room = rooms.get(code);
      if (!room) { sendErr(conn, '房间不存在或已结束'); return; }
      if (room.phase === 'playing' || room.phase === 'upgrade') { sendErr(conn, '对局进行中，稍等片刻'); return; }
      if (room.players.length >= 2) {
        const botIdx = room.players.findIndex((q) => q.bot);
        if (botIdx >= 0) room.players.splice(botIdx, 1);   // 真人来了，机器人让位
        else { sendErr(conn, '房间已满'); return; }
      }
      const p = makePlayer(m.name, conn, false);
      conn.player = p;
      conn.send(JSON.stringify({ t: 'you', id: p.id }));
      addPlayer(room, p);
      broadcastRoom(room);
      if (room.players.length === 2) {
        setTimeout(() => {
          const r = rooms.get(code);
          if (r && r.players.length === 2 && r.phase === 'waiting') { resetSeries(r); startRound(r); }
        }, 500);
      }
      break;
    }
    case 'input': {
      if (!player || !player.room) return;
      if (player.room.phase !== 'playing') return;
      let mx = Number(m.mx), my = Number(m.my);
      if (!isFinite(mx)) mx = 0;
      if (!isFinite(my)) my = 0;
      const mag = Math.hypot(mx, my);
      if (mag > 1) { mx /= mag; my /= mag; }
      player.input.mx = mx;
      player.input.my = my;
      player.input.fire = !!m.fire;
      player.lastSeen = now;
      break;
    }
    case 'shot': {
      if (!player || !player.room) return;
      if (player.room.phase !== 'playing') return;
      fireFromClient(player.room, player, m, now);
      break;
    }
    case 'pick': {
      if (!player || !player.room) return;
      doPick(player.room, player, String(m.id || ''), now);
      break;
    }
    case 'rematch': {
      if (!player || !player.room) return;
      const room = player.room;
      if (room.phase !== 'seriesover' && room.phase !== 'over') return;
      player.wantRematch = true;
      const ready = room.players.every((p) => p.bot || p.wantRematch);
      if (ready) { resetSeries(room); startRound(room); }
      else {
        const json = JSON.stringify({ t: 'rematchWait' });
        for (const p of room.players) if (p.ws && p !== player) p.ws.send(json);
      }
      break;
    }
    case 'leave': {
      if (player && player.room) removePlayer(player.room, player);
      conn.player = null;
      break;
    }
    case 'ping': {
      conn.send(JSON.stringify({ t: 'pong', c: m.c || 0 }));
      break;
    }
    /* 仅测试用：ALLOW_DEV_CMDS=1 时可以让发送者直接赢下当前地图，便于自动化验证升级流程 */
    case 'devwin': {
      if (process.env.ALLOW_DEV_CMDS !== '1') return;
      if (!player || !player.room) return;
      const room = player.room;
      if (room.phase !== 'playing') return;
      if (room.freezeUntil && now < room.freezeUntil) return;
      endRound(room, player, now);
      flushState(room);
      break;
    }
    default:
      break;
  }
}

WS.attach(server, (conn) => {
  conn.player = null;
  conn.send(JSON.stringify({ t: 'hello', id: Math.random().toString(36).slice(2, 8) }));
  conn.on('message', (raw) => { try { onMessage(conn, raw); } catch (e) { console.error('msg error', e); } });
  conn.on('close', () => {
    if (conn.player && conn.player.room) removePlayer(conn.player.room, conn.player);
    conn.player = null;
  });
});

/* ------------------------------------------------------------------ 启动 */

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info.family === 'IPv4' && !info.internal) out.push(info.address);
    }
  }
  return out;
}

server.listen(PORT, HOST, () => {
  const lines = [
    '',
    '  ╔══════════════════════════════════════════════╗',
    '  ║   坦克对决 · 双人联机  服务已启动            ║',
    '  ╚══════════════════════════════════════════════╝',
    '',
    '  本机浏览器:  http://localhost:' + PORT
  ];
  for (const ip of lanAddresses()) lines.push('  同一 WiFi:   http://' + ip + ':' + PORT);
  lines.push('', '  赛制: ' + SERIES_MAPS + ' 张地图，单图先到 ' + WIN_SCORE + ' 分获胜，赢家叠技能',
    '', '  公网分享:  node tunnel.js  （或部署到 Render/Railway/Fly）', '');
  console.log(lines.join('\n'));
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n  端口 ' + PORT + ' 已被占用，换个端口:  PORT=3100 node server.js\n');
    process.exit(1);
  }
  throw err;
});
