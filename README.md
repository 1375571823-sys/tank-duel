# 坦克对决 · 发个链接就能开黑

双人实时联机小游戏。**把一条网址发给微信好友，他点开就能和你打** —— 不用下载 App、不用注册、不用扫码。

- 服务端权威模拟 + 客户端预测，手机上也不飘
- 零第三方依赖，任何装了 Node 的机器上 `node server.js` 就能跑
- 手机触屏摇杆 / 电脑键鼠都支持
- **8 张地图轮换 + 每赢一张地图抽一个升级**（连发、弹墙分裂、穿墙、加血、护盾…）
- 自带电脑 AI，一个人也能练手

> **现在就玩：<https://whiimy.dpdns.org>** —— 固定域名已经挂好，直接把这条发微信就行。

![主界面](shots/menu-1.png)

<p align="center">
  <img src="shots/wait-2.png" width="46%" alt="等待好友进房" />
  <img src="shots/bot-2.png" width="46%" alt="对局画面" />
</p>

<p align="center">
  <img src="shots/draft-1.png" width="46%" alt="赢下地图后抽升级" />
  <img src="shots/draft-2.png" width="46%" alt="换到下一张地图" />
</p>

---

## 一、最快开法：一条命令拿到公网链接（推荐）

```bash
node server.js      # 窗口 1：起游戏服务（默认 http://localhost:3000）
node tunnel.js      # 窗口 2：把本地服务挂到公网
```

Windows 上还有个一键脚本（自动判断服务/隧道是否已在跑，不会重复启动）：

```powershell
./start.ps1
```

`tunnel.js` 会自动下载 Cloudflare 官方的 `cloudflared`（单文件、不需要账号），跑完会打印：

```
╔════════════════════════════════════════════════════════════╗
║  公网链接已就绪，复制下面这一行发给微信好友：
║
║  https://xxx-yyy-zzz.trycloudflare.com
║
║  好友点开 → 输入昵称 → 直接进房间开打
╚════════════════════════════════════════════════════════════╝
```

**这条以 `https` 开头的链接就是可以直接发微信的那条**（HTTPS 下游戏会自动用 wss 加密通道，微信内置浏览器也能跑）。

> 注意：quick tunnel 是临时的，关掉窗口链接就失效；每次重启地址都会变。要长期在线看第二节。

### 在微信里怎么发

1. 手机或电脑上打开这条链接 → 输入昵称 → 点 **创建房间**
2. 页面会显示 **房间号** 和 **邀请链接**，点 **复制邀请链接**
3. 在微信聊天框里粘贴发送（或点右上角 `···` → 发送给朋友）
4. 好友点开链接，房间号已经自动填好，点 **加入** 就能开打

---

## 二、长期在线：固定域名部署

quick tunnel 每次重启都换地址，只适合临时开黑。要**长期挂在同一个域名下**，选下面任意一种——项目零依赖、无构建，任何支持 Node 20+ 的平台都能直接跑。

### 这套已经部署好了（本机 + Cloudflare 隧道）

| 项 | 值 |
| --- | --- |
| 公网地址 | `https://whiimy.dpdns.org` |
| 隧道名 / id | `tank-duel` / `2125d106-58c1-4ff0-993f-2425eb6c366f` |
| Zone ID | `3d26cdd30de6315abf1baf6aa6804a0c`（区域 `whiimy.dpdns.org`） |
| 隧道 token | `bin/.cf-tunnel-token`（已 gitignore，`start.ps1` 用它起隧道） |
| ingress | `whiimy.dpdns.org` → `http://127.0.0.1:3000`，兜底 `http_status:404` |
| DNS | apex CNAME → `2125d106-….cfargotunnel.com`（代理开启，橙云） |

日常只要跑 `./start.ps1`：它会检查服务端和隧道，缺哪个补哪个，最后打印 `https://whiimy.dpdns.org` 是否可达。

要重新配一遍（换了机器/换域名/隧道被删）：

```powershell
$env:CF_TOKEN  = "新的 API 令牌"          # 账户·Cloudflare Tunnel 编辑 + 区域·DNS 编辑 + 区域·区域 读取，有效期选无期限
$env:CF_ACCOUNT = "355a341819bccc9480bb7257f8c05405"
$env:ZONE_ID   = "3d26cdd30de6315abf1baf6aa6804a0c"
$env:HOSTNAME  = "whiimy.dpdns.org"
node deploy/cf-dns.js
```

