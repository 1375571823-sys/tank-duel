#!/usr/bin/env node
/**
 * 把项目推到 GitHub（只用 HTTPS API，不需要装 git）
 *
 * 用法：
 *   GH_TOKEN=ghp_xxx node deploy/push-github.js [--dry] [--private]
 *   GH_TOKEN=ghp_xxx REPO_NAME=tank-duel node deploy/push-github.js
 *
 * 需要 token 的最小权限：classic → repo；fine-grained → Repository permissions:
 *   Contents = Read and write，Administration = Read and write（建库用）
 */
'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const REPO = process.env.REPO_NAME || 'tank-duel';
const PRIVATE = process.argv.includes('--private');
const DRY = process.argv.includes('--dry');
const DESC = '坦克对决 · 双人实时联机小游戏（8 张地图 + 每轮升级），零依赖 Node 服务端';

// 不传的东西
const SKIP_DIRS = new Set(['bin', 'node_modules', '.git', '.github']);
const SKIP_EXT = new Set(['.log']);
const SKIP_FILES = new Set(['.cf-tunnel-token', '.DS_Store', 'Thumbs.db']);

function walk(dir, base) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    if (SKIP_FILES.has(name)) continue;
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      out.push(...walk(full, rel));
    } else {
      if (SKIP_EXT.has(path.extname(name).toLowerCase())) continue;
      out.push({ rel, full, size: st.size });
    }
  }
  return out;
}

function api(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      {
        method,
        hostname: 'api.github.com',
        path: p,
        timeout: 60000,
        headers: Object.assign(
          {
            Authorization: 'Bearer ' + TOKEN,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'tank-duel-deploy',
            'X-GitHub-Api-Version': '2022-11-28',
          },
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

(async () => {
  const files = walk(ROOT, '');
  const total = files.reduce((s, f) => s + f.size, 0);
  console.log('待推送 ' + files.length + ' 个文件，共 ' + (total / 1024 / 1024).toFixed(2) + ' MB');
  for (const f of files) console.log('  ' + f.rel + '  ' + (f.size / 1024).toFixed(1) + ' KB');
  if (DRY) {
    console.log('\n(dry run，未上传)');
    return;
  }
  if (!TOKEN) {
    console.error('\n✗ 缺 GH_TOKEN');
    process.exit(1);
  }

  const me = await api('GET', '/user');
  if (me.status !== 200) {
    console.error('✗ token 无效：' + me.status + ' ' + String(me.raw).slice(0, 200));
    process.exit(1);
  }
  const owner = me.body.login;
  console.log('\n登录身份：' + owner);

  let repoUrl = 'https://github.com/' + owner + '/' + REPO;
  const exist = await api('GET', '/repos/' + owner + '/' + REPO);
  if (exist.status === 200) {
    console.log('· 仓库已存在，直接覆盖文件：' + repoUrl);
  } else {
    const mk = await api('POST', '/user/repos', {
      name: REPO,
      description: DESC,
      private: PRIVATE,
      auto_init: false,
      has_issues: true,
    });
    if (mk.status !== 201) {
      console.error('✗ 建仓库失败：' + mk.status + ' ' + String(mk.raw).slice(0, 300));
      process.exit(1);
    }
    repoUrl = mk.body.html_url;
    console.log('· 仓库已创建：' + repoUrl);
  }

  let ok = 0;
  let fail = 0;
  for (const f of files) {
    const content = fs.readFileSync(f.full).toString('base64');
    const putPath = '/repos/' + owner + '/' + REPO + '/contents/' + encodeURI(f.rel);
    let r = await api('PUT', putPath, { message: 'add ' + f.rel, content, branch: 'main' });
    if (r.status === 422 || r.status === 409) {
      // 已存在 → 取 sha 再更新
      const cur = await api('GET', putPath + '?ref=main');
      if (cur.status === 200 && cur.body && cur.body.sha) {
        r = await api('PUT', putPath, {
          message: 'update ' + f.rel,
          content,
          sha: cur.body.sha,
          branch: 'main',
        });
      }
    }
    if (r.status === 200 || r.status === 201) {
      ok++;
      process.stdout.write('  ✓ ' + f.rel + '\n');
    } else {
      fail++;
      process.stdout.write('  ✗ ' + f.rel + ' → ' + r.status + ' ' + String(r.raw).slice(0, 160) + '\n');
    }
  }

  console.log('\n完成：成功 ' + ok + '，失败 ' + fail);
  console.log('仓库地址：' + repoUrl);
  console.log('\n下一步（Render，免费、免信用卡）：');
  console.log('  1) 打开 https://dashboard.render.com/select-repo?type=blueprint');
  console.log('  2) 选 ' + owner + '/' + REPO + ' → Apply（会自动读仓库里的 render.yaml）');
  console.log('  3) 等到 Live，拿到 https://' + REPO + '.onrender.com');
})();
