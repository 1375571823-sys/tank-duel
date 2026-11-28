/**
 * 开发用可视化探针：无头 Edge + CDP，测量布局、点击按钮、截图。
 * 用途：确认页面在手机尺寸下没有溢出/错位，并检查实际渲染。
 *
 *   node test/probe.js menu        截图 + 布局测量（大厅）
 *   node test/probe.js wait        点"创建房间"，看等待界面
 *   node test/probe.js bot         点"和电脑 AI 练手"，进对局截图
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const EDGE = process.env.EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const URL = process.env.TEST_URL || 'http://127.0.0.1:3000/';
const PORT = 9333;
const OUT = path.join(__dirname, '..', 'shots');
const W = Number(process.env.W || 430);
const H = Number(process.env.H || 880);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(p) {
  return new Promise((resolve, reject) => {
    http.get('http://127.0.0.1:' + PORT + p, (res) => {
      let s = '';
      res.on('data', (c) => (s += c));
      res.on('end', () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

async function main() {
  const mode = process.argv[2] || 'menu';
  fs.mkdirSync(OUT, { recursive: true });
  const profile = path.join(os.tmpdir(), 'edge-probe-' + Date.now());

  const child = spawn(EDGE, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', '--mute-audio',
    '--user-data-dir=' + profile,
    '--remote-debugging-port=' + PORT,
    '--window-size=' + W + ',' + H,
    'about:blank'
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      const list = await getJson('/json/list');
      target = list.find((t) => t.type === 'page');
    } catch (e) { /* 还没起来 */ }
  }
  if (!target) { console.error('无法连上 Edge 调试端口'); child.kill(); process.exit(1); }

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { res, rej } = pending.get(m.id); pending.delete(m.id); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); }
  });
  await new Promise((res, rej) => { ws.addEventListener('open', res, { once: true }); ws.addEventListener('error', rej, { once: true }); });

  const send = (method, params) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
  const evaluate = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('页面异常: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    return r.result && r.result.value;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    const f = path.join(OUT, name + '.png');
    fs.writeFileSync(f, Buffer.from(r.data, 'base64'));
    console.log('  截图 →', f);
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "window.__errs=[];window.addEventListener('error',function(e){window.__errs.push(String(e.message)+' @'+(e.filename||'').split('/').pop()+':'+e.lineno);});window.addEventListener('unhandledrejection',function(e){window.__errs.push('promise: '+e.reason);});"
  });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
  await send('Page.navigate', { url: URL });
  await sleep(1500);

  const measure = await evaluate(`(() => {
    const pick = (sel) => { const e = document.querySelector(sel); if (!e) return null; const r = e.getBoundingClientRect();
      return { x: +r.x.toFixed(1), y: +r.y.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
    return JSON.stringify({
      inner: [innerWidth, innerHeight],
      dpr: devicePixelRatio,
      docScrollW: document.documentElement.scrollWidth,
      bodyScrollW: document.body.scrollWidth,
      app: pick('#app'), menu: pick('#screen-menu'), panel: pick('#screen-menu .panel'),
      btnCreate: pick('#btn-create'), row: pick('#screen-menu .row'), codeInput: pick('#code'),
      cv: pick('#cv'),
      overflowX: document.documentElement.scrollWidth > innerWidth
    });
  })()`);

  console.log('  测量:', measure);
  await shot(mode + '-1');

  if (mode === 'create') {
    const t0 = Date.now();
    console.log('  点击时网络状态:', await evaluate(`JSON.stringify(window.__net && window.__net())`));
    await evaluate(`document.querySelector('#btn-create').click(); true`);
    let got = false;
    for (let i = 0; i < 18; i++) {
      await sleep(500);
      const code = await evaluate(`document.querySelector('#wait-code').textContent`);
      const toast = await evaluate(`document.querySelector('#toast').textContent`);
      if (code && code !== '----') { console.log('  建房成功:', code, '| 用时', Date.now() - t0, 'ms | toast:', toast || '(空)'); got = true; break; }
      if (i === 17) console.log('  ✗ 未建房 | toast:', toast || '(空)');
    }
    console.log('  errs:', await evaluate(`(window.__errs||[]).join(' | ')||'(无)'`));
    await shot('create-' + (got ? 'ok' : 'fail'));
  }

  if (mode === 'eval') {
    console.log('  结果:', await evaluate(process.argv[3]));
  }

  if (mode === 'diag') {
    const px = `(() => { const c = document.querySelector('#cv'); const g = c.getContext('2d');
      const out = [];
      const pts = [[0.5,0.5],[0.25,0.25],[0.75,0.5]];
      for (const [a,b] of pts) { const d = g.getImageData(Math.floor(c.width*a), Math.floor(c.height*b), 1, 1).data; out.push(d[0]+','+d[1]+','+d[2]+','+d[3]); }
      return c.width + 'x' + c.height + ' | css ' + c.clientWidth + 'x' + c.clientHeight + ' | pixels ' + out.join(' / ');
    })()`;
    console.log('  canvas #1:', await evaluate(px));
    await evaluate(`window.dispatchEvent(new Event('resize')); true`);
    await sleep(600);
    console.log('  canvas #2:', await evaluate(px));
    await shot('diag-2');
    console.log('  hudClass:', await evaluate(`document.querySelector('#hud').className`));
    console.log('  报错:', await evaluate(`(window.__errs || []).join(' | ') || '(无)'`));
  }

  if (mode === 'wait') {
    await evaluate(`document.querySelector('#btn-create').click(); true`);
    await sleep(900);
    await shot('wait-2');
    console.log('  房间:', await evaluate(`document.querySelector('#wait-code').textContent`));
    console.log('  链接:', await evaluate(`document.querySelector('#wait-link').textContent`));
  }

  if (mode === 'bot') {
    await evaluate(`document.querySelector('#btn-bot').click(); true`);
    await sleep(1200);
    await shot('bot-1');
    await sleep(5200);
    await shot('bot-2');
    console.log('  HUD:', await evaluate(`document.querySelector('#hud').className + ' | 分数 ' + document.querySelector('#score-me').textContent + ':' + document.querySelector('#score-op').textContent + ' | 房间 ' + document.querySelector('#room-tag').textContent`));
    console.log('  touch:', await evaluate(`document.querySelector('#touch').className`));
  }

  if (mode === 'feel') {
    await evaluate(`document.querySelector('#btn-bot').click(); true`);
    // 等进入对局并倒计时结束
    for (let i = 0; i < 50; i++) {
      await sleep(300);
      const s = JSON.parse(await evaluate(`JSON.stringify(window.__feel && window.__feel())`));
      if (s.screen === 'play' && !s.cd) break;
      if (i === 49) console.log('  ⚠ 仍在倒计时:', JSON.stringify(s));
    }
    console.log('  开局:', await evaluate(`JSON.stringify(window.__feel())`));

    // (a) 按下移动，本地预测应立刻动（不依赖网络）
    const t0 = Date.now();
    const before = JSON.parse(await evaluate(`JSON.stringify(window.__feel())`));
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowUp'})); true`);
    await sleep(150);
    const after = JSON.parse(await evaluate(`JSON.stringify(window.__feel())`));
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowUp'})); true`);
    const dyPred = after.pred.y - before.pred.y;
    const dySrv = (after.server && before.server) ? after.server.y - before.server.y : 0;
    console.log(`  按下 150ms 后：pred 位移 ${dyPred}px（本地立刻响应）| 服务器位移 ${dySrv}px | lead=${after.lead}px | 用时 ${Date.now() - t0}ms`);

    // (b) 按下开火，本地应同帧出膛（ghosts ≥ 1），不必等服务器
    //     先朝下方空地挪一下，避免炮口正好贴墙导致本地子弹当帧自毁
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown'})); true`);
    await sleep(260);
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowDown'})); true`);
    await sleep(60);
    const g0 = JSON.parse(await evaluate(`JSON.stringify(window.__feel())`)).ghosts;
    const tFire = Date.now();
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keydown',{key:' '})); true`);
    await sleep(120);
    const g1 = JSON.parse(await evaluate(`JSON.stringify(window.__feel())`)).ghosts;
    await evaluate(`window.dispatchEvent(new KeyboardEvent('keyup',{key:' '})); true`);
    console.log(`  按下开火 120ms 后：ghosts ${g0} → ${g1}（本地子弹已出膛）| 用时 ${Date.now() - tFire}ms`);

    await sleep(900);
    const end = JSON.parse(await evaluate(`JSON.stringify(window.__feel())`));
    console.log(`  稳态：interp=${end.interp}ms ping=${end.ping}ms lead=${end.lead}px ghosts=${end.ghosts}`);
    await shot('feel-' + Date.now());
    console.log('  报错:', await evaluate(`(window.__errs || []).join(' | ') || '(无)'`));
  }

  if (mode === 'draft') {
    await evaluate(`document.querySelector('#btn-bot').click(); true`);
    let ready = false;
    for (let i = 0; i < 160; i++) {
      await sleep(120);
      const s = JSON.parse(await evaluate(`JSON.stringify(window.__feel && window.__feel())`));
      if (s.screen === 'play' && !s.cd) { ready = true; break; }
    }
    if (!ready) console.log('  ⚠ 一直没进对局');
    await evaluate(`window.__devwin && window.__devwin(); true`);
    let vis = false;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      vis = await evaluate(`!document.querySelector('#screen-draft').classList.contains('hide')`);
      if (vis) break;
    }
    if (!vis) console.log('  ✗ 没有出现升级界面');
    await shot('draft-1');
    const ids = await evaluate(`[].map.call(document.querySelectorAll('#draft-opts .draft-card'), function(e){return e.getAttribute('data-id');}).join(',')`);
    console.log('  候选:', ids || '(无卡片)');
    console.log('  标题:', await evaluate(`document.querySelector('#draft-kicker').textContent + ' / ' + document.querySelector('#draft-title').textContent`));
    if (ids) {
      await evaluate(`document.querySelector('#draft-opts .draft-card').click(); true`);
      await sleep(700);
      await shot('draft-2');
      console.log('  选择后屏幕:', await evaluate(`JSON.stringify(window.__feel())`));
      console.log('  技能胶囊:', await evaluate(`document.querySelector('#skills-me').textContent.trim() || '(空)'`));
      console.log('  地图标签:', await evaluate(`document.querySelector('#map-tag').className + ' | ' + document.querySelector('#map-tag').textContent`));
    }
    console.log('  报错:', await evaluate(`(window.__errs || []).join(' | ') || '(无)'`));
  }

  if (mode === 'over') {
    /* 在一场只有 2 张地图的测试服上，连赢两局，看整场结算界面 */
    await evaluate(`document.querySelector('#btn-bot').click(); true`);
    for (let round = 0; round < 4; round++) {
      let ready = false;
      for (let i = 0; i < 160; i++) {
        await sleep(120);
        const s = JSON.parse(await evaluate(`JSON.stringify(window.__feel && window.__feel())`));
        if (s.screen === 'over') { ready = false; break; }
        if (s.screen === 'play' && !s.cd) { ready = true; break; }
      }
      await evaluate(`JSON.stringify(window.__feel())`).then((s) => console.log('  round' + round + ':', s));
      if (!ready) break;
      await evaluate(`window.__devwin && window.__devwin(); true`);
      await sleep(900);
      const ids = await evaluate(`[].map.call(document.querySelectorAll('#draft-opts .draft-card'), function(e){return e.getAttribute('data-id');}).join(',')`);
      if (ids) {
        console.log('  round' + round + ' 抽到:', ids);
        await evaluate(`document.querySelector('#draft-opts .draft-card').click(); true`);
        await sleep(600);
      }
    }
    await sleep(1200);
    await shot('over-1');
    console.log('  结算界面:');
    console.log('    ', await evaluate(`document.querySelector('#over-title') ? document.querySelector('#over-title').textContent : '(无)'`));
    console.log('    ', await evaluate(`document.querySelector('#over-sub') ? document.querySelector('#over-sub').textContent : '(无)'`));
    console.log('    比分', await evaluate(`document.querySelector('#over-score').textContent`));
    console.log('  技能胶囊:', await evaluate(`document.querySelector('#skills-me').textContent.trim() || '(空)'`));
    console.log('  mySkills:', await evaluate(`JSON.stringify(window.__feel().skills)`));
    console.log('  报错:', await evaluate(`(window.__errs || []).join(' | ') || '(无)'`));
  }

  if (mode === 'code') {
    const el = `document.querySelector('#code')`;
    await evaluate(`${el}.focus(); true`);
    /* (a) 连打 6 个字符，应只保留前 4 位并自动大写 */
    for (const ch of ['a', 'b', '1', '2', '3', '4']) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
    await sleep(200);
    const typed = await evaluate(`${el}.value`);
    console.log('  连打 ab1234 →', JSON.stringify(typed));
    /* (b) 输入法组字期间不得改写 value（这正是"一下子打出一串"的根因） */
    const during = await evaluate(`(() => {
      const e = ${el};
      e.value = ''; e.focus();
      e.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      e.value = 'zzzz99';
      e.dispatchEvent(new Event('input', { bubbles: true }));
      const mid = e.value;
      e.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      return JSON.stringify({ mid: mid, after: e.value });
    })()`);
    console.log('  组字中/结束后:', during);
    /* (c) 粘贴长文本应只取前 4 位 */
    const pasted = await evaluate(`(() => {
      const e = ${el};
      e.value = ''; e.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', '房间码：k7z5 快来');
      e.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      return e.value;
    })()`);
    console.log('  粘贴「房间码：k7z5 快来」→', JSON.stringify(pasted));
    /* (d) 带 ?r= 预填后聚焦会全选，直接打字即替换 */
    await send('Page.navigate', { url: URL.split('?')[0] + '?r=AB12' });
    await sleep(1200);
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
    await evaluate(`document.querySelector('#code').focus(); true`);
    for (const ch of ['q', 'w']) {
      await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
    }
    await sleep(200);
    console.log('  ?r=AB12 预填后打 qw →', JSON.stringify(await evaluate(`document.querySelector('#code').value`)));
    await shot('code-1');
    console.log('  报错:', await evaluate(`(window.__errs || []).join(' | ') || '(无)'`));
  }

  ws.close();
  child.kill();
  await sleep(300);
  process.exit(0);
}

main().catch((e) => { console.error('探针失败:', e.message); process.exit(1); });