它会：找到/创建隧道 → 删掉 apex 上冲突的 A/AAAA/CNAME → 建 CNAME 指向隧道 → 写 ingress → 取隧道 token 存盘 → 后台起 `cloudflared tunnel run --token` → 轮询 `/healthz` 到 200。

> 踩过的坑：① `originRequest.connectTimeout` 必须是纳秒整数，写 `"30s"` 会 400/1056；② 这个 token 偶发 401 `code 10000`，脚本里已做 6 次退避重试，别看到一次 401 就以为权限不够；③ `cloudflared tunnel login`（浏览器授权）在部分网络下走不通——`login.cloudflareaccess.org` 能建 TCP 但 TLS 会卡死，证书永远拿不到，那就只能走上面的 API 方式。

### 方案 A：自己有台服务器（最稳，延迟最低）

```bash
# 1) 上传项目（或 git clone），装 Node 20+
cd /opt/tank-duel && node server.js      # 先手动跑一下，确认 3000 端口能开

# 2) 交给 systemd 托管，开机自启、崩了自动拉起
sudo cp deploy/tank-duel.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now tank-duel

# 3) 域名 + 自动 HTTPS（二选一）
#    Caddy：把 deploy/Caddyfile 里的域名改成你的，放到 /etc/caddy/Caddyfile，reload
#    Nginx：参考 deploy/nginx.conf.sample（关键是转发 Upgrade / Connection 头）
```

DNS 把 `game.example.com` 指到这台机器的 IP，等证书签好，`https://game.example.com` 就是永久可以发微信的链接。

> 想要低延迟：服务器放在**国内或香港**，好友和你都在附近，RTT 通常 20~60ms；放在欧美会明显拖影（游戏里的 ms 数字就是 RTT）。

### 方案 B：没有公网 IP / 在 NAT 后面（Cloudflare 固定域名隧道）

**前置：先有一个域名（免费二级域名也行）**

没有任何域名的话，用 DigitalPlat 的免费公共域名（`.dpdns.org` 是 PSL 成员，Cloudflare 认它）：

1. 注册 <https://dash.domain.digitalplat.org/auth/register>（用户名 + 随机英文姓名 + 邮箱 + 地址，**地址必须带 2 个英文逗号**，例如 `123 Main St, San Francisco, CA`）
2. 收邮件点激活 → 首次登录会要求 **GitHub 授权**，点 Authorize 秒过
3. 进 <https://dash.domain.digitalplat.org/panel/main?page=%2Fpanel%2Fregister>，输入名字（如 `tankduel`）→ 选 `.dpdns.org` → Check → **NS 先随便填两个**（后面改）→ Register
4. 到 Cloudflare「添加站点」填 `tankduel.dpdns.org` → Free 计划 → 它会给你两条 NS（形如 `ada.ns.cloudflare.com`、`bob.ns.cloudflare.com`）
5. 回 DigitalPlat 把这个域名的 NS 改成那两条 → 等 3 分钟~几小时，Cloudflare 显示 **Active**

> 免费额度 365 天，到期前 180 天内要手动点一次续期，别忘了。

域名 Active 之后，接下来说的自动/手动两种方式都能用。

**方式一：全自动（一次跑通，不用在浏览器里点一堆 confirm）**

前提：有一个已经「添加站点」到 Cloudflare 的域名（NS 指向 Cloudflare），以及一个 API 令牌。

令牌怎么取（界面右上角可切成「简体中文」）：

1. 打开 <https://dash.cloudflare.com/profile/api-tokens>（我的个人资料 → API 令牌）
2. 「创建令牌 → 创建自定义令牌」（或直接用模板「编辑 Cloudflare Tunnel」）
3. 权限加三条，别多给：
   - `账户 Account` → `Cloudflare Tunnel` → **编辑 Edit**
   - `区域 Zone` → `DNS` → **编辑 Edit**
   - `区域 Zone` → `区域 Zone` → **读取 Read**（拿 Zone ID；不想给也行，从域名概览页右侧手动复制）
