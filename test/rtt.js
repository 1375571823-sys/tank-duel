/* 测公网链接的往返延迟：node test/rtt.js wss://xxx.trycloudflare.com */
'use strict';

const url = process.argv[2];
if (!url) { console.error('用法: node test/rtt.js wss://xxx.trycloudflare.com'); process.exit(1); }

const ws = new WebSocket(url);
const samples = [];

ws.addEventListener('open', () => {
  let n = 0;
  const tick = () => {
    if (n >= 8) { finish(); return; }
    const c = Date.now();
    ws.send(JSON.stringify({ t: 'ping', c }));
    pending = c;
    n++;
  };
  let pending = 0;
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t !== 'pong') return;
    samples.push(Date.now() - m.c);
    setTimeout(tick, 220);
  });
  tick();

  function finish() {
    const sorted = samples.slice().sort((a, b) => a - b);
    const min = sorted[0];
    const med = sorted[Math.floor(sorted.length / 2)];
    const max = sorted[sorted.length - 1];
    console.log(`${url}  RTT  min=${min}ms  med=${med}ms  max=${max}ms  样本=${samples.join(',')}`);
    ws.close();
    process.exit(0);
  }
});

ws.addEventListener('error', () => { console.error('连接失败:', url); process.exit(1); });
setTimeout(() => { console.error('超时'); process.exit(1); }, 30000);
