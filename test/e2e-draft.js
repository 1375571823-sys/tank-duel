/* 升级 / 换图 / 整场结束 / 再战 的端到端验证。
 * 自己拉起一个独立服务端（端口 3200、单图 1 分、共 2 张地图、开放测试指令），
 * 用 devwin 指令确定性地让某一方赢下地图，避免依赖机器人发挥。
 *
 *   node test/e2e-draft.js
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');

const PORT = Number(process.env.TEST_PORT || 3200);
const ROOT = path.join(__dirname, '..');
const URL_BASE = 'http://127.0.0.1:' + PORT;
const WS_URL = 'ws://127.0.0.1:' + PORT;

let failures = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[draft]', ...a);
function fail(msg) {
  failures++;
  console.error('[draft] FAIL:', msg);
  throw new Error(msg);
}

function startServer() {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      HOST: '127.0.0.1',
      ALLOW_DEV_CMDS: '1',
      ROUND_SCORE: '1',
      MAPS_PER_SERIES: '2'
    }),
    stdio: 'ignore'
  });
  return child;
}

async function waitHealthy(timeout) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(URL_BASE + '/healthz');
      if (res.ok) return true;
    } catch (e) { /* 还没起来 */ }
    await sleep(150);
  }
  return false;
}

function connect(tag) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS_URL);
    const client = { tag, ws, msgs: [], all: [], room: null, id: 0 };
    ws.addEventListener('message', (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      client.msgs.push(m);
      client.all.push(m);
      if (m.t === 'room') client.room = m;
      if (m.t === 'you') client.id = m.id;
    });
    ws.addEventListener('open', () => resolve(client));
    ws.addEventListener('error', () => reject(new Error(tag + ' 连接失败')));
  });
}

function send(c, obj) { c.ws.send(JSON.stringify(obj)); }

/* 在 client.all 里找第一条满足条件的消息，msgs 只是临时缓冲 */
async function waitFor(c, pred, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    for (const m of c.all) if (pred(m)) return m;
    await sleep(60);
  }
  fail((label || c.tag) + ' 超时（' + timeout + 'ms）');
  return null;
}

function events(c) {
  const out = [];
  for (const m of c.all) if (m.t === 's' && m.ev) out.push(...m.ev);
  return out;
}