4. 账户资源 → 包括 → 你的账号
5. 区域资源 → 包括 → 所有区域（或只选要用的域名）
6. 有效期选 **无期限**（选了期限，到期后所有脚本会突然 401 `Invalid API Token`）
7. 「继续以显示摘要」→「创建令牌」→ 复制那串字符（只显示一次）

然后（推荐 `cf-dns.js`：不需要能列 zone，只要知道 Zone ID）：

```powershell
$env:CF_TOKEN  = "粘贴令牌"
$env:CF_ACCOUNT = "你的账号 ID"
$env:ZONE_ID   = "域名概览页右侧的 Zone ID（32 位十六进制）"
$env:HOSTNAME  = "game.你的域名.com"
node deploy/cf-dns.js
```

脚本会自动建隧道 → 删冲突记录 → 建 CNAME → 写 ingress → 拉起 cloudflared → 轮询 `https://game.你的域名.com/healthz`，通了就把最终链接打出来。隧道 token 存在 `bin/.cf-tunnel-token`（已 gitignore），之后 `start.ps1` 直接复用它。

`deploy/cf-setup.js` 是另一种实现（会自己列 zone 拿 id，要求令牌额外有 Zone:Read），效果一样，二选一即可。

**方式二：手动（浏览器交互登录）**

```bash
cloudflared tunnel login
cloudflared tunnel create tank-duel
cloudflared tunnel route dns tank-duel game.example.com
sudo cp deploy/cloudflared-config.yml /etc/cloudflared/config.yml   # 改两处占位
sudo cloudflared service install && sudo systemctl enable --now cloudflared
```

这样域名固定、证书由 Cloudflare 负责，本机只需要能出网。配置细节见 `deploy/cloudflared-config.yml`。

### 方案 C：白嫖免费平台（最省事，关机也在线）

**Render —— 唯一满足「免费 + 免信用卡 + 支持 WebSocket + 能绑自己的域名」的**，也正好适合本机常关的场景。

- 图形化 5 分钟操作、我帮你推代码、或命令行全自动，都写在 **[`deploy/RENDER.md`](deploy/RENDER.md)**
- 三条命令版本（有 token 就不用点网页）：

```bash
# 1) 推到 GitHub（只用 HTTPS API，不需要装 git）
GH_TOKEN=ghp_xxx node deploy/push-github.js

# 2) 让 Render 读仓库里的 render.yaml 建服务（可选，也可以网页点 Blueprint）
RENDER_API_KEY=rnd_xxx REPO_URL=https://github.com/你/tank-duel node deploy/render-create.js
```

> 免费版 15 分钟无访问会休眠，好友点开会自动唤醒，第一次稍慢 20~40 秒；免费额度 750 小时/月 ≈ 刚好 24/7 挂着，用 cron-job.org 每 10 分钟打一次 `/healthz` 就能永远醒着（见 `deploy/RENDER.md`）。

**Railway / Fly.io**

```bash
# Railway：New Project → Deploy from repo，Start Command 填 node server.js
# Fly.io：
fly launch --no-deploy
fly deploy
```

**Docker（任何云主机）**

```bash
docker build -t tank-duel .
docker run -d -p 8080:8080 --name tank-duel --restart unless-stopped tank-duel
# 再配一节里的 Caddy/Nginx 反代 + 证书
```

服务端只认这些环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `3000` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址，反代在本机时可设 `127.0.0.1` |
| `ROUND_SCORE` | `3` | 单张地图先到几分算赢 |
| `MAPS_PER_SERIES` | `8` | 一场比赛打几张地图 |

反代时记得 **转发 WebSocket**（`Upgrade` / `Connection` 头），否则只能打开页面、进不了房间。

### 同一 WiFi 内玩（不用公网）

```bash
node server.js
#  本机浏览器:  http://localhost:3000
#  同一 WiFi:   http://192.168.x.x:3000     ← 把这个发给同屋的人
```

---

## 三、怎么玩

| 操作 | 手机 | 电脑 |
| --- | --- | --- |
| 移动 | 左半屏任意位置按住拖动（虚拟摇杆） | `WASD` / 方向键 |
| 开火 | 右下角 **发射** 按钮 | `空格` / `J` / 鼠标左键 |

- **炮口永远朝车头方向**：想打哪就先往哪开，车身会转过去
- **炮弹可以弹墙一次**，拐角处能打"折射枪"
- 每人 5 滴血，打中扣 1 滴，血空后 1.6 秒原地复活并带 1.4 秒无敌
- 开局有 3 秒倒计时，期间不能动也不能开火

