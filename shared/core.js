/* 坦克对决 - 共享核心：地图 / 常量 / 物理 / 技能
 * 同一份文件同时被 Node 服务端 require 和浏览器 <script> 引用，
 * 保证服务端权威模拟与客户端预测使用完全一致的物理规则。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Core = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var W = 720;                // 世界宽（逻辑单位）
  var H = 720;                // 世界高
  var BORDER = 22;             // 边界墙厚度

  /* 每张地图的前 4 块永远是边界墙（穿墙弹只吃不穿边界） */
  function frame() {
    return [
      { x: 0, y: 0, w: W, h: BORDER },
      { x: 0, y: H - BORDER, w: W, h: BORDER },
      { x: 0, y: 0, w: BORDER, h: H },
      { x: W - BORDER, y: 0, w: BORDER, h: H }
    ];
  }

  function box(x, y, w, h) { return { x: x, y: y, w: w, h: h }; }

  /* 8 张地图：左右镜像对称，出生点固定 (110,360) / (610,360) */
  var MAPS = [
    {
      name: '十字火线',
      walls: frame().concat([
        box(310, 310, 100, 100),
        box(310, 118, 100, 78), box(310, 524, 100, 78),
        box(60, 200, 92, 100), box(60, 420, 92, 100),
        box(568, 200, 92, 100), box(568, 420, 92, 100),
        box(168, 168, 74, 74), box(478, 168, 74, 74),
        box(168, 478, 74, 74), box(478, 478, 74, 74)
      ])
    },
    {
      name: '四角方阵',
      walls: frame().concat([
        box(320, 320, 80, 80),
        box(150, 150, 90, 90), box(480, 150, 90, 90),
        box(150, 480, 90, 90), box(480, 480, 90, 90),
        box(320, 96, 80, 34), box(320, 590, 80, 34),
        box(96, 180, 34, 90), box(590, 180, 34, 90),
        box(96, 450, 34, 90), box(590, 450, 34, 90)
      ])
    },
    {
      name: '横条迷宫',
      walls: frame().concat([
        box(140, 170, 440, 36), box(140, 514, 440, 36),
        box(250, 300, 220, 32), box(250, 388, 220, 32),
        box(330, 336, 60, 48)
      ])
    },
    {
      name: '十字长桥',
      walls: frame().concat([
        box(336, 110, 48, 190), box(336, 420, 48, 190),
        box(160, 336, 150, 48), box(410, 336, 150, 48),
        box(300, 300, 120, 24), box(300, 396, 120, 24)
      ])
    },
    {
      name: '弹球室',
      walls: frame().concat([
        box(286, 286, 148, 148),
        box(120, 120, 84, 84), box(516, 120, 84, 84),
        box(120, 516, 84, 84), box(516, 516, 84, 84),
        box(200, 336, 40, 48), box(480, 336, 40, 48)
      ])
    },
    {
      name: '双子塔',
      walls: frame().concat([
        box(200, 110, 66, 230), box(200, 380, 66, 230),
        box(454, 110, 66, 230), box(454, 380, 66, 230),
        box(320, 320, 80, 80)
      ])
    },
    {
      name: '螺旋回廊',
      walls: frame().concat([
        box(150, 110, 40, 250), box(150, 470, 40, 140),
        box(530, 360, 40, 250), box(530, 110, 40, 140),
        box(340, 340, 40, 40),
        box(240, 232, 130, 30), box(350, 458, 130, 30)
      ])
    },
    {
      name: '空旷竞技场',
      walls: frame().concat([
        box(310, 310, 100, 100),
        box(160, 160, 60, 60), box(500, 160, 60, 60),
        box(160, 500, 60, 60), box(500, 500, 60, 60)
      ])
    }
  ];

  var WALLS = MAPS[0].walls;          // 兼容旧调用：不传地图时用第一张

  var TANK = {
    r: 20,
    speed: 232,       // 单位/秒
    hp: 5,
    fireCd: 0.40,     // 开火冷却（秒）
    respawn: 1.6,     // 复活等待（秒）
    invuln: 1.4,      // 出生保护（秒）
    maxBullets: 4     // 场上同时存在的子弹上限
  };

  var BULLET = {
    r: 5,
    speed: 560,
    life: 2.0,
    bounces: 1,       // 可弹墙次数
    dmg: 1
  };

  var SPAWNS = [
    { x: 110, y: 360, dir: 0 },
    { x: 610, y: 360, dir: Math.PI }
  ];

  var ROUND_SCORE = 3;      // 单张地图先到几分算赢下这一轮
  var MAX_MAPS = MAPS.length;

  /* ---------------------------------------------------------------- 技能表
   * 每赢一张地图，赢家从这里抽 3 个候选、选 1 个，效果立刻叠加到自己的坦克上。
   * max 表示最多能叠几层；同一技能可以重复出现，层数越高越强。 */
  var SKILLS = [
    { id: 'multi', name: '双联炮', icon: '⇉', max: 3, desc: '每次开火多打出一发（扇形散射）' },
    { id: 'split', name: '弹墙分裂', icon: '✳', max: 2, desc: '子弹撞墙后分裂成两颗' },
    { id: 'pierce', name: '穿墙弹', icon: '⤳', max: 1, desc: '子弹无视所有掩体，只被边界弹开' },
    { id: 'armor', name: '装甲强化', icon: '❤', max: 4, desc: '最大血量 +1，并立刻回满' },
    { id: 'shield', name: '应激护盾', icon: '⛨', max: 3, desc: '被击中后短暂无敌，可叠加延长' },
    { id: 'rapid', name: '快速装填', icon: '⚡', max: 3, desc: '开火冷却 -18%' },
    { id: 'speed', name: '涡轮引擎', icon: '➤', max: 3, desc: '移动速度 +12%' },
    { id: 'bounce', name: '弹射精通', icon: '↺', max: 2, desc: '子弹可多弹墙一次' },
    { id: 'heal', name: '击杀回血', icon: '✚', max: 2, desc: '击毁对手后回复 1 点血' }
  ];

  function skillDef(id) {
    for (var i = 0; i < SKILLS.length; i++) if (SKILLS[i].id === id) return SKILLS[i];
    return null;
  }

  /* 把技能层数换算成坦克的实际属性 */
  function buildStats(t) {
    var s = t.skills || {};
    var multi = s.multi | 0, split = s.split | 0, pierce = s.pierce | 0;
    var armor = s.armor | 0, shield = s.shield | 0, rapid = s.rapid | 0;
    var speed = s.speed | 0, bounce = s.bounce | 0, heal = s.heal | 0;

    t.maxHp = TANK.hp + armor;
    t.speed = TANK.speed * (1 + 0.12 * speed);
    t.fireCd = TANK.fireCd * Math.pow(0.82, rapid);
    t.maxBullets = TANK.maxBullets + Math.floor(multi / 2);
    t.shots = 1 + Math.min(3, multi);
    t.spread = 0.13 * Math.PI / 2;      // 每多一发，散开 11.7°
    t.bounces = BULLET.bounces + bounce;
    t.pierce = pierce > 0 ? 1 : 0;
    t.split = Math.min(2, split);
    t.shieldMs = shield > 0 ? 700 + 300 * shield : 0;
    t.heal = heal;
    if (t.hp > t.maxHp) t.hp = t.maxHp;
    return t;
  }

  /* 加一层技能（受 max 限制），返回是否真的加了 */
  function applySkill(t, id) {
    var def = skillDef(id);
    if (!def) return false;
    if (!t.skills) t.skills = {};
    var cur = t.skills[id] | 0;
    if (cur >= def.max) return false;
    t.skills[id] = cur + 1;
    buildStats(t);
    if (id === 'armor') t.hp = t.maxHp;
    return true;
  }

  /* 抽 3 个候选：优先给没满级的技能，保证候选互不重复 */
  function draftSkills(t, n) {
    var pool = [];
    for (var i = 0; i < SKILLS.length; i++) {
      var d = SKILLS[i];
      var lv = (t && t.skills && t.skills[d.id]) | 0;
      if (lv < d.max) pool.push(d.id);
    }
    for (var j = pool.length - 1; j > 0; j--) {
      var k = (Math.random() * (j + 1)) | 0;
      var tmp = pool[j]; pool[j] = pool[k]; pool[k] = tmp;
    }
    return pool.slice(0, n || 3);
  }

  /* ---------------------------------------------------------------- 物理 */

  /* 圆形与墙体是否相交；walls 省略时用第一张地图 */
  function hits(x, y, r, walls) {
    var list = walls || WALLS;
    for (var i = 0; i < list.length; i++) {
      var w = list[i];
      var cx = x < w.x ? w.x : (x > w.x + w.w ? w.x + w.w : x);
      var cy = y < w.y ? w.y : (y > w.y + w.h ? w.y + w.h : y);
      var dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy < r * r - 0.01) return true;
    }
    return false;
  }

  /* 只看边界墙（穿墙弹用）：每张地图的前 4 块都是边界 */
  function hitsBorder(x, y, r, walls) {
    var list = walls || WALLS;
    for (var i = 0; i < 4 && i < list.length; i++) {
      var w = list[i];
      var cx = x < w.x ? w.x : (x > w.x + w.w ? w.x + w.w : x);
      var cy = y < w.y ? w.y : (y > w.y + w.h ? w.y + w.h : y);
      var dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy < r * r - 0.01) return true;
    }
    return false;
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* 移动坦克：axis-separated 碰撞，可贴着墙滑动
   * tank: {x, y, dir, speed}  ix, iy: [-1,1] 的输入向量  dt: 秒 */
  function moveTank(tank, ix, iy, dt, walls) {
    var mag = Math.sqrt(ix * ix + iy * iy);
    if (!isFinite(mag)) { ix = 0; iy = 0; mag = 0; }
    if (mag > 1) { ix /= mag; iy /= mag; mag = 1; }
    if (mag > 0.06) {
      tank.dir = Math.atan2(iy, ix);
    }
    if (mag <= 0.02) return;
    var step = (tank.speed || TANK.speed) * mag * dt;
    if (step <= 0) return;

    var nx = tank.x + ix * step;
    if (!hits(nx, tank.y, TANK.r, walls)) tank.x = nx;

    var ny = tank.y + iy * step;
    if (!hits(tank.x, ny, TANK.r, walls)) tank.y = ny;

    tank.x = clamp(tank.x, TANK.r, W - TANK.r);
    tank.y = clamp(tank.y, TANK.r, H - TANK.r);
  }

  /* 子弹前进一步，返回 false 表示应该销毁。
   * 撞墙时把 b.hitWall 置真，调用方（服务端/客户端）据此决定是否分裂。 */
  function stepBullet(b, dt, walls) {
    var dist = BULLET.speed * Math.abs(dt);
    var steps = Math.max(1, Math.ceil(dist / 7));
    var sdt = dt / steps;
    var test = b.pierce ? hitsBorder : hits;
    b.hitWall = false;
    for (var i = 0; i < steps; i++) {
      b.life -= sdt;
      if (b.life <= 0) return false;

      var nx = b.x + b.vx * sdt;
      if (test(nx, b.y, BULLET.r, walls)) { b.vx = -b.vx; b.bounces--; b.hitWall = true; }
      else b.x = nx;

      var ny = b.y + b.vy * sdt;
      if (test(b.x, ny, BULLET.r, walls)) { b.vy = -b.vy; b.bounces--; b.hitWall = true; }
      else b.y = ny;

      if (b.bounces < 0) return false;
    }
    return true;
  }

  /* 撞墙分裂：返回两颗子弹出参（速度略降、弹一次、寿命收短） */
  function splitBullets(b) {
    if (!b.split || b.split <= 0) return [];
    var ang = Math.atan2(b.vy, b.vx);
    var sp = Math.sqrt(b.vx * b.vx + b.vy * b.vy) * 0.86;
    var out = [];
    for (var i = 0; i < 2; i++) {
      var a = ang + (i === 0 ? -0.55 : 0.55);
      out.push({
        x: b.x, y: b.y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
        life: Math.min(b.life, 0.75),
        bounces: 1,
        pierce: b.pierce ? 1 : 0,
        split: b.split - 1,
        hitWall: false
      });
    }
    return out;
  }

  function muzzleAt(tank, ang) {
    var r = TANK.r + 8;
    return { x: tank.x + Math.cos(ang) * r, y: tank.y + Math.sin(ang) * r };
  }

  function muzzle(tank) { return muzzleAt(tank, tank.dir || 0); }

  /* 按当前技能生成这一发的子弹（服务端与客户端共用，保证完全一致） */
  function spawnShots(tank) {
    var n = tank.shots || 1;
    var spread = tank.spread || 0;
    var dir = tank.dir || 0;
    var out = [];
    for (var i = 0; i < n; i++) {
      var a = dir + (i - (n - 1) / 2) * spread;
      var m = muzzleAt(tank, a);
      out.push({
        x: m.x, y: m.y,
        vx: Math.cos(a) * BULLET.speed, vy: Math.sin(a) * BULLET.speed,
        life: BULLET.life,
        bounces: tank.bounces == null ? BULLET.bounces : tank.bounces,
        pierce: tank.pierce || 0,
        split: tank.split || 0,
        hitWall: false
      });
    }
    return out;
  }

  // 线段是否被墙体阻挡（机器人判断能否开火用）
  function blocked(x1, y1, x2, y2, walls) {
    var steps = 16;
    for (var i = 1; i < steps; i++) {
      var t = i / steps;
      if (hits(x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, 2, walls)) return true;
    }
    return false;
  }

  function newTank(slot) {
    var s = SPAWNS[slot % SPAWNS.length];
    var t = {
      x: s.x, y: s.y, dir: s.dir, hp: TANK.hp,
      alive: true, respawnAt: 0, invulnUntil: 0, fireAt: 0,
      skills: {}
    };
    buildStats(t);
    t.hp = t.maxHp;
    return t;
  }

  return {
    W: W, H: H, BORDER: BORDER, MAPS: MAPS, WALLS: WALLS,
    TANK: TANK, BULLET: BULLET, SPAWNS: SPAWNS,
    ROUND_SCORE: ROUND_SCORE, MAX_MAPS: MAX_MAPS, WIN_SCORE: ROUND_SCORE,
    SKILLS: SKILLS, skillDef: skillDef, buildStats: buildStats, applySkill: applySkill,
    draftSkills: draftSkills,
    hits: hits, hitsBorder: hitsBorder, moveTank: moveTank, stepBullet: stepBullet,
    splitBullets: splitBullets, spawnShots: spawnShots, muzzle: muzzle, muzzleAt: muzzleAt,
    blocked: blocked, newTank: newTank, clamp: clamp
  };
});
