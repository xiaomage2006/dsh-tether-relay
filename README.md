# dsh-tether-relay

把电脑上的 DSH 会话接到手机或平板：**手机直连电脑读写真实会话，不在手机上复制一份对话。**

一个包，两端同装，靠运行环境决定扮演哪一端。电脑端把会话用 HTTP 暴露出去（可选 Cloudflare 快速隧道），手机端把"远程会话"透明接到本机的会话服务上，本地会话行为不变。

```
┌──────────────┐      HTTPS / 局域网       ┌──────────────┐
│   手机端      │  ───────────────────▶    │   电脑端      │
│  （主控）     │   Bearer 令牌 + JSON      │  （被控）     │
│  薄代理层     │  ◀───────────────────    │  真实会话     │
└──────────────┘                           └──────────────┘
     不持有会话数据                              唯一的真相来源
```

## 双端组成

| | 电脑端（被控） | 手机端（主控） |
|---|---|---|
| 入口 | `lib/index.js` → `runtime.js` → `server.js` | `lib/index.js` → `runtime.js` → `mobile.js` |
| 做什么 | 起 HTTP 服务，把本机真实会话暴露成 13 个端点 | 包装本机 `sessionController` / `workspaceFiles`，转发远程会话调用 |
| 对外 | 监听全部网卡，只认 Bearer 令牌 | 不监听，主动连电脑 |
| 隧道 | 起 `cloudflared` 拿公网地址，把地址发布到消息板 | 从消息板发现地址，逐条探活 |
| 设置页 | `/dsh-tether-relay-admin/*`（挂在 GUI 端口） | 同上 |

角色由 `detectRole()` 判定，显式 `role` 优先。判定看路径而不只看 `process.platform`：安卓上的 Node 是 Linux 二进制，`platform` 与桌面机相同；HarmonyOS 沙箱的 HOME 落在应用沙箱目录下——特征见 `lib/index.js` 的 `looksLikeAndroid()`。

### 为什么不做本地镜像

旧方案在手机上真的建一个会话、把电脑的事件抄进去：抄写方要自己维护 `seq` 对齐与 turn 闭合，只要一行不符合引擎的 v4 格式，读取侧只重抛不恢复，整条会话就再也读不出来。dsh-tether-relay 的做法是**手机端不持有会话数据**——没有副本，就没有对齐、闭合和写坏这三类问题；断线后重新向电脑要即可。

实现是一层薄代理：认得出远程 `sessionId`，把 `list` / `read` / `page` / `prompt` / `file` / `bytes` / `dir` 转发给电脑，其它 id 原样透传。

## 安装

用 DSH 自己的插件命令，**不要** `npm i -g`（全局安装不会被 DSH 加载）：

```sh
dsh plugin --profile <profile 名> add dsh-tether-relay@0.1.0
```

- 必须带版本号：只写包名时 pnpm 可能命中本地缓存，装到旧版本，表现为"升级了但行为没变"。
- 装完**重启 DSH 进程**（不是关窗口），插件才会作为 profile 层挂载。
- 两端必须同版本：`PROTO_VERSION` 不一致时 `hello` 阶段明确拒连，而不是"尽力兼容"。

没有 npm registry 时，也可以把本目录放进 `<DSH_HOME>/profiles/<profile>/node_modules/dsh-tether-relay/`。

### 插件清单

`package.json` 声明了 `dsh.bundle`，`cordis.patch.yml` 随包发布——这是 `dsh plugin add` 能把它当 profile 层加载的前提：

```json
{ "dsh": { "bundle": { "patch": "./cordis.patch.yml" } } }
```

```yaml
# cordis.patch.yml
- insert:
    - id: dsh-tether-relay
      name: 'dsh-tether-relay'
```

## 连接方式

三种，按推荐顺序。前两种不需要任何自建服务。

### A. 消息板自动发现（推荐）

隧道域名每次重建都会变，手机不能把它写死。电脑端把当前地址发布到一块只读消息板上，手机端逐条探活取最新那条。

```json
{
	"rendezvous": "",
	"discoveryBoard": "https://ntfy.sh",
	"discoveryTopic": "<两端约定的频道名>"
}
```

- `discoveryTopic` **默认空，空着就不外发**——把地址挂到公开板上不该由"没配"来默许。两端填同一个值。
- 主题名不是密钥，只是不容易撞名的频道。**令牌绝不走这条路**：地址公开最多让人知道你在哪，令牌公开等于把电脑交出去。
- 手机端只填令牌，地址自动现取。

### B. 局域网直连（不依赖公网）

手机与电脑在同一网段时，电脑端设置页会给出一整行连接信息（地址 + 令牌）。复制粘贴到手机端的配对输入框即可——`lib/admin.js` 的 `/pair` 会自己把它拆成地址与令牌两个字段。