### 赛制：8 张地图 + 每轮升级

1. **单张地图先到 3 分**算赢下这张地图（打死一次得 1 分）
2. 赢的人立刻**抽 3 个升级、挑 1 个**，效果永久叠在车上
3. 双方一起进入**下一张地图**（十字火线 → 四角方阵 → 横条迷宫 → 十字长桥 → 弹球室 → 双子塔 → 螺旋回廊 → 空旷竞技场）
4. 8 张地图打完，**赢下地图多的人**是总冠军；也可以随时再战一场（比分和技能全部重置）

| 升级 | 上限 | 效果 |
| --- | --- | --- |
| ⇉ 双联炮 | 3 | 每次多打 1 发（最多 4 发扇形） |
| ✳ 弹墙分裂 | 2 | 撞墙后裂成两颗子弹出 |
| ⤳ 穿墙弹 | 1 | 炮弹能穿过掩体（边界墙仍会挡住） |
| ❤ 装甲强化 | 4 | 最大血量 +1，并立刻回满 |
| ⛨ 应激护盾 | 3 | 挨打后获得 0.7~1.6 秒无敌 |
| ⚡ 快速装填 | 3 | 开火冷却缩短 18%/级 |
| ➤ 涡轮引擎 | 3 | 移动速度 +12%/级 |
| ↺ 弹射精通 | 2 | 炮弹多弹一次墙 |
| ✚ 击杀回血 | 2 | 击杀对手回 1 滴血 |

满级的技能不会再出现在候选里，所以后期抽到的都是还能继续变强的。

---

## 四、项目结构

```
tank-duel/
├── server.js              # HTTP 静态服务 + 房间管理 + 40Hz 权威模拟 + 赛制/升级 + 电脑 AI
├── ws.js                  # 自己实现的 RFC6455 WebSocket 服务端（零依赖）
├── shared/core.js         # 8 张地图 / 物理 / 技能表：服务端 require、浏览器 <script> 共用同一份
├── public/
│   ├── index.html         # 大厅 / 等待房间 / 升级抽卡 / 对局 / 结算
│   ├── style.css          # 深色霓虹风格，手机安全区适配
│   └── game.js            # 渲染、本地预测、快照插值、触屏摇杆、技能 HUD、音效
├── tunnel.js              # 一键公网隧道（自动下载 cloudflared）
├── deploy/
│   ├── Caddyfile          # 自动 HTTPS 反代（一行域名即可）
│   ├── nginx.conf.sample  # Nginx 反代示例（含 WebSocket 头）
│   ├── tank-duel.service  # systemd 托管，开机自启
│   └── cloudflared-config.yml  # 固定域名隧道（没有公网 IP 也能长期挂域名）
├── test/
│   ├── core.js            # 物理单元测试（越界 / 穿墙 / 弹道 / 视线）
│   ├── maps.js            # 8 张地图合法性：出生点不压墙、两端连通
│   ├── skills.js          # 技能数值 / 抽卡 / 多发扇形 / 穿墙 / 分裂
│   ├── e2e.js             # 端到端联机：建房→加入→移动→开火→防作弊→打完一张地图→换图
│   ├── e2e-draft.js       # 赛制端到端：升级抽卡→叠加生效→整场结束→再战
│   ├── rtt.js             # 量公网链接的往返延迟
│   └── probe.js           # 无头浏览器探针（布局 / 手感 / 升级界面 / 房间码输入 / 截图）
├── Dockerfile / render.yaml
└── package.json
```

### 通信协议（自己写的，方便二次开发）

浏览器 → 服务端：`create{name,bot}`、`join{code,name}`、`input{mx,my,fire}`（真人只用它走位）、`shot{x,y,dir,lag}`（本地已出膛的射击）、`pick{id}`（赢家选升级）、`rematch`、`leave`、`ping{c}`

服务端 → 浏览器：`hello`、`you`、`room{code,phase,map,mapName,mapsTotal,roundScore,seriesScore,players[].skills}`、`s{k,m,cd,p[],b[],ev[]}`（40Hz 快照）、`draft{options}`、`draftWait{name}`、`rematchWait`、`err`

