#!/usr/bin/env node
/**
 * 用 API Token 把本机服务挂到固定域名（不需要浏览器授权）
 *
 * 需要的环境变量：
 *   CF_TOKEN     Cloudflare API Token（需 账户: Cloudflare Tunnel 编辑 + 区域: DNS 编辑）
 *   CF_ACCOUNT   账号 ID
 *   ZONE_ID      域名对应的 Zone ID（32 位十六进制，域名概览页右侧可复制）
 *   HOSTNAME     要挂的域名，例如 tank.dpdns.org
 * 可选：
 *   PORT=3000  TUNNEL_NAME=tank-duel  CF_DRY=1（只打印计划不执行）
 *
 * 用法：
 *   CF_TOKEN=xxx CF_ACCOUNT=355a... ZONE_ID=abc... HOSTNAME=tank.dpdns.org node deploy/cf-dns.js
 */
'use strict';

const https = require('https');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const TOKEN = process.env.CF_TOKEN || '';
const ACC = process.env.CF_ACCOUNT || '355a341819bccc9480bb7257f8c05405';
const ZONE = process.env.ZONE_ID || '';
const HOSTNAME = process.env.HOSTNAME || '';
const PORT = process.env.PORT || '3000';
const TNAME = process.env.TUNNEL_NAME || 'tank-duel';
const DRY = process.env.CF_DRY === '1';

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
const RUN_LOG = path.join(ROOT, 'bin', 'cf-run.log');
const TOK_FILE = path.join(ROOT, 'bin', '.cf-tunnel-token');

function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        hostname: 'api.cloudflare.com',
        path: '/client/v4' + p,
        timeout: 30000,
        headers: Object.assign(
          { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' },
          data ? { 'Content-Length': Buffer.byteLength(data) } : {}
        ),
      },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          let j = null;
          try {
            j = JSON.parse(b);
          } catch (e) {}
          resolve({ status: res.statusCode, body: j, raw: b });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('timeout'));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Cloudflare 这个 token 偶发 401/403（边缘传播抖动），必须重试
async function apiRetry(method, p, body, label) {
  const gaps = [0, 4000, 9000, 15000, 20000, 20000];
  let last = null;
  for (let i = 0; i < gaps.length; i++) {
    if (gaps[i]) {
      process.stdout.write('  …' + label + ' 第 ' + (i + 1) + ' 次重试\n');
      await sleep(gaps[i]);
    }
    try {
      last = await api(method, p, body);
    } catch (e) {
      last = { status: 0, body: null, raw: String(e.message || e) };
    }
    if (last.status >= 200 && last.status < 300) return last;
    const codes = last.body && last.body.errors ? last.body.errors.map((e) => e.code) : [];
    const transient = last.status === 0 || last.status === 401 || last.status === 429 || last.status >= 500 ||
      codes.includes(10000);
    if (!transient) return last;
  }
  return last;
}

function die(msg) {
  console.error('✗ ' + msg);
  process.exit(1);
}