> 服务端**不解析** URL 里的 `?t=`（只认 `Authorization: Bearer`），那一行是给人和设置页用的；手写请求请用 header。

### C. 自建中转 + 6 位配对码

中转是**一台固定地址的小服务**，只保存"设备 → 当前隧道地址"的映射，**不转发、不存储任何会话内容**。

```sh
node server/rendezvous.js --port <端口> --data <数据目录>
```

建议前面套 nginx / Caddy 提供 TLS，健康检查 `GET /health`。端点：`/register`、`/resolve`、`/renew`、`/heartbeat`。配对码 5 分钟一次性、设备令牌只存 sha256 摘要、`/resolve` 每 IP 每分钟 20 次。

两端都把 `rendezvous` 指向它，电脑端会在设置页生成 6 位配对码。

> 本仓库**不自带任何公共中转地址**。没有可用的中转时，A 与 B 完全不受影响。

## 配置

配置文件在 `<DSH_HOME>/dsh-tether-relay/config.json`（`DSH_HOME` 默认 `~/.dsh`）。插件内联配置优先级更高，两层合并见 `lib/config.js`。

| 键 | 端 | 说明 |
|---|---|---|
| `role` | 两端 | `desktop` / `mobile`。不写按平台推断 |
| `port` | 电脑 | 监听端口，默认随机；设了才固定 |
| `token` | 电脑 | 覆盖自动生成的令牌；不写则首次启动生成并写入 `token.txt` |
| `cloudflared` | 电脑 | 二进制路径，留空走"配置 → 插件 bin 目录 → PATH" |
| `discoveryBoard` | 两端 | 消息板根地址，默认 `https://ntfy.sh` |
| `discoveryTopic` | 两端 | 消息板主题。**默认空 = 不自动外发** |
| `rendezvous` | 两端 | 自建中转地址。**默认空 = 不用中转** |
| `desktopOrigin` | 手机 | 电脑地址（协议 + 主机 + 端口） |
| `desktopToken` | 手机 | 电脑令牌，即 `token.txt` 的内容 |
| `pairCode` | 手机 | 6 位配对码，配对成功后清空 |
| `forwardAsk` | 电脑 | 把 agent 提问推到手机，默认开 |
| `forwardApproval` | 电脑 | 把权限申请推到手机，默认开 |

状态目录 `<DSH_HOME>/dsh-tether-relay/`：`token.txt`（令牌，别外传）、`wire.log`、`config.json`、`pairing.json`、`bin/cloudflared.exe`。这些都在 `.gitignore` 里。

## 协议

所有端点共用前缀 `/dsh-tether-relay`，线上只跑 JSON——不做自定义二进制格式，任何故障都能用 `curl` 复现，不必先写解码器。

鉴权：除 `health` 外全部要求 `Authorization: Bearer <token>`（先比长度，等长再逐字节比对）。

| 端点 | 方法 | 作用 |
|---|---|---|
| `/health` | GET | 存活探针，**免鉴权**，用于隧道自检与手机端探活 |
| `/hello` | POST | 版本协商，回 `{ok, version, role}` |
| `/list` | GET/POST | 会话列表。`?lean=1` 或 `{"lean":true}` 裁掉投影字段，体积降到约 1% |
| `/read` | POST | 读一个会话的完整事件 |
| `/page` | POST | 分页读历史，`beforeSeq` 传上一页**最小** seq |
| `/poll` | POST | 长轮询，最多挂 25 秒，回 `alive` / `running` |
| `/prompt` | POST | 发消息；带 `cwd` 时顺带把会话落到该目录 |
| `/create` | POST | 当场建会话（不是等第一句话的懒建） |
| `/answer` | POST | 回答提问 / 权限申请 |
| `/file` | POST | 读文本文件，`{offset, limit}` 按**行** |
| `/bytes` | POST | 读原始字节，base64 回传，`{offset, length}` 按**字节** |
| `/dir` | POST | 列目录直接子项，纯 JSON。`path: ""` = 工作区根 |
| `/diag/workspaces` | GET | 磁盘上持久化的工作区表（只读） |

两个实测撞出来的坑：

- `/file` 的窗口是 `{offset, limit}`（行），`/bytes` 是 `{offset, length}`（字节）。**别把 `limit` 传给 `/bytes`**——它不静默截断，会整份返回。
- 目录端点叫 `dir` 不叫 `list`：`list` 已被会话列表占用，键重复会静默覆盖，那正好会让电脑端会话整个消失。

错误码按 `code` 分流，前端不匹配消息文本：`not-found`→404、`bad-request`→400、`too-large`→413、`unsupported`→501、其余→500。核心服务抛的 `RemoteError` 会被 `normalizeRemoteCode()` 归一（`workspace-file/not-found` 与 `workspace-file/outside-workspace` 都映射成 `not-found`），避免"文件不存在"和"服务炸了"在线上长得一样。

