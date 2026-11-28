/* 端到端自测：真实 WebSocket 客户端连服务端，验证建房/加入/同步/开火/胜负
 * 运行：node test/e2e.js        （先启动 node server.js）
 */
'use strict';

const URL = process.env.TEST_URL || 'ws://127.0.0.1:3000';
const CORE = require('../shared/core.js');
const TOPIC = '[e2e]';

function log(...a) { console.log(TOPIC, ...a); }
function fail(msg) { console.error(TOPIC, 'FAIL:', msg); process.exitCode = 1; throw new Error(msg); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function connect(tag) {
  const ws = new WebSocket(URL);
  const client = { tag, ws, msgs: [], all: [], latest: null, id: 0, code: '', close: false, sawBullet: false };
  ws.addEventListener('message', (ev) => {
    let m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    client.msgs.push(m);
    client.all.push(m);
    if (m.t === 'you') client.id = m.id;
    if (m.t === 'room') { client.code = m.code; client.room = m; }
    if (m.t === 's') { client.latest = m; if (m.b && m.b.length) client.sawBullet = true; }
    if (m.t === 'err') log(tag, 'ERR', m.msg);
  });
  ws.addEventListener('close', () => { client.close = true; });
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', rej, { once: true });
    setTimeout(() => rej(new Error(tag + ' 连接超时')), 5000);
  });
  return client;
}

function waitFor(client, pred, timeout, label) {
  const start = Date.now();
  const seen = new Set();
  return new Promise((res, rej) => {
    const tick = () => {
      for (let i = 0; i < client.msgs.length; i++) {
        if (seen.has(i)) continue;
        seen.add(i);
        if (pred(client.msgs[i])) return res(client.msgs[i]);
      }
      if (Date.now() - start > timeout) return rej(new Error((label || 'waitFor') + ' 超时'));
      setTimeout(tick, 16);
    };
    tick();
  });
}