async function main() {
  const srv = startServer();
  const ok = await waitHealthy(8000);
  if (!ok) fail('独立服务端没有起来');

  try {
    const X = await connect('X');
    const Y = await connect('Y');

    /* 1. X 建房，Y 加入 */
    send(X, { t: 'create', name: '甲' });
    const roomX = await waitFor(X, (m) => m.t === 'room' && m.players.length === 1, 4000, 'X 建房');
    if (roomX.phase !== 'waiting') fail('建房后应处于 waiting，实际 ' + roomX.phase);
    if (roomX.winScore !== 1) fail('ROUND_SCORE 没生效: ' + roomX.winScore);
    if (roomX.mapsTotal !== 2) fail('MAPS_PER_SERIES 没生效: ' + roomX.mapsTotal);
    send(Y, { t: 'join', code: roomX.code, name: '乙' });
    const playing = await waitFor(X, (m) => m.t === 'room' && m.phase === 'playing', 5000, '开局');
    if (playing.players.length !== 2) fail('应该有 2 名玩家');
    log('开局正常：房间 ' + playing.code + '，第 ' + (playing.map + 1) + '/' + playing.mapsTotal + ' 张「' + playing.mapName + '」');

    /* 2. 倒计时内不许提前结算（服务端应忽略 devwin） */
    send(X, { t: 'devwin' });
    await sleep(300);
    if (X.room.phase !== 'playing') fail('倒计时期间的 devwin 不该生效');
    await sleep(2900);

    /* 3. X 赢下第 1 张地图 → 拿到 3 个候选技能 */
    send(X, { t: 'devwin' });
    const r1 = await waitFor(X, (m) => m.t === 's' && (m.ev || []).some((e) => e.k === 'round'), 4000, '第 1 轮结束事件');
    const ev1 = r1.ev.find((e) => e.k === 'round');
    if (ev1.winSlot !== 0) fail('赢家应是 slot 0，实际 ' + ev1.winSlot);
    if (ev1.last) fail('第 1 张地图不该是最后一张');
    if (ev1.seriesScore.join(':') !== '1:0') fail('总比分错了: ' + ev1.seriesScore.join(':'));
    const waitY = await waitFor(Y, (m) => m.t === 'draftWait', 3000, '对手收到 draftWait');
    log('第 1 张地图结束：总比分 ' + ev1.seriesScore.join(':') + '，对手看到「' + waitY.name + ' 正在升级」');

    /* 4. 候选 3 个、不重复、必须由赢家选择 */
    const draft = await waitFor(X, (m) => m.t === 'draft', 3000, '升级候选');
    if (!Array.isArray(draft.options) || draft.options.length !== 3) {
      fail('候选应为 3 个，实际 ' + JSON.stringify(draft.options));
    }
    if (new Set(draft.options).size !== 3) fail('候选有重复: ' + draft.options.join(','));
    log('升级候选：' + draft.options.join(', '));

    Y.ws.send(JSON.stringify({ t: 'pick', id: draft.options[1] }));
    await sleep(240);
    if (Y.room.phase === 'playing' && Y.room.map === 1) fail('对手不该能替赢家选技能');

    const chosen = draft.options[0];
    send(X, { t: 'pick', id: chosen });
    const r2 = await waitFor(X, (m) => m.t === 'room' && m.map === 1 && m.phase === 'playing', 5000, '第 2 张地图');
    const meX = r2.players.find((p) => p.slot === 0);
    if (!meX.skills || meX.skills[chosen] !== 1) fail('技能没叠加上身: ' + JSON.stringify(meX.skills));
    const pickEv = events(X).filter((e) => e.k === 'pick').pop();
    if (!pickEv || pickEv.id !== chosen) fail('没有广播 pick 事件');
    const st2 = await waitFor(X, (m) => m.t === 's' && m.m === 1, 4000, '第 2 张地图快照');
    if (st2.p[0][8] < 5) fail('玩家行缺少 maxHp 字段');
    log('升级生效：' + chosen + ' ×1，进入第 2 张「' + r2.mapName + '」');

    /* 5. 最后一张地图打完 → 整场结束 */
    await sleep(2900);
    send(X, { t: 'devwin' });
    const r3 = await waitFor(X, (m) => m.t === 's' && (m.ev || []).some((e) => e.k === 'round' && e.last), 4000, '整场结束');
    const ev3 = r3.ev.find((e) => e.k === 'round');
    if (ev3.seriesWinner !== 0) fail('总冠军应是 slot 0，实际 ' + ev3.seriesWinner);
    const over = await waitFor(X, (m) => m.t === 'room' && m.phase === 'seriesover', 3000, 'seriesover');
    if (over.seriesScore.join(':') !== '2:0') fail('总比分错了: ' + over.seriesScore.join(':'));
    log('整场结束：' + ev3.seriesWinnerName + ' 以 ' + over.seriesScore.join(':') + ' 拿下，共打了 ' + (ev3.map + 1) + ' 张地图');

    /* 6. 再战一场：比分与技能都清空，回到第 1 张地图 */
    send(X, { t: 'rematch' });
    send(Y, { t: 'rematch' });
    const re = await waitFor(X, (m) => m.t === 'room' && m.phase === 'playing' && m.map === 0, 5000, '再战');
    const meRe = re.players.find((p) => p.slot === 0);
    if (re.seriesScore.join(':') !== '0:0') fail('再战没清空总比分: ' + re.seriesScore.join(':'));
    if (meRe.skills && Object.keys(meRe.skills).length) fail('再战没清空技能: ' + JSON.stringify(meRe.skills));
    log('再战正常：回到第 1 张地图，技能与比分已重置');

    /* 7. 对局中禁止中途加入 */
    const Z = await connect('Z');
    send(Z, { t: 'join', code: re.code, name: '路人' });
    const err = await waitFor(Z, (m) => m.t === 'err', 3000, '拒绝中途加入');
    log('对局中拒绝加入：' + err.msg);

    X.ws.close(); Y.ws.close(); Z.ws.close();

    if (failures) throw new Error('有 ' + failures + ' 项失败');
    log('全部通过 ✅');
  } finally {
    srv.kill();
    await sleep(200);
  }
}

main().catch((e) => {
  console.error('[draft] 出错：' + (e && e.message));
  process.exit(1);
});
