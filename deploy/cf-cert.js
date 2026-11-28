#!/usr/bin/env node
/**
 * 固定域名一键部署（走浏览器授权，不用 API Token）
 *
 * 流程：
 *   1) cloudflared tunnel login  → 打印授权链接（会自动弹浏览器），等 cert.pem
 *   2) tunnel create <名字>      → 本地管理模式的隧道
 *   3) 写 ~/.cloudflared/config.yml（ingress 指向本机 PORT）
 *   4) tunnel route dns --overwrite-dns <名字> <域名>
 *   5) 后台 tunnel run <名字>     → 轮询 https://<域名>/healthz
 *
 * 用法：
 *   PORT=3000 HOSTNAME=tank.dpdns.org TUNNEL_NAME=tankduel node deploy/cf-cert.js
 */
'use strict';

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(
  ROOT,
  'bin',
  process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'
);
const PORT = process.env.PORT || '3000';
const HOSTNAME = process.env.HOSTNAME || '';
const TUNNEL = process.env.TUNNEL_NAME || 'tankduel';
const CERT_WAIT = Number(process.env.CERT_WAIT || 240000);

const CFDIR = path.join(os.homedir(), '.cloudflared');
const CERT = path.join(CFDIR, 'cert.pem');
const CONFIG = path.join(CFDIR, 'config.yml');
const LOGIN_LOG = path.join(ROOT, 'bin', 'cf-login.log');
const RUN_LOG = path.join(ROOT, 'bin', 'cf-run.log');

function say(msg) {
  console.log(msg);
}

function die(msg, code) {
  console.error('✗ ' + msg);
  process.exit(code || 1);
}

function cf(args, opts) {
  const o = opts || {};
  return execFileSync(BIN, args, {
    encoding: 'utf8',
    stdio: o.stdio || 'pipe',
    timeout: o.timeout || 180000,
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitCert() {
  const started = Date.now();
  while (Date.now() - started < CERT_WAIT) {
    if (fs.existsSync(CERT) && fs.statSync(CERT).size > 0) {
      await sleep(400);
      return true;
    }
    await sleep(1000);
  }
  return false;
}

function startLogin() {
  fs.mkdirSync(path.dirname(LOGIN_LOG), { recursive: true });
  const out = fs.createWriteStream(LOGIN_LOG, { flags: 'w' });
  const child = spawn(BIN, ['tunnel', 'login'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buf = '';
  let shownUrl = false;
  const onData = (d) => {
    out.write(d);
    buf += d.toString();
    const m = buf.match(/https:\/\/dash\.cloudflare\.com\/argotunnel\S+/);
    if (m && !shownUrl) {
      shownUrl = true;
      say('');
      say('============================================================');
      say('  需要在浏览器里点一下「Authorize」（只点一次，长期有效）');
      say('============================================================');
      say('  授权链接：');
      say('  ' + m[0]);
      say('');
      say('  打开后：勾选域名 → 点 Authorize / 授权');
      say('============================================================');
      say('');
      try {
        const open =
          process.platform === 'win32'
            ? spawn('cmd', ['/c', 'start', '', m[0]], { detached: true, stdio: 'ignore' })
            : spawn('open', [m[0]], { detached: true, stdio: 'ignore' });
        open.unref();
        say('（已尝试自动打开浏览器）');
      } catch (e) {
        say('（自动打开失败，请手动复制上面的链接）');
      }
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => {
    out.end();
    if (code !== 0 && !fs.existsSync(CERT)) say('login 退出码 ' + code);
  });
  return child;
}

function listTunnels() {
  try {
    const raw = cf(['tunnel', 'list', '--output', 'json']);
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function ensureTunnel() {
  const list = listTunnels().filter((t) => t.name === TUNNEL);
  if (list.length) {
    say('· 复用已有隧道 ' + TUNNEL + ' (' + list[0].id + ')');
    return list[0];
  }
  say('· 创建隧道 ' + TUNNEL + ' …');
  const out = cf(['tunnel', 'create', TUNNEL]);
  const m = out.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  if (!m) die('创建隧道失败，无法解析 UUID：\n' + out);
  say('  隧道 id = ' + m[1]);
  return { id: m[1], name: TUNNEL };
}

function writeConfig() {
  const credFile = path.join(CFDIR, TUNNEL === 'tankduel' ? '' : '');
  // credentials 文件名是隧道 UUID.json，直接从目录里挑最新的那个
  const creds = fs
    .readdirSync(CFDIR)
    .filter((f) => /^[0-9a-f-]{36}\.json$/i.test(f))
    .map((f) => ({
      f,
      t: fs.statSync(path.join(CFDIR, f)).mtimeMs,
    }))
    .sort((a, b) => b.t - a.t);
  if (!creds.length) die('找不到隧道凭据 json（~/.cloudflared/<uuid>.json）');
  const credPath = path.join(CFDIR, creds[0].f);
  const body = [
    '# 由 deploy/cf-cert.js 生成',
    'tunnel: ' + TUNNEL,
    'credentials-file: ' + credPath.replace(/\\/g, '/'),
    '',
    'ingress:',
    '  - hostname: ' + HOSTNAME,
    '    service: http://127.0.0.1:' + PORT,
    '    originRequest:',
    '      connectTimeout: 30s',
    '      noTLSVerify: true',
    '  - service: http_status:404',
    '',
  ].join('\n');
  fs.writeFileSync(CONFIG, body, 'utf8');
  say('· 已写配置 ' + CONFIG);
  return credPath;
}

function routeDns() {
  const tries = [
    ['tunnel', 'route', 'dns', '--overwrite-dns', TUNNEL, HOSTNAME],
    ['tunnel', 'route', 'dns', TUNNEL, HOSTNAME],
  ];
  for (const args of tries) {
    try {
      const out = cf(args);
      say('· DNS 路由：' + String(out).trim().split('\n').slice(-1)[0]);
      return true;
    } catch (e) {
      const msg = ((e.stderr || '') + (e.stdout || '') + (e.message || '')).trim();
      say('  (route dns 失败: ' + msg.split('\n').slice(0, 3).join(' | ') + ')');
    }
  }
  return false;
}

function startRun() {
  fs.mkdirSync(path.dirname(RUN_LOG), { recursive: true });
  const out = fs.openSync(RUN_LOG, 'a');
  const child = spawn(BIN, ['tunnel', '--no-autoupdate', 'run', TUNNEL], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  say('· 隧道进程已启动 pid=' + child.pid + '（日志 bin/cf-run.log）');
}

function probeHealth() {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: HOSTNAME,
        path: '/healthz',
        method: 'GET',
        timeout: 8000,
        headers: { 'User-Agent': 'cf-cert-verify' },
      },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, body: b.slice(0, 60) }));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ status: 0, body: 'timeout' });
    });
    req.on('error', (e) => resolve({ status: 0, body: e.code || e.message }));
    req.end();
  });
}

