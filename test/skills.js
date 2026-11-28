/* 技能数值与机制的单元测试（只依赖 shared/core.js，不需要起服务）。
 *
 *   node test/skills.js
 */
'use strict';

const C = require('../shared/core.js');

let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) {
    console.error('✗ ' + msg);
    process.exit(1);
  }
}

/* ---------- 1. 数值换算 ---------- */
const base = C.newTank(0);
ok(base.maxHp === C.TANK.hp, '初始血量应等于 TANK.hp');
ok(base.speed === C.TANK.speed, '初始速度应等于 TANK.speed');
ok(base.shots === 1, '初始单发');
ok(base.bounces === C.BULLET.bounces, '初始弹射次数应等于 BULLET.bounces');
ok(base.pierce === 0 && base.split === 0, '初始没有穿墙/分裂');

const t = C.newTank(0);
C.applySkill(t, 'armor');
ok(t.maxHp === C.TANK.hp + 1, '装甲强化 +1 血上限');
ok(t.hp === t.maxHp, '装甲强化给满血');
C.applySkill(t, 'multi');
ok(t.shots === 2, '双联炮 1 级 = 2 发');
ok(t.maxBullets === C.TANK.maxBullets, '双联炮 1 级还不加弹量');
C.applySkill(t, 'multi');
C.applySkill(t, 'multi');
ok(t.shots === 4, '双联炮 3 级 = 4 发');
ok(t.maxBullets === C.TANK.maxBullets + 1, '双联炮 3 级 +1 弹量');
const before = t.skills.multi;
C.applySkill(t, 'multi');
ok(t.skills.multi === before && before === C.SKILLS.find((s) => s.id === 'multi').max, '技能封顶后不再叠加');

const rapid = C.newTank(1);
for (let i = 0; i < 3; i++) C.applySkill(rapid, 'rapid');
ok(rapid.fireCd < C.TANK.fireCd * 0.6, '快速装填 3 级冷却明显缩短');
const fast = C.newTank(1);
for (let i = 0; i < 3; i++) C.applySkill(fast, 'speed');
ok(fast.speed > C.TANK.speed * 1.3, '涡轮引擎 3 级速度明显提升');
const tanky = C.newTank(1);
for (let i = 0; i < 4; i++) C.applySkill(tanky, 'armor');
ok(tanky.maxHp === C.TANK.hp + 4, '装甲 4 级 = 9 血');

/* ---------- 2. 候选技能抽取 ---------- */
for (let i = 0; i < 300; i++) {
  const s = C.newTank(0);
  const used = Math.floor(Math.random() * 4);
  const ids = C.SKILLS.map((x) => x.id);
  for (let k = 0; k < used; k++) {
    const pick = ids[Math.floor(Math.random() * ids.length)];
    for (let j = 0; j < C.SKILLS.find((x) => x.id === pick).max; j++) C.applySkill(s, pick);
  }
  const opts = C.draftSkills(s, 3);
  ok(opts.length > 0 && opts.length <= 3, '候选数量应在 1~3 之间');
  ok(new Set(opts).size === opts.length, '候选不能重复');
  for (const id of opts) {
    const def = C.SKILLS.find((x) => x.id === id);
    ok(!!def, '候选必须是已知技能: ' + id);
    ok((s.skills[id] | 0) < def.max, '已满级的技能不该再出现: ' + id);
  }
}
const maxed = C.newTank(0);
for (const def of C.SKILLS) for (let i = 0; i < def.max; i++) C.applySkill(maxed, def.id);
ok(C.draftSkills(maxed, 3).length === 0, '全部满级后没有候选');

