/* 地图不变量测试：node test/maps.js
 * 1) 出生点周围要有空地
 * 2) 两张出生点之间必须连通（BFS 洪水填充，按坦克半径判定）
 * 3) 所有掩体必须在场地内、尺寸合法
 */
'use strict';

const C = require('../shared/core.js');

let checks = 0;
function ok(cond, msg) {
  checks++;
  if (!cond) {
    console.error('✗ ' + msg);
    process.exitCode = 1;
  }
}

const R = C.TANK.r;

for (let mi = 0; mi < C.MAPS.length; mi++) {
  const map = C.MAPS[mi];
  const walls = map.walls;

  ok(walls.length >= 4, `地图${mi} 至少要有 4 块边界墙`);
  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    ok(w.w > 0 && w.h > 0, `地图${mi} 第${i}块墙尺寸非法`);
    ok(w.x >= 0 && w.y >= 0 && w.x + w.w <= C.W && w.y + w.h <= C.H,
      `地图${mi} 第${i}块墙超出场地: ${JSON.stringify(w)}`);
  }

  for (let s = 0; s < 2; s++) {
    const sp = C.SPAWNS[s];
    ok(!C.hits(sp.x, sp.y, R, walls), `地图${mi}「${map.name}」出生点${s} 被墙压住`);
    // 出生点四周至少能站一圈（避免出生即被卡死）
    let free = 0;
    for (let a = 0; a < 8; a++) {
      const ang = (a / 8) * Math.PI * 2;
      if (!C.hits(sp.x + Math.cos(ang) * (R + 6), sp.y + Math.sin(ang) * (R + 6), R - 2, walls)) free++;
    }
    ok(free >= 3, `地图${mi}「${map.name}」出生点${s} 被围死了（可用方向 ${free}/8）`);
  }

  // BFS：8px 栅格，判定可通行
  const step = 8;
  const cols = Math.floor(C.W / step), rows = Math.floor(C.H / step);
  const seen = new Uint8Array(cols * rows);
  const idx = (cx, cy) => cy * cols + cx;
  const toCell = (v) => Math.round(v / step);
  const a0 = C.SPAWNS[0], a1 = C.SPAWNS[1];
  const start = [toCell(a0.x), toCell(a0.y)];
  const goal = [toCell(a1.x), toCell(a1.y)];
  ok(!C.hits(a0.x, a0.y, R, walls), `地图${mi} 出生点0 起点不可站立`);
  const q = [start];
  seen[idx(start[0], start[1])] = 1;
  let reached = false;
  while (q.length) {
    const [cx, cy] = q.shift();
    if (cx === goal[0] && cy === goal[1]) { reached = true; break; }
    const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
    for (const [dx, dy] of dirs) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 1 || ny < 1 || nx >= cols - 1 || ny >= rows - 1) continue;
      const k = idx(nx, ny);
      if (seen[k]) continue;
      seen[k] = 1;
      if (C.hits(nx * step, ny * step, R, walls)) continue;
      q.push([nx, ny]);
    }
  }
  ok(reached, `地图${mi}「${map.name}」两个出生点不连通`);

  if (reached) console.log(`✓ 地图${mi} ${map.name}：出生点空旷、左右连通，${walls.length - 4} 块掩体`);
}

console.log(checks + ' 项检查' + (process.exitCode ? '，有失败项' : '全部通过 ✅'));
