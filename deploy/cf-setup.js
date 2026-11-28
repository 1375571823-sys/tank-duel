#!/usr/bin/env node
/**
 * 一次性把「坦克对决」挂到自己的固定域名上（Cloudflare 命名隧道，无需交互登录）
 *
 * 需要两样东西：
 *   1) API Token —— Permissions: Account → Cloudflare Tunnel → Edit，Zone → DNS → Edit
 *   2) 一个已经托管在 Cloudflare 的域名（Zone）
 *
 * 用法（PowerShell）：
 *   $env:CF_TOKEN = "你的token"
 *   $env:CF_ACCOUNT = "355a341819bccc9480bb7257f8c05405"   # 可省略，会自动查
 *   $env:HOSTNAME   = "game.你的域名.com"                    # 可省略，会自动挑
 *   node deploy/cf-setup.js
 *
 * 脚本做的事：查 token → 找账号/域名 → 复用或新建隧道 → 写 ingress → 建 CNAME
 *            → 取隧道 token → 拉起 cloudflared → 验证 https 可达
 * 安全：token 只存在本进程内存里，隧道 token 落到 bin/.cf-tunnel-token（已 gitignore）
 */
const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const crypto = require('crypto');

const API = 'https://api.cloudflare.com/client/v4';
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'bin');
const TOKEN_FILE = path.join(BIN, '.cf-tunnel-token');
const TUNNEL_NAME = process.env.TUNNEL_NAME || 'tank-duel';
const LOCAL_PORT = process.env.PORT || 3000;

const CF_TOKEN = (process.env.CF_TOKEN || '').trim();
if (!CF_TOKEN) {
  console.log(`
需要一个 Cloudflare API 令牌，取法（约 1 分钟，界面右上角可切成「简体中文」）：

  1) 打开 https://dash.cloudflare.com/profile/api-tokens（我的个人资料 → API 令牌）
  2) 点「创建令牌 / Create Token」→ 拉到最下面选「创建自定义令牌 / Create Custom Token」
  3) 【权限 Permissions】加两条，别多给：
        账户 Account   →  Cloudflare Tunnel  →  编辑 Edit
        区域 Zone      →  DNS               →  编辑 Edit
     也可以直接选现成模板「编辑 Cloudflare Tunnel / Edit Cloudflare Tunnel」
  4) 【账户资源 Account Resources】选「包括 Include」→ 你的账号
  5) 【区域资源 Zone Resources】选「包括 Include」→ 所有区域 All zones（或只选要用的域名）
  6) 点「继续以显示摘要 / Continue to summary」→「创建令牌 / Create Token」
  7) 复制那串字符（只显示一次，关掉就看不到了）

然后在 PowerShell 里：
  $env:CF_TOKEN = "粘贴令牌"
  $env:HOSTNAME = "game.你的域名.com"     # 想用哪个子域名，可省略
  node deploy/cf-setup.js
`);
  process.exit(1);
}