/* ---------- 3. 多发扇形 ---------- */
const single = C.spawnShots({ x: 360, y: 360, dir: 0, shots: 1, spread: 0.2, bounces: 1, pierce: 0, split: 0 });
ok(single.length === 1, '单发只生成一颗');
ok(Math.abs(single[0].vy) < 1, '单车头方向为 0 时子弹水平飞');
const quad = C.spawnShots({ x: 360, y: 360, dir: 0, shots: 4, spread: 0.2, bounces: 1, pierce: 0, split: 0 });
ok(quad.length === 4, '4 发应生成 4 颗子弹');
const angs = quad.map((b) => Math.atan2(b.vy, b.vx)).sort((a, b) => a - b);
ok(angs[0] < -0.2 && angs[3] > 0.2, '4 发应呈扇形展开');

/* ---------- 4. 穿墙弹穿内部掩体，但撞边界墙消失 ---------- */
const map0 = C.MAPS[0].walls;
const mid = C.MAPS[0].walls[4]; /* 中央方块 */
const sx = mid.x - 60, sy = mid.y + mid.h / 2;
const pierceB = { x: sx, y: sy, vx: 600, vy: 0, r: C.BULLET.r, life: 2, bounces: 1, pierce: 1, owner: 9, id: 1, hitWall: false };
let passThrough = false;
for (let i = 0; i < 60; i++) {
  if (!C.stepBullet(pierceB, 1 / 60, map0)) break;
  if (pierceB.x > mid.x + mid.w + 10) { passThrough = true; break; }
}
ok(passThrough, '穿墙弹应能穿过内部掩体');

const normalB = { x: sx, y: sy, vx: 600, vy: 0, r: C.BULLET.r, life: 2, bounces: 1, pierce: 0, owner: 9, id: 2, hitWall: false };
for (let i = 0; i < 60; i++) {
  if (!C.stepBullet(normalB, 1 / 60, map0)) break;
  if (normalB.x > mid.x + mid.w + 10) { ok(false, '普通子弹不该穿过内部掩体'); break; }
}

const borderB = { x: 100, y: 360, vx: -600, vy: 0, r: C.BULLET.r, life: 2, bounces: 1, pierce: 1, owner: 9, id: 3, hitWall: false };
let alive = true;
for (let i = 0; i < 120 && alive; i++) alive = C.stepBullet(borderB, 1 / 60, map0);
ok(!alive, '穿墙弹撞边界墙也要消失');

/* ---------- 5. 撞墙分裂 ---------- */
const src = { x: mid.x - 80, y: mid.y + mid.h / 2, vx: 500, vy: 0, r: C.BULLET.r, life: 2, bounces: 2, pierce: 0, split: 1, owner: 9, id: 4, hitWall: false };
let hitWall = false;
for (let i = 0; i < 60; i++) {
  if (!C.stepBullet(src, 1 / 60, map0)) break;
  if (src.hitWall) { hitWall = true; break; }
}
ok(hitWall, '分裂弹应该撞到掩体');
const kids = C.splitBullets(src);
ok(kids.length === 2, '分裂应生成 2 颗子弹');
ok(kids[0].split === 0 && kids[1].split === 0, '子弹出不再继续分裂');
ok(kids.every((k) => k.life <= 0.75), '子弹出寿命更短');
ok(kids[0].vy * kids[1].vy < 0, '两颗子弹出朝不同方向');

/* ---------- 6. 应激护盾：受伤后获得短暂无敌 ---------- */
const sh = C.newTank(0);
C.applySkill(sh, 'shield');
ok(sh.shieldMs > 0, '应激护盾应给出护盾时长');

/* ---------- 7. 8 张地图都能被物理层接受 ---------- */
for (let i = 0; i < C.MAPS.length; i++) {
  const walls = C.MAPS[i].walls;
  const probe = C.newTank(0);
  for (let f = 0; f < 600; f++) {
    C.moveTank(probe, Math.cos(f / 9), Math.sin(f / 7), 1 / 60, walls);
    ok(!C.hits(probe.x, probe.y, probe.r, walls), '地图 ' + i + ' 上坦克进墙了');
    if (checks > 400000) break;
  }
}

console.log('技能与地图测试通过：' + checks + ' 项检查全部正常 ✅');