设置页接口挂在 **GUI 端口**（不是本插件的端口），前缀 `/dsh-tether-relay-admin`：`/state`、`/diagnose`、`/role`、`/cloudflared`、`/pair`、`/token`、`/pending`、`/ask-answer`、`/refresh`。

## 隧道

公网隧道依赖 `cloudflared`，它不在 npm 依赖里。设置页会直接显示找没找到：找到时显示版本与路径；没找到时给「下载 cloudflared」按钮，下到插件自己的 `bin/` 下，不污染系统，下完直接起隧道，不用重启。

两条自愈逻辑，都踩过坑：

1. **自检探针打 `/dsh-tether-relay/health`**，不是根路径（根路径恒 404）。早期打成根路径，连续三次 404 就判定隧道已死 → 重建 → 换域名 → 手机手里那条永久 530。
2. **DNS 滞后不计失败**。新分配的 `*.trycloudflare.com` 常常几十秒才解析出来，`ENOTFOUND` / `EAI_AGAIN` / `EAI_NODATA` 是"还没轮到"不是"挂了"，跳过这一轮即可。

探针间隔 30 秒。地址发布失败时在约 165 秒的窗口内重试 8 次，仍失败则只在日志里记一句并放弃，不会把半截地址发布出去。

### Cloudflare 快速隧道的四个限制

官方文档（Quick Tunnels → Limitations）写明，本项目照它设计：

| 限制 | 处理 |
|---|---|
| 不支持 SSE | 不用 SSE，事件走单通道长轮询，服务端最多挂 25 秒 |
| 单隧道 200 并发 | 一台设备只开一条长轮询，in-flight 恒为 1 |
| 没有可用性保证 | 隧道崩溃自动重启（指数退避，上限 60 秒） |
| 域名每次都变 | 由消息板消除，手机端无感 |

## 验证

```sh
npm test          # 等价于 node tests/run.mjs
```

7 套 / **191 条断言**：

| 套件 | 条数 | 覆盖 |
|---|---|---|
| `t_all.mjs` | 17 | 插件装载契约、`inject` 全可选、角色判定、两端未配置时不破坏本地会话 |
| `t_endpoints.mjs` | 64 | 真起 HTTP 服务打进去：鉴权、路由、`/dir`、`/bytes` 的 base64 与范围、错误码映射 |
| `t_page.mjs` | 22 | 分页窗口、`beforeSeq` 语义、无重叠 |
| `t_follow.mjs` | 16 | 跟随模式、事件推送 |
| `t_file.mjs` | 24 | 文本文件读取、行窗口、越界 |
| `t_dir.mjs` | 28 | 目录列举、工作区根、占位路径折回电脑端 cwd |
| `t_running.mjs` | 20 | "谁在跑"（侧边栏转圈）的上报与早退条件 |

```sh
npm run pack:tarball                        # 生成 dist/*.tar.gz
npm run verify -- dist/xxx.tar.gz <sha256>  # 解包 → 语法检查 → 从解包副本跑测试
```

测试必须把 `DSH_HOME` 指到临时目录（`lib/log.js` 在**模块加载时**就算出状态目录，ESM 提升导致正文里再设变量已经来不及），`tests/run.mjs` 已用 `mkdtemp` + `spawn` 处理。

## 常见问题

**手机上没看到新内容？** 退出会话再点进来。手机端定时拉取，内容都在电脑上，只是显示得慢一点，消息不会丢。

**掉线会自己回来吗？** 会。按 5→10→20…→60 秒退避重试；电脑换了隧道地址时，手机会重新去消息板解析地址，不用重新配对。

**角色认错了？** 设置页最底下有一行「认错了？点这里换过来」，点一下写进配置，重启 DSH 生效。

**`fetch failed` / `HTTP 530` / `ECONNREFUSED` 是什么？** 都会翻译成「发生了什么 + 最可能的原因 + 现在能做什么」。失败后设置页还有一张逐项检查表：cloudflared 二进制、本机服务、Cloudflare 域名解析、443 连通性、中转可达性、代理环境变量、残留的 cloudflared 进程。

**手机上新建的会话，电脑侧边栏看不见？** 只传 `cwd` 建的会话核心不会挂进工作区，电脑端用 `workspaceRegistry` 补挂到对应分组；老核心没有这个服务时跳过，不影响会话本身。

## 提问与权限申请

电脑端的 agent 提问、以及需要提权才能继续的操作，都可以推到手机上；手机不在场时电脑端照常自己处理，两边都不锁死。

