/* 核心物理单元测试：不依赖网络，直接跑 shared/core.js
 *   node test/core.js
 */
'use strict';

const C = require('../shared/core.js');

let failed = 0, checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) { failed++; console.error('  ✗', msg); }
}

/* 1. 随机走路：坦克永远不能压进墙里 */
{
  const t = C.newTank(0);
  let worst = 0;
  for (let i = 0; i < 40000; i++) {
    const a = Math.random() * Math.PI * 2;
    const mag = Math.random() < 0.15 ? 0 : 1;
    C.moveTank(t, Math.cos(a) * mag, Math.sin(a) * mag, 1 / 30);
    ok(!C.hits(t.x, t.y, C.TANK.r * 0.92), '坦克进入墙体 (x=' + t.x.toFixed(1) + ' y=' + t.y.toFixed(1) + ')');
    ok(t.x >= C.TANK.r - 0.01 && t.x <= C.W - C.TANK.r + 0.01, '坦克越出世界边界 x=' + t.x);
    ok(t.y >= C.TANK.r - 0.01 && t.y <= C.H - C.TANK.r + 0.01, '坦克越出世界边界 y=' + t.y);
    if (failed > 3) break;
  }
  console.log('  随机移动 40000 帧：' + (failed ? '有越界' : '保持在世界内'));
}

/* 2. 出生点必须是空地 */
for (let i = 0; i < C.SPAWNS.length; i++) {
  ok(!C.hits(C.SPAWNS[i].x, C.SPAWNS[i].y, C.TANK.r), '出生点 ' + i + ' 与墙体重叠');
}

/* 3. 子弹：任何时刻都不能穿进墙里；弹墙一次后必被销毁 */
{
  let spawned = 0, died = 0, maxLife = 0;
  for (let k = 0; k < 400; k++) {
    const a = Math.random() * Math.PI * 2;
    let bx, by, tries = 0;
    do {
      bx = 30 + Math.random() * (C.W - 60);
      by = 30 + Math.random() * (C.H - 60);
      tries++;
    } while (C.hits(bx, by, C.BULLET.r) && tries < 200);
    if (tries >= 200) continue;
    const b = {
      x: bx, y: by,
      vx: Math.cos(a) * C.BULLET.speed, vy: Math.sin(a) * C.BULLET.speed,
      life: C.BULLET.life, bounces: C.BULLET.bounces
    };
    spawned++;
    let alive = true, frames = 0;
    while (alive && frames < 400) {
      alive = C.stepBullet(b, 1 / 30);
      frames++;
      ok(!C.hits(b.x, b.y, C.BULLET.r * 0.8), '子弹穿进墙体 (' + b.x.toFixed(1) + ',' + b.y.toFixed(1) + ')');
      if (failed > 6) break;
    }
    if (!alive) died++;
    maxLife = Math.max(maxLife, frames);
  }
  console.log('  子弹 ' + spawned + ' 发，销毁 ' + died + ' 发，最长存活 ' + maxLife + ' 帧');
  ok(died === spawned, '有子弹永远不会消失（会泄漏）');
}

/* 4. 视线判断：中央方块两侧必然互相阻挡，开阔区域必然通透 */
ok(C.blocked(110, 360, 610, 360) === true, '中央方块应阻挡左右直射');
ok(C.blocked(110, 360, 260, 360) === false, '空旷区域不应阻挡');
ok(C.blocked(110, 360, 110, 500) === true, '左下护翼应阻挡竖直视线');

/* 5. 朝向：输入方向即车头方向 */
{
  const t = C.newTank(0);
  C.moveTank(t, 0, -1, 1 / 30);
  ok(Math.abs(t.dir + Math.PI / 2) < 0.01, '向上移动后车头应朝 -90°，实际 ' + t.dir.toFixed(2));
  const m = C.muzzle(t);
  ok(m.y < t.y && Math.abs(m.x - t.x) < 0.01, '炮口应位于车头前方');
}

console.log(failed
  ? '\n核心物理测试失败：' + failed + '/' + checks
  : '\n核心物理测试通过：' + checks + ' 项检查全部正常 ✅');
process.exit(failed ? 1 : 0);
