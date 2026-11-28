/**
 * 公网分享：把游戏服务器临时暴露到公网，生成一个 https 链接，直接发微信就能玩
 *
 *   node tunnel.js                 # 默认转发 http://127.0.0.1:3000
 *   PORT=3100 node tunnel.js       # 指定本地端口
 *
 * 原理：自动下载 Cloudflare 官方单文件程序 cloudflared，跑一条 "quick tunnel"。
 *   - 不需要注册账号、不需要域名
 *   - 链接形如 https://xxx-yyy-zzz.trycloudflare.com，自动支持 https + wss
 *   - 关闭窗口链接即失效；想长期在线请部署到 Render/Railway/Fly（见 README）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');

const PORT = process.env.PORT || 3000;
const LOCAL = 'http://127.0.0.1:' + PORT;
const BIN_DIR = path.join(__dirname, 'bin');
const IS_WIN = process.platform === 'win32';
const BIN = path.join(BIN_DIR, IS_WIN ? 'cloudflared.exe' : 'cloudflared');

function say(...a) { console.log(...a); }

function downloadUrl() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  if (IS_WIN) return 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-' + arch + '.exe';
  if (process.platform === 'darwin') return 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-darwin-' + arch + '.tgz';
  return 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-' + arch;
}

function fetchTo(url, dest, hops) {
  hops = hops || 0;
  if (hops > 6) return Promise.reject(new Error('重定向次数过多'));
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'user-agent': 'tank-duel-tunnel' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = res.headers.location.startsWith('http')
          ? res.headers.location
          : new URL(res.headers.location, url).href;
        return resolve(fetchTo(next, dest, hops + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('下载失败 HTTP ' + res.statusCode));
      }
      const total = Number(res.headers['content-length'] || 0);
      let got = 0, lastPct = -1;
      const out = fs.createWriteStream(dest);
      res.on('data', (c) => {
        got += c.length;
        if (total) {
          const pct = Math.floor((got / total) * 100);
          if (pct >= lastPct + 10) { lastPct = pct; process.stdout.write('\r  下载中 ' + pct + '%  '); }
        }
      });
      res.pipe(out);
      out.on('finish', () => { process.stdout.write('\r  下载完成      \n'); out.close(() => resolve(dest)); });
      out.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(60000, () => { req.destroy(new Error('下载超时')); });
  });
}

async function ensureBinary() {
  if (fs.existsSync(BIN) && fs.statSync(BIN).size > 1024 * 1024) return BIN;
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const url = downloadUrl();
  say('  未检测到 cloudflared，正在下载（约 20~40MB，只需一次）…');
  say('  来源: ' + url);
  const tmp = BIN + '.tmp';
  await fetchTo(url, tmp);
  if (url.endsWith('.tgz')) {
    // macOS 的发行包是压缩包，解出来
    spawn('tar', ['-xzf', tmp, '-C', BIN_DIR], { stdio: 'inherit' }).on('exit', () => {
      try { fs.unlinkSync(tmp); } catch (e) {}
    });
    await new Promise((r) => setTimeout(r, 1500));
  } else {
    fs.renameSync(tmp, BIN);
  }
  if (!IS_WIN) { try { fs.chmodSync(BIN, 0o755); } catch (e) {} }
  return BIN;
}

function banner(url) {
  const line = '═'.repeat(52);
  say('\n╔' + line + '╗');
  say('║  公网链接已就绪，复制下面这一行发给微信好友：');
  say('║');
  say('║  ' + url);
  say('║');
  say('║  好友点开 → 输入昵称 → 直接进房间开打');
  say('╚' + line + '╝\n');
}

(async function main() {
  let bin;
  try {
    bin = await ensureBinary();
  } catch (e) {
    console.error('\n  下载 cloudflared 失败: ' + e.message);
    console.error('  手动下载后放到: ' + BIN);
    console.error('  地址: ' + downloadUrl() + '\n');
    process.exit(1);
  }

  say('  正在建立隧道 → ' + LOCAL + ' …（首次握手约 3~10 秒）');
  const args = ['tunnel', '--url', LOCAL, '--no-autoupdate'];
  const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  let found = false;
  const onData = (buf) => {
    const text = buf.toString();
    process.stdout.write(text);
    const m = text.match(/https:\/\/[-\w.]+\.trycloudflare\.com/);
    if (m && !found) {
      found = true;
      banner(m[0]);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => {
    say('\n  隧道已退出（code=' + code + '）。重新运行: node tunnel.js');
    process.exit(0);
  });
  process.on('SIGINT', () => { child.kill('SIGTERM'); process.exit(0); });

  setTimeout(() => {
    if (!found) say('\n  还没拿到公网地址，可能是网络被拦；稍等或重跑 node tunnel.js\n');
  }, 30000);
})();