- **选项提问**：单选 / 多选，每题带一个「其他：」自由输入框
- **跳过**：与 DSH 原生 Skip 一致，回空选择，模型据此跳过本题继续干活
- **权限申请**：显示工具名和理由，「允许一次 / 拒绝」，决定直接落到 agent
- **谁先答谁算**：两端同时挂起，`raceBothEnds()` 让先答的那一端生效，另一端那张卡自动撤销
- 手机离线时给 10 分钟窗口

## 安全边界

- 令牌是 32 字节随机数的十六进制，不在 URL 里传、不写进日志、不发布到消息板。
- `isId()` 拦住所有会破坏路径的字符（空白、控制符、`/ \ : * ? " < > |`、`.`、`..`），因为 `sessionId` 会变成会话目录名的一部分。
- 文件端点只能访问会话 `cwd` 或 `workspaceRoot` 之内，越界统一回 `not-found`。
- 请求体上限 4 MB——远程链路暴露在公网，不设上限等于把内存交给对面。
- 消息板只放地址不放令牌；`discoveryTopic` 为空时完全不外发。
- 本仓库**不包含任何真实令牌、账号、个人路径或中转地址**。`config.json`、`token.txt`、`wire.log` 都在状态目录里，不进版本库。

### 已知限制

- 只支持文本。图片/附件会以事件形式原样下发，但手机端不回传附件。
- 手机端不缓存会话内容：断网时远程会话不可读——这是"不复制"的代价，也是它不会写坏的原因。
- 未接入 `rpc.intercept` 这层，而是包装服务方法；换来的是不依赖运行期端点命名。
- 协议版本 2，路径前缀 `/dsh-tether-relay`。

## 收录信息

本仓库按 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的收录要求准备，提交物是向该仓库加一个 `data/plugins/<owner>__dsh-tether-relay.yml`：

```yaml
url: https://github.com/<owner>/dsh-tether-relay
name: <owner>/dsh-tether-relay
category: remote
description:
  en: Tether a phone to DSH desktop sessions over HTTP, reading and writing the real session instead of mirroring it.
  zh: 把电脑上的 DSH 会话接到手机，直连读写真实会话而非本地镜像。
```

| 要求 | 本仓库的状态 |
|---|---|
| `package.json` 声明 `dsh.bundle` | 已声明，`patch` 指向根目录的 `cordis.patch.yml` |
| 真实可用的代码 | `lib/` 双端实现 + `server/` 中转，7 套 191 条断言 |
| 仓库创建满 1 天 | 满足 |
| 活跃维护 | 满足 |
| `dsh-plugin` topic | 仓库设置里添加 |
| 描述属实、无营销词 | 上面的 `description` 只陈述功能 |
| 分类 | `remote` |
| 官方包声明为 `peerDependencies` | 不依赖任何 `@deepseek-ai/*` 运行期包，无需声明 |
| `repository` 字段 | npm 发布前指向本仓库 |
| 图标（可选） | 未提供，市场回退到作者头像 |
| 截图（可选） | 未提供 `screenshots.json`，市场从本 README 抽取 |
| 预构建包（可选） | `npm run pack:tarball` 可产出，需附加到 GitHub Release 并加 `tarball:` 字段 |

## 目录结构

```
.
├── cordis.patch.yml        profile 层声明
├── package.json
├── .gitignore
├── lib/
│   ├── index.js            插件入口：inject 声明、角色判定、apply
│   ├── runtime.js          两端共用的启动编排：探针、心跳、地址发现、重连
│   ├── server.js           电脑端：HTTP 服务 + 13 个端点
│   ├── mobile.js           手机端：服务代理 + 文件树 + 侧边栏转圈
│   ├── client.js           连电脑的 HTTP 客户端（也供自写客户端复用）
│   ├── client-ui.js        设置页前端
│   ├── proto.js            协议常量、错误码归一、id 校验（两端共用）
│   ├── tunnel.js           cloudflared 生命周期
│   ├── cloudflared.js      二进制查找 / 下载 / 校验
│   ├── rendezvous.js       消息板发布与地址发现
│   ├── admin.js            设置页后端接口
│   ├── diagnose.js         失败时的逐项自检
│   ├── explain.js          把底层报错翻译成人话
│   ├── ask-queue.js        提问 / 权限申请的单通道队列
│   ├── config.js           两层配置合并
│   ├── log.js              状态目录与 wire.log
│   └── status.js           内存状态快照
├── server/
│   └── rendezvous.js       可自建的中转服务（可选）
├── tests/                  7 套测试，191 条断言
├── pack.mjs                手工打 tar.gz（无 npm 依赖）
└── verify-pack.mjs         解包 + 语法 + 跑测试的自检
```

## 许可

MIT，见 [LICENSE](LICENSE)。