async function main() {
  if (!TOKEN) die('缺 CF_TOKEN');
  if (!ZONE) die('缺 ZONE_ID（域名概览页右侧「Zone ID」复制过来）');
  if (!HOSTNAME) die('缺 HOSTNAME');
  if (!/^[0-9a-f]{32}$/i.test(ZONE)) die('ZONE_ID 格式不对，应该是 32 位十六进制：' + ZONE);
  console.log('目标： https://' + HOSTNAME + '  →  http://127.0.0.1:' + PORT);

  // 1) 找/建隧道
  let tid = null;
  const list = await apiRetry('GET', '/accounts/' + ACC + '/cfd_tunnel?name=' + encodeURIComponent(TNAME) + '&is_deleted=false', null, '查隧道');
  const arr = list.body && list.body.success ? list.body.result : null;
  if (!arr) die('查隧道失败：' + list.status + ' ' + String(list.raw).slice(0, 200));
  if (arr.length) {
    tid = arr[0].id;
    console.log('· 复用隧道 ' + TNAME + ' = ' + tid);
  } else {
    console.log('· 创建隧道 ' + TNAME);
    const mk = await apiRetry(
      'POST',
      '/accounts/' + ACC + '/cfd_tunnel',
      {
        name: TNAME,
        tunnel_secret: require('crypto').randomBytes(32).toString('base64'),
        config_src: 'cloudflare',
      },
      '建隧道'
    );
    if (!(mk.body && mk.body.success)) die('建隧道失败：' + mk.status + ' ' + String(mk.raw).slice(0, 300));
    tid = mk.body.result.id;
    console.log('  隧道 id = ' + tid);
  }
  if (DRY) {
    console.log('(dry run 结束)');
    return;
  }

  // 2) 看现有 DNS 记录，清掉冲突的
  const recs = await apiRetry('GET', '/zones/' + ZONE + '/dns_records?name=' + encodeURIComponent(HOSTNAME), null, '查 DNS');
  if (!(recs.body && recs.body.success)) die('查 DNS 失败（多半是 token 没有该 zone 的 DNS:编辑 权限）：' + recs.status + ' ' + String(recs.raw).slice(0, 300));
  const existing = recs.body.result || [];
  console.log('· 现有记录 ' + existing.length + ' 条：' + (existing.map((r) => r.type).join(',') || '无'));
  const others = existing.filter((r) => r.type !== 'A' && r.type !== 'AAAA' && r.type !== 'CNAME');
  if (others.length) {
    console.log('  ! apex 上还有 ' + others.map((r) => r.type).join(',') + ' 记录，CNAME 会与之冲突，需要先删');
  }
  for (const r of existing) {
    if (r.type === 'A' || r.type === 'AAAA' || r.type === 'CNAME') {
      const del = await apiRetry('DELETE', '/zones/' + ZONE + '/dns_records/' + r.id, null, '删记录');
      console.log('  删除 ' + r.type + ' ' + (r.name || '') + ' → ' + (del.status < 300 ? 'ok' : 'fail ' + del.status));
    }
  }

  // 3) 建 CNAME 指向隧道
  const target = tid + '.cfargotunnel.com';
  const mkRec = await apiRetry(
    'POST',
    '/zones/' + ZONE + '/dns_records',
    { type: 'CNAME', name: HOSTNAME, content: target, proxied: true, ttl: 1, comment: 'tank-duel tunnel' },
    '建 CNAME'
  );
  if (mkRec.body && mkRec.body.success) {
    console.log('· CNAME 已创建：' + HOSTNAME + ' → ' + target);
  } else {
    console.log('! 建 CNAME 失败：' + mkRec.status + ' ' + String(mkRec.raw).slice(0, 300));
  }

  // 4) 写 ingress
  const conf = await apiRetry(
    'PUT',
    '/accounts/' + ACC + '/cfd_tunnel/' + tid + '/configurations',
    {
      config: {
        ingress: [
          // 注意：originRequest.connectTimeout 必须是纳秒整数，写 '30s' 会报 1056 配置错误
          { hostname: HOSTNAME, service: 'http://127.0.0.1:' + PORT },
          { service: 'http_status:404' },
        ],
      },
    },
    '写 ingress'
  );
  if (conf.body && conf.body.success) console.log('· ingress 已写入');
  else console.log('! 写 ingress 失败：' + conf.status + ' ' + String(conf.raw).slice(0, 300));

  // 5) 拿隧道 token
  const tk = await apiRetry('GET', '/accounts/' + ACC + '/cfd_tunnel/' + tid + '/token', null, '取隧道 token');
  let tunnelToken = null;
  if (tk.body && tk.body.success) {
    tunnelToken = typeof tk.body.result === 'string' ? tk.body.result : tk.body.result && tk.body.result.token;
  }
  if (!tunnelToken) die('取隧道 token 失败：' + tk.status + ' ' + String(tk.raw).slice(0, 200));
  fs.mkdirSync(path.dirname(TOK_FILE), { recursive: true });
  fs.writeFileSync(TOK_FILE, tunnelToken, 'utf8');
  console.log('· 隧道 token 已保存（长度 ' + tunnelToken.length + '）');

  // 6) 起隧道（不去杀现有进程：快速隧道可能还在给用户用，两条可以并存）
  await sleep(500);
  fs.mkdirSync(path.dirname(RUN_LOG), { recursive: true });
  const out = fs.openSync(RUN_LOG, 'a');
  const child = spawn(BIN, ['tunnel', '--no-autoupdate', 'run', '--token', tunnelToken], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  console.log('· 隧道进程已启动 pid=' + child.pid + '（日志 bin/cf-run.log）');

  // 7) 验证
  console.log('· 等待生效 …');
  const t0 = Date.now();
  let last = null;
  while (Date.now() - t0 < 120000) {
    await sleep(4000);
    last = await probe();
    if (last.status === 200) {
      console.log('');
      console.log('============================================================');
      console.log('  固定域名已生效：https://' + HOSTNAME);
      console.log('  健康检查：200 ' + String(last.body).trim());
      console.log('============================================================');
      process.exit(0);
    }
    console.log('  …' + last.status + ' ' + String(last.body).slice(0, 40));
  }
  console.log('! 120 秒内没等到 200：' + JSON.stringify(last));
  console.log('  看 bin/cf-run.log；若提示 no ingress rules，说明第 4 步没写成功');
  process.exit(4);
}

function probe() {
  return new Promise((resolve) => {
    const req = https.request(
      { host: HOSTNAME, path: '/healthz', timeout: 10000, headers: { 'User-Agent': 'cfdns-verify' } },
      (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => resolve({ status: res.statusCode, body: b }));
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

main().catch((e) => die(e && e.stack ? e.stack : String(e)));