function api(method, url, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(API + url);
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        hostname: u.hostname,
        path: u.pathname + u.search,
        headers: Object.assign(
          { Authorization: 'Bearer ' + CF_TOKEN, 'Content-Type': 'application/json' },
          data ? { 'Content-Length': Buffer.byteLength(data) } : {}
        ),
      },
      (res) => {
        let buf = '';
        res.on('data', (d) => (buf += d));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(buf); } catch (e) { /* ignore */ }
          if (!json) return reject(new Error(`HTTP ${res.statusCode} 非 JSON 响应: ${buf.slice(0, 200)}`));
          if (json.success === false) {
            const msg = (json.errors || []).map((e) => `${e.code} ${e.message}`).join('; ') || `HTTP ${res.statusCode}`;
            return reject(new Error(msg));
          }
          resolve(json.result);
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  // 1) 校验 token
  const verify = await api('GET', '/user/tokens/verify');
  console.log('✅ token 有效，状态：' + verify.status);

  // 2) 账号
  let accountId = process.env.CF_ACCOUNT;
  let accountName = '';
  if (!accountId) {
    const accounts = await api('GET', '/accounts?per_page=50');
    if (!accounts.length) throw new Error('这个 token 看不到任何账号，检查 Account Resources 权限');
    accountId = accounts[0].id;
    accountName = accounts[0].name;
  }
  console.log('✅ 账号：' + (accountName || accountId));

  // 3) 域名
  const zones = await api('GET', '/zones?per_page=50');
  if (!zones.length) {
    console.log(`
⚠️  这个 token 下没有可用的域名（Zone）。

固定域名需要：一个已经「添加站点」到 Cloudflare 的域名（NS 已指向 Cloudflare）。
  · 有域名 → Cloudflare 控制台 → Add a site → 改 NS → 等生效，再回来跑这个脚本
  · 没域名 → 去 https://dash.cloudflare.com/ 的 Domain Registration 买一个（最便宜 ~$10/年）
            或者先用临时隧道：node tunnel.js（链接每次重启会变）
`);
    process.exit(2);
  }
  let zone = zones[0];
  const wantHost = (process.env.HOSTNAME || '').trim().toLowerCase();
  if (wantHost) {
    const z = zones.find((x) => wantHost === x.name || wantHost.endsWith('.' + x.name));
    if (!z) throw new Error(`域名 ${wantHost} 不在这几个 zone 里：${zones.map((x) => x.name).join(', ')}`);
    zone = z;
  }
  const hostname = wantHost || ('tank-duel.' + zone.name);
  console.log('✅ 域名：' + zone.name + ' → 将使用 ' + hostname);

  // 4) 复用或新建隧道
  let tunnel = null;
  const list = await api('GET', `/accounts/${accountId}/cfd_tunnel?name=${encodeURIComponent(TUNNEL_NAME)}&is_deleted=false`);
  if (list && list.length) {
    tunnel = list[0];
    console.log('✅ 复用已有隧道：' + tunnel.name + ' (' + tunnel.id + ')');
  } else {
    const secret = crypto.randomBytes(32).toString('base64');
    tunnel = await api('POST', `/accounts/${accountId}/cfd_tunnel`, {
      name: TUNNEL_NAME,
      tunnel_secret: secret,
      config_src: 'cloudflare',
    });
    console.log('✅ 新建隧道：' + tunnel.name + ' (' + tunnel.id + ')');
  }

  // 5) 写入 ingress 配置（远程管理）
  await api('PUT', `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
    config: {
      ingress: [
        { hostname, service: `http://127.0.0.1:${LOCAL_PORT}` },
        { service: 'http_status:404' },
      ],
      warp_routing: { enabled: false },
    },
  });
  console.log('✅ ingress 已写入：' + hostname + ' → http://127.0.0.1:' + LOCAL_PORT);

  // 6) DNS CNAME
  const target = tunnel.id + '.cfargotunnel.com';
  const existing = await api('GET', `/zones/${zone.id}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`);
  if (existing && existing.length) {
    await api('PUT', `/zones/${zone.id}/dns_records/${existing[0].id}`, {
      type: 'CNAME', name: hostname, content: target, proxied: true, ttl: 1, comment: 'tank-duel',
    });
    console.log('✅ DNS 记录已更新：' + hostname + ' → ' + target);
  } else {
    await api('POST', `/zones/${zone.id}/dns_records`, {
      type: 'CNAME', name: hostname, content: target, proxied: true, ttl: 1, comment: 'tank-duel',
    });
    console.log('✅ DNS 记录已创建：' + hostname + ' → ' + target);
  }

  // 7) 取隧道 token 并落盘
  const tok = await api('GET', `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/token`);
  fs.mkdirSync(BIN, { recursive: true });
  fs.writeFileSync(TOKEN_FILE, tok, 'utf8');
  console.log('✅ 隧道 token 已保存：bin/.cf-tunnel-token');

  // 8) 拉起 cloudflared
  const exe = path.join(BIN, process.platform === 'win32' ? 'cloudflared-windows-amd64.exe' : 'cloudflared');
  if (!fs.existsSync(exe)) {
    throw new Error('缺少 cloudflared，先跑一次 `node tunnel.js` 让它自动下载，或者手动放到 bin/');
  }
  const child = spawn(exe, ['tunnel', '--no-autoupdate', 'run', '--token', tok], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let connected = false;
  const onData = (d) => {
    const s = d.toString();
    if (/Registered tunnel connection|Connection .* registered/i.test(s)) connected = true;
    if (/ERR|error/i.test(s)) process.stdout.write('   [cloudflared] ' + s.trim() + '\n');
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => { console.log('⚠️  cloudflared 退出，code=' + code); process.exit(3); });

  // 9) 等连接就绪 + 验证 https
  const started = Date.now();
  while (Date.now() - started < 40000) {
    await new Promise((r) => setTimeout(r, 1500));
    if (connected) break;
  }
  if (!connected) console.log('   （没抓到 "Registered tunnel connection"，继续验证 https）');
  for (let i = 0; i < 12; i++) {
    try {
      const r = await fetch('https://' + hostname + '/healthz', { signal: AbortSignal.timeout(8000) });
      const body = (await r.text()).trim();
      if (r.status === 200 && /^ok/.test(body)) {
        console.log(`
╔════════════════════════════════════════════════════════════╗
║  部署完成，固定链接（发给微信好友就行）：
║
║  https://${hostname}
║
║  服务端：http://127.0.0.1:${LOCAL_PORT}（本机）
║  隧道  ：${tunnel.name} (${tunnel.id})
║  开机自启：见 deploy/ 里的 systemd / NSSM 说明
╚════════════════════════════════════════════════════════════╝
`);
        process.exit(0);
      }
    } catch (e) {
      if (i === 11) console.log('   验证失败：' + e.message);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  console.log('⚠️  https 暂时还没通，常见原因：DNS 刚建好要等 1~2 分钟；或域名 NS 还没指向 Cloudflare。');
  console.log('    稍后浏览器打开 https://' + hostname + ' 试试。cloudflared 已在后台运行。');
  process.exit(4);
}

main().catch((e) => {
  console.error('❌ ' + e.message);
  process.exit(1);
});
