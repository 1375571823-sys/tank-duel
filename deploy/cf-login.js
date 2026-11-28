#!/usr/bin/env node
/**
 * 不用 API 令牌，靠浏览器授权把「坦克对决」挂到自己的固定域名上。
 *
 * 前提：账号里有一个已经托管在 Cloudflare 的域名（NS 已指向 Cloudflare）。
 *
 * 用法（PowerShell）：
 *   $env:HOSTNAME = "game.你的域名.com"
 *   node deploy/cf-login.js
 *
 * 会发生什么：
 *   1) 打印一个 Cloudflare 授权链接 —— 在已登录的浏览器里打开，点「Authorize」
 *      证书会存到 %USERPROFILE%\.cloudflared\cert.pem
 *   2) 自动 cloudflared tunnel create tank-duel
 *   3) 自动 cloudflared tunnel route dns tank-duel <HOSTNAME>
 *   4) 写 ~/.cloudflared/config.yml（ingress → 127.0.0.1:3000）
 *   5) 拉起 cloudflared tunnel run，等连上，然后验证 https://HOSTNAME/healthz
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const EXE = path.join(BIN, process.platform === 'win32' ? 'cloudflared-windows-amd64.exe' : 'cloudflared');
const CF_DIR = path.join(os.homedir(), '.cloudflared');
const CERT = path.join(CF_DIR, 'cert.pem');
const CONFIG = path.join(CF_DIR, 'config.yml');
const TUNNEL = process.env.TUNNEL_NAME || 'tank-duel';
const PORT = process.env.PORT || 3000;
const HOSTNAME = (process.env.HOSTNAME || '').trim().toLowerCase();

if (!HOSTNAME) {
  console.log(`
请先告诉脚本要用哪个域名：

  $env:HOSTNAME = "game.你的域名.com"
  node deploy/cf-login.js

（这个域名必须已经在 Cloudflare 里「添加站点」，并且 NS 已指向 Cloudflare）
`);
  process.exit(1);
}
if (!fs.existsSync(EXE)) {
  console.log('缺少 cloudflared，先跑一次 node tunnel.js 让它自动下载到 bin/');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function doLogin() {
  console.log('\n① 需要授权一次（浏览器里点 Authorize）…\n');
  const child = spawn(EXE, ['tunnel', '--no-autoupdate', 'login'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = false;
  const scan = (d) => {
    const s = d.toString();
    const m = s.match(/https:\/\/dash\.cloudflare\.com\/argotunnel\S+/);
    if (m && !printed) {
      printed = true;
      console.log('   ┌──────────────────────────────────────────────');
      console.log('   │ 用已登录 Cloudflare 的浏览器打开这个链接：');
      console.log('   │');
      console.log('   │ ' + m[0]);
      console.log('   └──────────────────────────────────────────────');
      console.log('   （在页面上选你的域名，然后点 Authorize）\n');
    }
  };
  child.stdout.on('data', scan);
  child.stderr.on('data', scan);

  const started = Date.now();
  while (Date.now() - started < 300000) {
    if (fs.existsSync(CERT)) {
      await sleep(1200);
      try { child.kill(); } catch (e) { /* ignore */ }
      console.log('✅ 授权完成，证书已保存：' + CERT);
      return true;
    }
    await sleep(1000);
  }
  try { child.kill(); } catch (e) { /* ignore */ }
  console.log('❌ 5 分钟内没拿到授权，重新跑一次本脚本即可。');
  return false;
}

function run(args, opts) {
  const r = spawnSync(EXE, args, Object.assign({ cwd: ROOT, encoding: 'utf8' }, opts || {}));
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

async function main() {
  if (!fs.existsSync(CERT)) {
    const ok = await doLogin();
    if (!ok) process.exit(2);
  } else {
    console.log('✅ 已有授权证书：' + CERT);
  }

  // ② 建隧道（已存在就复用）
  console.log('\n② 创建隧道 ' + TUNNEL + ' …');
  let r = run(['tunnel', '--no-autoupdate', 'create', TUNNEL, '--output', 'json']);
  let tunnelId = null;
  try {
    const j = JSON.parse(r.out.trim().split('\n').filter(Boolean).pop());
    tunnelId = j.id;
  } catch (e) {
    if (/already exists|exists/.test(r.out)) {
      const list = run(['tunnel', '--no-autoupdate', 'list', '--output', 'json']);
      try {
        const arr = JSON.parse(list.out.trim().split('\n').filter(Boolean).pop() || '[]');
        const found = (Array.isArray(arr) ? arr : []).find((x) => x.name === TUNNEL);
        if (found) tunnelId = found.id;
      } catch (e2) { /* ignore */ }
    }
  }
  if (!tunnelId) {
    console.log('❌ 建隧道失败：\n' + r.out.slice(0, 600));
    process.exit(3);
  }
  console.log('✅ 隧道 id：' + tunnelId);

  // ③ DNS
  console.log('\n③ 绑定域名 ' + HOSTNAME + ' …');
  r = run(['tunnel', '--no-autoupdate', 'route', 'dns', TUNNEL, HOSTNAME]);
  console.log(/Added CNAME|already exists|Updated/i.test(r.out) ? '✅ DNS 已就绪' : ('   ' + r.out.trim().slice(0, 300)));

  // ④ 写配置
  fs.mkdirSync(CF_DIR, { recursive: true });
  const cfg = `# 由 tank-duel 的 deploy/cf-login.js 生成
tunnel: ${tunnelId}
credentials-file: ${path.join(CF_DIR, tunnelId + '.json')}
ingress:
  - hostname: ${HOSTNAME}
    service: http://127.0.0.1:${PORT}
  - service: http_status:404
`;
  fs.writeFileSync(CONFIG, cfg, 'utf8');
  console.log('✅ 已写配置：' + CONFIG);

  // ⑤ 跑起来
  console.log('\n④ 启动隧道…');
  const child = spawn(EXE, ['tunnel', '--no-autoupdate', 'run', TUNNEL], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let connected = false;
  const onData = (d) => {
    const s = d.toString();
    if (/Registered tunnel connection|Connection .* registered/i.test(s)) connected = true;
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (c) => { console.log('⚠️ cloudflared 退出 code=' + c); process.exit(5); });

  const started = Date.now();
  while (Date.now() - started < 40000 && !connected) await sleep(1200);

  for (let i = 0; i < 12; i++) {
    try {
      const res = await fetch('https://' + HOSTNAME + '/healthz', { signal: AbortSignal.timeout(8000) });
      const body = (await res.text()).trim();
      if (res.status === 200 && /^ok/.test(body)) {
        console.log(`
╔════════════════════════════════════════════════════════════╗
║  上线成功，固定链接（发给微信好友即可）：
║
║  https://${HOSTNAME}
║
║  本机服务：http://127.0.0.1:${PORT}
║  隧道：${TUNNEL} (${tunnelId})
╚════════════════════════════════════════════════════════════╝
`);
        process.exit(0);
      }
    } catch (e) {
      if (i === 11) console.log('   验证失败：' + e.message);
    }
    await sleep(2000);
  }
  console.log('⚠️ https 暂未通（DNS 刚建好可能要等 1~2 分钟）。cloudflared 仍在后台跑，稍后打开 https://' + HOSTNAME + ' 试试。');
  process.exit(4);
}

main().catch((e) => { console.error('❌ ' + e.message); process.exit(1); });
