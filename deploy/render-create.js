#!/usr/bin/env node
/**
 * 用 Render API 一句话把游戏建成一个免费 web service（不需要点网页）
 *
 * 用法：
 *   RENDER_API_KEY=rnd_xxx REPO_URL=https://github.com/你/tank-duel node deploy/render-create.js
 *   RENDER_API_KEY=rnd_xxx REPO_URL=... SERVICE_NAME=tank-duel REGION=singapore node deploy/render-create.js --dry
 *
 * 前置：仓库里已经有 render.yaml / server.js / public / shared；Render 账号已用 GitHub 登录过。
 * 拿 API Key：https://dashboard.render.com/u/settings#api-keys → Create API Key
 */
'use strict';

const https = require('https');

const KEY = process.env.RENDER_API_KEY || '';
const REPO = process.env.REPO_URL || '';
const NAME = process.env.SERVICE_NAME || 'tank-duel';
const REGION = process.env.REGION || 'singapore';
const BRANCH = process.env.BRANCH || 'main';
const DRY = process.argv.includes('--dry');

function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        hostname: 'api.render.com',
        path: '/v1' + p,
        timeout: 60000,
        headers: Object.assign(
          { Authorization: 'Bearer ' + KEY, Accept: 'application/json' },
          data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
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
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (!KEY) {
    console.error('✗ 缺 RENDER_API_KEY（https://dashboard.render.com/u/settings#api-keys）');
    process.exit(1);
  }
  if (!REPO && !DRY) {
    console.error('✗ 缺 REPO_URL，例如 REPO_URL=https://github.com/you/tank-duel');
    process.exit(1);
  }

  const owners = await api('GET', '/owners?limit=20');
  if (owners.status !== 200) {
    console.error('✗ API Key 无效：' + owners.status + ' ' + String(owners.raw).slice(0, 200));
    process.exit(1);
  }
  const list = (owners.body || []).map((o) => o.owner || o);
  const owner = list.find((o) => o.type === 'user') || list[0];
  if (!owner) {
    console.error('✗ 这个账号下没有 owner，先在 https://dashboard.render.com 里用 GitHub 登录一次');
    process.exit(1);
  }
  console.log('· owner：' + owner.name + '（' + owner.id + '）');

  const payload = {
    type: 'web_service',
    name: NAME,
    ownerId: owner.id,
    repo: REPO,
    branch: BRANCH,
    autoDeploy: 'yes',
    envVars: [{ key: 'NODE_VERSION', value: '20.11.1' }],
    serviceDetails: {
      env: 'node',
      plan: 'free',
      region: REGION,
      healthCheckPath: '/healthz',
      envSpecificDetails: {
        buildCommand: 'echo "no build needed"',
        startCommand: 'node server.js',
      },
    },
  };
  if (DRY) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log('· 创建免费 web service …');
  const mk = await api('POST', '/services', payload);
  if (mk.status !== 201 && mk.status !== 200) {
    console.error('✗ 创建失败：' + mk.status + ' ' + String(mk.raw).slice(0, 400));
    process.exit(1);
  }
  const svc = mk.body.service || mk.body;
  const url = (svc.serviceDetails && svc.serviceDetails.url) || svc.dashboardUrl || '';
  console.log('· 服务已创建：' + (svc.dashboardUrl || svc.id));
  console.log('· 正在等首次部署 build → live（通常 60~150 秒）…');

  let host = '';
  for (let i = 0; i < 40; i++) {
    await sleep(6000);
    const st = await api('GET', '/services/' + svc.id);
    if (st.status !== 200) continue;
    const s = st.body.service || st.body;
    const sd = s.serviceDetails || {};
    host = sd.url || host;
    const dp = await api('GET', '/services/' + svc.id + '/deploys?limit=1');
    const d0 = dp.body && dp.body[0] && dp.body[0].deploy;
    const status = d0 ? d0.status : '?';
    process.stdout.write('  [' + (i + 1) + '] deploy=' + status + (host ? ' url=' + host : '') + '\n');
    if (status === 'live') break;
    if (status === 'build_failed' || status === 'canceled') {
      console.error('✗ 部署失败，去 ' + (svc.dashboardUrl || '') + ' 看日志');
      process.exit(1);
    }
  }

  console.log('\n完成 ✅');
  console.log('  地址：' + (host || '（去 dashboard 看）'));
  console.log('  微信里直接发：' + (host || ''));
  console.log('\n可选：绑自己的域名');
  console.log('  Render → 该服务 → Settings → Custom Domains → 添加 game.whiimy.dpdns.org');
  console.log('  然后 Cloudflare DNS 把 CNAME 改到上面那个 xxx.onrender.com（先关橙色云等证书签发）');
})();