`phase` 取值：`waiting`（等人）→ `playing`（对局）→ `upgrade`（赢家选技能）→ `seriesover`（整场结束）。
快照里 `p` 行是 `[slot,x,y,dir,hp,score,alive,invuln,maxHp,maxBullets]`，`b` 行是 `[id,x,y,slot,pierce]`；`ev` 里的事件有 `shot / hit / kill / split / round / pick`。

### 手感是怎么做的（弱网也不拖影）

| 环节 | 做法 |
| --- | --- |
| 自己移动 | 客户端本地预测，按键当帧就动，不等服务器；偏差小就平滑贴合，超过 240px 才硬校正，避免"橡皮筋"回拉 |
| 自己开火 | 本地立刻出膛 + 放音效，同时把这一发报给服务器裁决（服务端校验冷却、弹量、炮口位置，杜绝连点/瞬移射击） |
| 对手位置 | 快照插值，缓冲按实测 RTT 自适应（55~135ms），抖动大就多缓存一点，追人更跟手 |
| 丢包造成的断流 | 缓冲区见底时按最后两帧速度外推（最多 180ms），对手不会"卡住不动"再跳一下 |
| 命中判定 | 服务端权威 + 延迟补偿：按射手延迟把目标拨回到"他看到的那一刻"再判，500ms 延迟下也能打到看到的位置 |

> 公网延迟的物理下限由链路决定：quick tunnel 的边缘节点常被调度到境外，往返 300~500ms 属正常。想彻底压到 30ms 以内，用第二节的办法部署到离玩家近的服务器（阿里云/腾讯云国内节点、或香港节点）。

---

## 五、自测

```bash
node test/core.js        # 物理不变量：坦克不穿墙、子弹不穿墙、弹道会消失
node test/maps.js        # 8 张地图都能用：出生点不被压死、左右半场连通
node test/skills.js      # 技能数值与机制：叠加上限、抽卡不重复、多发扇形、穿墙、撞墙分裂
node test/e2e.js         # 真 WebSocket 联机：建房、加入、同步、开火、防作弊、打完一张地图换图
node test/e2e-draft.js   # 赛制全流程：升级抽卡→技能生效→8 张打完→再战（自起独立服务端）
node test/rtt.js wss://你的地址   # 量一遍到公网链接的往返延迟
node test/probe.js feel  # 无头 Edge 验证手感：按方向键当帧就动、按开火当帧出膛
node test/probe.js draft # 验证升级界面（需要服务端 ALLOW_DEV_CMDS=1，靠 devwin 指令直接结算）
node test/probe.js code  # 验证房间码输入：组字不重复、粘 4 位、预填后打字可替换
node test/probe.js bot   # 无头 Edge 打开对局截图（需要本机有 Edge）
```

---

## 六、常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 打不开链接 | quick tunnel 已退出，重新 `node tunnel.js` 换新地址 |
| 点了"创建房间"没反应 | 弱网/隧道下握手要 1~3 秒，页面会提示"正在连接服务器，稍等一下…"，连上后自动建房，不用重复点 |
| 一直"连接中" | 反代没转发 WebSocket；或页面是 https 而服务是 http（客户端会自动切 wss，但服务端必须支持 TLS 终止） |
| 提示端口被占用 | `PORT=3100 node server.js`（Windows PowerShell：`$env:PORT=3100; node server.js`） |
| 好友进房间没反应 | 房间号 4 位，字母不含 I/O/0/1，容易看错的是 `8/B`、`2/Z` |
| 房间码一输就打出一大串 | 已修：输入法组字期间不再改写输入框，粘一段带房间号的文字也只会取其中 4 位；点输入框会自动全选，直接打字就能覆盖 |
| 打完一张地图卡住不动 | 赢家要在 15 秒内挑一个升级，超时会自动帮他选；如果你是对手，屏幕会显示"对手正在选升级" |
| 手机上很卡 | 先看 HUD 里的 ms 数字：小于 80ms 还卡就是设备帧率问题；300ms 以上是公网链路（quick tunnel 常绕到境外），本地走位和开火已经是零延迟的，只有对手的位置会落后半拍 |
| 两人都卡 | 同一台机器开两个窗口最顺；手机对手机请用离两人都近的服务器部署，别用境外隧道 |

---

MIT License. 随便改，随便发。