async function main() {
  log('开始连接', URL);

  /* ---------- 1. A 建房 ---------- */
  const A = await connect('A');
  A.ws.send(JSON.stringify({ t: 'create', name: '红方' }));
  const roomA = await waitFor(A, (m) => m.t === 'room', 4000, 'A room');
  if (!/^[A-Z0-9]{4}$/.test(roomA.code)) fail('房间号格式不对: ' + roomA.code);
  if (roomA.players.length !== 1) fail('建房后玩家数应为 1');
  log('A 建房成功，房间号 =', roomA.code);

  /* ---------- 2. B 加入 ---------- */
  const B = await connect('B');
  B.ws.send(JSON.stringify({ t: 'join', code: roomA.code, name: '蓝方' }));
  const roomB = await waitFor(B, (m) => m.t === 'room', 4000, 'B room');
  if (roomB.code !== roomA.code) fail('B 进入的房间号不一致');
  const started = await waitFor(A, (m) => m.t === 'room' && m.phase === 'playing', 4000, '开局');
  log('对局开始，双方已就位');

  /* ---------- 3. 状态同步 ---------- */
  await waitFor(A, (m) => m.t === 's', 3000, 'A 首个快照');
  const s0 = A.latest;
  if (!s0 || !Array.isArray(s0.p) || s0.p.length !== 2) fail('快照玩家数据异常');
  const p0 = s0.p.find((r) => r[0] === 0);
  if (!p0) fail('快照缺少 slot 0');
  log('快照正常，初始坐标', p0[1].toFixed(1), p0[2].toFixed(1), '倒计时', s0.cd);

  /* ---------- 4. 移动 ---------- */
  const beforeX = p0[1];
  const t0 = Date.now();
  while (Date.now() - t0 < 3500) {
    A.ws.send(JSON.stringify({ t: 'input', mx: 1, my: 0, fire: false }));
    await sleep(50);
  }
  const p1 = A.latest.p.find((r) => r[0] === 0);
  if (p1[1] - beforeX < 40) fail('移动无效：x 只从 ' + beforeX + ' 变到 ' + p1[1]);
  log('移动生效，x:', beforeX, '→', p1[1]);

  /* ---------- 5. 开火与弹道 ---------- */
  // 先向左开出空地（车头朝左），再持续开火
  const tLeft = Date.now();
  while (Date.now() - tLeft < 700) {
    A.ws.send(JSON.stringify({ t: 'input', mx: -1, my: 0, fire: false }));
    await sleep(50);
  }
  const t1 = Date.now();
  let sawShotEvent = false;
  while (Date.now() - t1 < 2500) {
    A.ws.send(JSON.stringify({ t: 'input', mx: -1, my: 0, fire: false }));
    // 真人开火走 shot 消息：客户端报告炮口位置与朝向，服务器校验后生成子弹
    const me = A.latest && A.latest.p ? A.latest.p.find((r) => r[0] === 0) : null;
    if (me) {
      const mx = me[1] + Math.cos(me[3]) * (CORE.TANK.r + 8);
      const my = me[2] + Math.sin(me[3]) * (CORE.TANK.r + 8);
      A.ws.send(JSON.stringify({ t: 'shot', x: mx, y: my, dir: me[3], lag: 0 }));
    }
    if (A.msgs.some((m) => m.t === 's' && m.ev && m.ev.some((e) => e.k === 'shot'))) sawShotEvent = true;
    await sleep(40);
  }
  if (!sawShotEvent) fail('没有收到开火事件');
  if (!A.sawBullet) fail('没有在快照里看到子弹');
  log('开火/弹道正常');

  /* ---------- 5b. 服务器校验：连点不会连发、位置离谱的射击被拒 ---------- */
  const shoot = () => {
    const me = A.latest.p.find((r) => r[0] === 0);
    A.ws.send(JSON.stringify({
      t: 'shot',
      x: me[1] + Math.cos(me[3]) * (CORE.TANK.r + 8),
      y: me[2] + Math.sin(me[3]) * (CORE.TANK.r + 8),
      dir: me[3], lag: 0
    }));
  };
  const countShots = () => A.msgs
    .filter((m) => m.t === 's' && m.ev)
    .reduce((n, m) => n + m.ev.filter((e) => e.k === 'shot' && e.s === 0).length, 0);

  await sleep(2300);   // 等自己上一轮的子弹（存活 2s）全部消失，否则会被弹量上限挡住
  A.msgs.length = 0;
  for (let i = 0; i < 4; i++) { shoot(); await sleep(25); }
  await sleep(900);   // 公网 RTT 500ms，事件回传要等足够久
  if (countShots() !== 1) fail('连点没有被节流：' + countShots() + ' 发');
  log('连点节流正常：4 次点击只生成 1 发');

  await sleep(2300);   // 等自己上一轮的子弹（存活 2s）全部消失，否则会被弹量上限挡住
  A.msgs.length = 0;
  const me = A.latest.p.find((r) => r[0] === 0);
  A.ws.send(JSON.stringify({ t: 'shot', x: me[1] + 900, y: me[2] + 900, dir: me[3], lag: 0 }));
  await sleep(900);
  if (countShots() !== 0) fail('离谱位置的射击没有被拒绝');
  log('位置校验正常：炮口离车 900px 的射击被拒');

  /* ---------- 6. 打机器人：一轮打完 → 赢家抽技能 → 进下一张地图 ---------- */
  const C = await connect('C');
  C.all = [];
  C.ws.send(JSON.stringify({ t: 'create', name: '练手', bot: true }));
  await waitFor(C, (m) => m.t === 'room' && m.phase === 'playing', 6000, 'bot 开局');
  log('机器人局已开始，观战到第一张地图分出胜负…');

  const firstRoom = C.room;
  const roundScore = firstRoom.winScore || CORE.ROUND_SCORE;
  const mapTotal = firstRoom.mapsTotal || CORE.MAX_MAPS;
  log('赛制：' + mapTotal + ' 张地图，单图先到 ' + roundScore + ' 分');

  let hits = 0, kills = 0, roundEv = null, draftMsg = null;
  let cursor = 0;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    while (cursor < C.all.length) {
      const m = C.all[cursor++];
      if (m.t === 'draft') draftMsg = m;
      if (m.t === 's' && m.ev) {
        for (const e of m.ev) {
          if (e.k === 'hit') hits++;
          if (e.k === 'kill') kills++;
          if (e.k === 'round') roundEv = e;
        }
      }
    }
    /* 机器人赢了会自动选技能，所以只有真人赢时才必须等到 draft */
    if (roundEv && (roundEv.winSlot !== 0 || draftMsg)) break;
    await sleep(150);
  }
  if (!roundEv) fail('120 秒内没有打完第一张地图（hits=' + hits + ', kills=' + kills + '）');
  if (hits < roundScore) fail('命中事件过少: ' + hits);
  if (kills !== roundScore) fail('击杀数应等于 ' + roundScore + '，实际 ' + kills);
  log('第 1 张地图结束：hits=' + hits, 'kills=' + kills, '赢家 slot=' + roundEv.winSlot,
    '总比分 ' + roundEv.seriesScore.join(':'));

  if (roundEv.last) fail('第一张地图不该是最后一张');

  /* ---------- 6b. 赢家抽 3 个技能，选一个 ---------- */
  let chosen = null;
  if (roundEv.winSlot === 0) {
    if (!draftMsg) fail('赢家没有收到升级候选');
    if (!Array.isArray(draftMsg.options) || draftMsg.options.length !== 3) {
      fail('升级候选数量应为 3，实际 ' + (draftMsg.options || []).length);
    }
    const ids = new Set(draftMsg.options);
    if (ids.size !== 3) fail('升级候选有重复');
    chosen = draftMsg.options[0];
    C.ws.send(JSON.stringify({ t: 'pick', id: chosen }));
    log('收到 3 个升级候选：' + draftMsg.options.join(', ') + ' → 选择 ' + chosen);
  } else {
    log('机器人赢了，等待它自动选技能');
    await sleep(1600);
  }

  /* ---------- 6c. 进入下一张地图，技能叠加上身 ---------- */
  const next = await waitFor(C, (m) => m.t === 'room' && m.map === 1 && m.phase === 'playing', 6000, '第 2 张地图');
  if (!next) fail('没有进入第 2 张地图');
  const meNext = next.players.find((p) => p.slot === 0);
  if (chosen && !(meNext.skills && meNext.skills[chosen])) {
    fail('技能没有叠加上身: ' + JSON.stringify(meNext.skills));
  }
  const st2 = await waitFor(C, (m) => m.t === 's' && m.m === 1, 4000, '第 2 张地图快照');
  log('地图推进正常：第 2 张「' + next.mapName + '」，倒计时 ' + st2.cd + 's，我的技能 ' + JSON.stringify(meNext.skills));

  /* ---------- 7. 中途退出回到大厅 ---------- */
  const D = await connect('D');
  D.ws.send(JSON.stringify({ t: 'create', name: '躺平' }));
  const roomD = await waitFor(D, (m) => m.t === 'room', 4000, 'D room');
  const E = await connect('E');
  E.ws.send(JSON.stringify({ t: 'join', code: roomD.code, name: '新人' }));
  await waitFor(D, (m) => m.t === 'room' && m.phase === 'playing', 6000, 'D 开局');
  E.ws.close();
  const backWait = await waitFor(D, (m) => m.t === 'room' && m.phase === 'waiting', 5000, '对手离开后回到等待');
  if (backWait.code !== roomD.code) fail('回到等待后房间号变了');
  log('对手离开后房间号保留、状态回落到等待');

  A.ws.close(); B.ws.close(); C.ws.close(); D.ws.close();
  log('全部通过 ✅');
}

main().then(() => setTimeout(() => process.exit(process.exitCode || 0), 200))
  .catch((e) => { console.error(TOPIC, e.message); setTimeout(() => process.exit(1), 200); });
