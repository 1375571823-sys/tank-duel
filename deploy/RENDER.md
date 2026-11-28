# 关机也能玩：Render 免费云（5 分钟，免信用卡）

> 目标：电脑关机后，`https://你的域名` 依然能开局。
> 为什么选 Render：免费套餐就支持 **Node + WebSocket**、免信用卡、可以绑自己的域名（`whiimy.dpdns.org`）。
> 免费版唯二的限制：15 分钟没人访问会休眠（下一位访客等 20~40 秒唤醒），以及每月 750 实例小时（24×31=744，刚好够一直挂着）。

---

## 路线 A：我帮你推代码（你只要给我一个 GitHub token）

1. 打开 <https://github.com/settings/tokens/new>
2. Note 随便填（如 `tank-duel`），Expiration 选 **No expiration**，勾选 **`repo`**（整块勾上即可），拉到底点 **Generate token**
3. 把 `ghp_...` 发给我

我会自动完成：建仓库 → 上传全部文件 → 给你一条 Render 的一键部署链接。你在 Render 上点两下就 Live。

> 想让我连 Render 服务都建好：再给我一个 Render API Key（<https://dashboard.render.com/u/settings#api-keys> → Create API Key），我用 `deploy/render-create.js` 一次建完。

---

## 路线 B：你自己点（不给我任何东西）

### 第 1 步：把代码放到 GitHub（约 2 分钟）

1. 打开 <https://github.com/new>，Repository name 填 `tank-duel`，选 **Public**，点 **Create repository**
2. 页面里点 **uploading an existing file**
3. 把 `tank-duel` 文件夹里的全部内容拖进去（**不要**拖 `bin/`、`*.log`、`bin/.cf-tunnel-token`）
4. 点 **Commit changes**

### 第 2 步：Render 部署（约 2 分钟）

1. 打开 <https://dashboard.render.com/select-repo?type=blueprint>，用 GitHub 登录（不需要信用卡）
2. 授权后选中你刚建的 `tank-duel` 仓库
3. 点 **Apply** —— Render 会自动读仓库里的 `render.yaml`（Node 运行时、免费套餐、新加坡节点、健康检查 `/healthz`）
4. 等 1~2 分钟，状态变 **Live**，你会拿到 `https://tank-duel-xxxx.onrender.com`

打开它，把链接发给微信好友就能玩。

### 第 3 步（可选）：换成自己的域名

1. Render 服务页 → **Settings → Custom Domains → Add Custom Domain**，填 `game.whiimy.dpdns.org`（或直接用 `whiimy.dpdns.org`）
2. 到 Cloudflare DNS 里把那条 CNAME 改成 Render 给的 `xxx.onrender.com`，**先关掉橙色云（DNS only）**，等 Render 显示证书已签发
3. 签发后可以再把橙色云打开

> 注意：把 `whiimy.dpdns.org` 指向 Render 后，原来指向本机隧道的那条 CNAME 就失效了——本机那条隧道可以留着当备用（换个域名如 `local.whiimy.dpdns.org`）。

---

## 保热（可选，让 15 分钟休眠不再发生）

免费额度刚好够 24/7 挂着，所以随便找个免费定时器每 10 分钟打一下就行：

- <https://cron-job.org>（免费）：URL 填 `https://你的地址/healthz`，间隔 10 分钟
- 或 UptimeRobot 免费版：监控类型 HTTP(s)，间隔 5 分钟

`/healthz` 只返回 `ok`，不会创建房间、不占资源。

---

## 手动命令行方式（有 git 的机器）

```bash
cd tank-duel
git init && git add -A
git commit -m "tank duel"
git branch -M main
git remote add origin https://github.com/<你的用户名>/tank-duel.git
git push -u origin main
```

然后回到上面「第 2 步」。

---

## 常见问题

**Q：Render 免费版休眠后，正在对局的人会掉线吗？**
不会。休眠只在「没有任何连接」时发生；只要房间里有人在线，服务就一直醒着。

**Q：会不会超过免费额度？**
免费 web service 有 750 实例小时/月。一个服务一直开着 = 744 小时，刚好在额度内；同时开两个服务就会超。

**Q：能不能用 Dockerfile 而不是 render.yaml？**
可以：New → Web Service → Runtime 选 Docker，Render 会用仓库里的 `Dockerfile`（已 `ENV PORT=8080`）。两种方式任选其一。

**Q：国内访问慢吗？**
Render 新加坡节点到国内一般 60~150ms，比本机 quick tunnel 绕洛杉矶（500ms）快很多，手感会明显更好。
