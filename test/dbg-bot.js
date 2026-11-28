/* 调试：观察机器人行为（位置/朝向/是否开火/命中） */
'use strict';
const URL = process.env.TEST_URL || 'ws://127.0.0.1:3000';

const ws = new WebSocket(URL);
const st = { shots: 0, hits: 0, kills: 0, last: null, hp0: 5, hp1: 5, pos: [] };

ws.addEventListener('open', () => ws.send(JSON.stringify({ t: 'create', name: '观察者', bot: true })));
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.t === 'room') console.log('room', m.phase, m.code);
  if (m.t !== 's') return;
  st.last = m;
  if (m.ev) for (const e of m.ev) {
    if (e.k === 'shot') st.shots++;
    if (e.k === 'hit') { st.hits++; console.log('  HIT at', e.x, e.y, 'slot', e.s); }
    if (e.k === 'kill') { st.kills++; console.log('  KILL slot', e.s, 'by', e.bySlot); }
    if (e.k === 'over') { console.log('  OVER', e.winnerSlot); process.exit(0); }
  }
});

setInterval(() => {
  const m = st.last;
  if (!m) return;
  const [hx, hy, hdir, hhp, hs] = [m.p[0][1], m.p[0][2], m.p[0][3], m.p[0][4], m.p[0][5]];
  const [bx, by, bdir, bhp, bs] = [m.p[1][1], m.p[1][2], m.p[1][3], m.p[1][4], m.p[1][5]];
  const d = Math.hypot(hx - bx, hy - by);
  console.log(
    't=' + m.k, 'human', hx.toFixed(0), hy.toFixed(0), 'hp' + hhp, 'score' + hs,
    '| bot', bx.toFixed(0), by.toFixed(0), 'dir', bdir.toFixed(2), 'hp' + bhp, 'score' + bs,
    '| d=' + d.toFixed(0), '| shots', st.shots, 'hits', st.hits
  );
}, 700);

setTimeout(() => { console.log('timeout; shots=' + st.shots, 'hits=' + st.hits); process.exit(1); }, 40000);