(async () => {
  if (!HOSTNAME) die('缺少环境变量 HOSTNAME（例如 HOSTNAME=tank.dpdns.org）');
  if (!fs.existsSync(BIN)) die('找不到 cloudflared：' + BIN + '（先跑一次 node tunnel.js 下载）');
  say('目标： https://' + HOSTNAME + '  →  http://127.0.0.1:' + PORT);

  if (!fs.existsSync(CERT)) {
    say('· 还没有授权证书，启动 browser 登录 …');
    const child = startLogin();
    const ok = await waitCert();
    if (!ok) {
      try {
        child.kill();
      } catch (e) {}
      die('等待授权超时。请重新运行本脚本，或手动把上面的链接在浏览器打开并点 Authorize。', 3);
    }
    say('· 授权成功，cert.pem 已就位');
  } else {
    say('· 已存在 cert.pem，跳过授权');
  }

  ensureTunnel();
  writeConfig();
  const dnsOk = routeDns();
  startRun();
  if (!dnsOk) say('! DNS 路由没成功，可能 apex 已有 A 记录：请到 Cloudflare DNS 页把它删掉后重跑。');

  say('· 等待隧道生效 …');
  let last = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 90000) {
    const r = await probeHealth();
    last = r;
    if (r.status === 200) {
      say('');
      say('============================================================');
      say('  固定域名已生效：https://' + HOSTNAME);
      say('  健康检查：200 ' + r.body.trim());
      say('============================================================');
      process.exit(0);
    }
    await sleep(3000);
  }
  say('! 90 秒内没等到 200，最后一次：' + JSON.stringify(last));
  say('  排查：bin/cf-run.log、Cloudflare DNS 页是否已有 ' + HOSTNAME + ' 的 CNAME');
  process.exit(4);
})();
