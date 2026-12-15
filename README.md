# zues-ting

插件化有声书网关：对外提供 `search / chapters / audio` 三个 HTTP 接口，供 [lxserver](https://github.com/zues0077/lxserver) 的有声书模块（Ting Reader adapter）连接。目标是彻底解耦：以后加源、改源、源失效都只动插件，不动 lxserver 主程序、不发版。

同一进程内还自带一个完整可用的 **Vue 3 在线听书站**（发现 / 搜索 / 详情 / 播放器 / 书架 / 历史 / 管理后台 / 用户管理 / 接口调试台），一个容器起完，浏览器打开就能听。

> 本项目仅供个人自托管自用。音源来自各平台非官方接口，随时可能失效。

## 架构

```
浏览器 / lxserver → gateway adapter → zues-ting 网关
                                      ├─ 宿主核心：三接口路由 + 插件加载器 + host 能力层 + 探活/日志/插件管理
                                      └─ plugins/：lrts（懒人听书）、更多平台
```

- 宿主核心负责：超时/重试、域名白名单、SSRF 防护、响应大小限制、短 TTL 缓存、失败冷却。
- 插件只通过宿主注入的 `host` 访问网络/缓存/日志/加解密，彼此隔离。
- 音频默认返回直链（`{url, headers}`），`?redirect=1` 可走 302；短期签名 URL 每次现取，不写回章节 ID。
- 后端零 npm 依赖（纯 Node 标准库）；前端依赖只在 `web/app/`（vue / vue-router / pinia / vite）。

## 目录结构

```
src/
  server.js        入口：路由分发（/healthz、/api/auth/*、/api/users*、/api/plugins*、/api/logs*、业务 API、三接口）
  api.js           业务 API：书架 / 进度 / 历史 / 设置 + 静态托管 dist + SPA fallback
  auth.js          Basic / Bearer 认证判定
  accounts.js      多账号：data/users.json、scrypt 哈希、token 签发、用户 CRUD
  users-api.js     /api/auth/* 与 /api/users*（admin only）
  registry.js      插件加载器（启停、热重载、manifest 校验）
  host.js          注入给插件的 host 能力层（getText/getJson/postJson/request/cache/sleep/log/crypto）
  probe.js         插件全链路探活：search → chapters → audio，分级 green/yellow/red 并持久化
  plugin-admin.js  插件配置（敏感字段加密/脱敏）与 GitHub 更新检查/应用（含失败回滚）
  plugin-api.js    插件管理 API（列表/启停/重载/配置/探活/日志 SSE/更新）
  logger.js        环形日志 + SSE 订阅
  crypto-store.js  敏感配置加解密
  store.js         JSON 持久化：按文件路径串行锁 + 原子 rename；按用户目录隔离（AsyncLocalStorage）
plugins/lrts/      懒人听书插件（manifest.json + index.js）
web/app/           Vue 3 + Vite 前端（产物 web/app/dist，由后端同源托管）
test/              node --test 测试（self/web/api/accounts/auth/history/ops/plugin/store/probe）
tools/hashpass.js  生成 Basic 认证密码哈希
Dockerfile         两阶段构建：node:22-alpine 编译前端 → 非 root（uid 10001）运行
```

## 对外三接口（供 lxserver 连接）

| 接口 | 参数 | 返回 |
|---|---|---|
| `GET /healthz` | — | `{ok, plugins}`（免认证） |
| `GET /sources` | — | `{sources:[{id,name,version,capabilities}]}` |
| `GET /search` | `source`, `q`(或`keyword`), `page` | `{books:[{id,title,author,cover,...}], total, source, page}` |
| `GET /chapters` | `book_id`(形如 `lrts:24186919`) | `{chapters:[{id,title,section,duration}], total, source}` |
| `GET /audio` | `chapter_id`(形如 `lrts:sectionId\|bookId\|section`), `redirect=1` | `{url, headers, expiresAt, source}` 或 302 |

跨源稳定 ID 用 `source:opaqueId` 前缀；懒人章节 id 为复合格式 `sectionId|bookId|section`，取链无状态（网关重启不影响）。

## 在线听书站（Vue 3，默认 `:9528/`）

`http://<网关地址>:9528/` 是完整可用的在线听书站（不是静态封面页），路由：

| 路径 | 页面 | 说明 |
|---|---|---|
| `/` | 发现 | 推荐书墙，点封面进详情 |
| `/find` | 搜索 | 按关键词跨源搜索 |
| `/book/:id` | 详情 | 书籍信息 + 章节目录，点章开始播 |
| `/shelf` | 书架 | 收藏、筛选、进度角标 |
| `/history` | 历史 | 最近播放 / 未听完 |
| `/admin` | 管理后台 | 插件列表与探活状态、启停、热重载、配置编辑、更新检查/应用、日志（SSE 实时） |
| `/admin/logs` | 日志页 | 按级别/来源/关键字/before 翻页过滤 |
| `/admin/users` | 用户管理 | 新增/改密/改角色/音源权限/删除（仅 admin） |
| `/admin/api` | 接口调试台 | 在页面里直接调网关接口 |
| 其它 | NotFound | 未知 `/api/*` 返回 JSON 404，不会被 SPA fallback 吞 |

播放器特性（`web/app/src/composables/useAudio.js`、`stores/player.js`）：

- 全应用单例 `HTMLAudioElement`，路由切换不中断播放；音频直连 CDN（不设 crossorigin），临近签名过期前 60 秒自动重新取链并续上原位置。
- 倍速、音量、±15s、拖动、按章节记忆断点续播；取链失败自动重试一次。
- **睡眠定时**：定时到点暂停，或「本章播完停止」。
- **自动连播**开关（一章播完是否自动下一章）；书架/进度/设置存服务端，播放偏好另有本地持久化。

## 业务接口（书架 / 进度 / 历史 / 设置）

均需认证，统一返回 JSON；路径 `/api/*`。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/bookshelf` | GET | 书架列表，支持 `favorite=1`、`source`、`q`、`tag`、`sort`、`limit`、`offset` |
| `/api/bookshelf` | POST | 加书（幂等，已存在则更新，保留 `addedAt` 与章节标题缓存） |
| `/api/bookshelf/:id` | PATCH | 改收藏/标签/进度角标等 |
| `/api/bookshelf?id=` | DELETE | 移出书架 |
| `/api/progress/continue` | GET | 最近播放（未听完） |
| `/api/progress/:bookId` | GET | 单本进度明细 |
| `/api/progress` | PUT | 上报进度 `{bookId,chapterId,positionMs,durationMs}` |
| `/api/progress?bookId=` | DELETE | 删除进度 |
| `/api/history` | GET | 听书历史（由 `progress.json` 扁平化、倒序，支持 `limit`/`offset`/`finished` 过滤） |
| `/api/settings` | GET/PUT | 播放/界面/网络偏好（PUT 部分合并）：`playback.autoNext`、`playback.defaultRate`、`playback.rememberPosition`、`ui.showCover`、`network.timeoutMs`、`network.retry` |

## 认证与多账号

两种方式可并存，任一通过即可：

1. **账号密码 + 登录态（推荐）**：`POST /api/auth/login` 校验 `users.json` 中的 scrypt 哈希，签发 token 并写入 `HttpOnly` Cookie `zt_token`（7 天有效）；`POST /api/auth/logout` 退出；`GET /api/auth/me` 查当前身份。
2. **Basic / Bearer（给 lxserver 与脚本用）**：设置 `ADMIN_USER` + `ADMIN_PASS_HASH` 后启用 HTTP Basic Auth；设置 `API_TOKEN` 后额外允许 `Authorization: Bearer <token>`。

```bash
# 1. 生成密码哈希（明文不落仓库）
node tools/hashpass.js '你的密码'
# 输出: scrypt$salt$hex

# 2. 启动时传入
ADMIN_USER=admin ADMIN_PASS_HASH='scrypt$xxxx$yyyy' node src/server.js

# 3. 调用时带 Basic Auth
curl -u admin:你的密码 http://127.0.0.1:9528/sources
```

- 密码只存 scrypt 哈希，`timingSafeEqual` 防时序攻击；`/healthz` 免认证，供容器 healthcheck。
- 首次启动若 `users.json` 不存在/为空，用 `ADMIN_USER` / `ADMIN_PASS_HASH` 环境变量生成第一个 admin 账号（id 保持 `default`，数据落 `data/users/default/`）；后续新账号各占 `data/users/<id>/`，书架/进度/设置按用户隔离。Token 用 HMAC-SHA256 自包含签名（密钥自动生成存 `data/.auth-secret`，7 天有效），改密码/删号会使旧 token 失效。删除自己、删除最后一个 admin 都会被拒绝。
- **用户管理（仅 admin）**：

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/users` | GET | 用户列表 |
| `/api/users` | POST | 新建用户（用户名、密码、角色 `admin`/`user`、可访问音源） |
| `/api/users/:id` | PATCH/PUT | 改用户名/密码/角色/音源 |
| `/api/users/:id` | DELETE | 删除（不能删自己） |

## 插件管理控制台

后台页面与 API 都挂在 `/api/plugins*`、`/api/logs*`：

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/plugins` | GET | 插件列表（含探活状态 `green/yellow/red/unknown`） |
| `/api/plugins/:id/state` | PUT | 启停插件 `{enabled}` |
| `/api/plugins/:id/reload` | POST | 热重载 |
| `/api/plugins/:id/config` | GET/PUT | 读/写配置（schema 标注为敏感的字段加密存储、回显掩码） |
| `/api/plugins/probe/status` | GET | 探活总览（`?detail=1` 看明细） |
| `/api/plugins/probe/run` | POST | 全量探活（可传 `{ids:[...]}`） |
| `/api/plugins/:id/probe` | POST | 单插件探活 |
| `/api/plugins/updates/check` | GET | 与 GitHub 远端逐个文件比对（git blob sha），列出增/改/删 |
| `/api/plugins/updates/apply` | POST | 应用更新 `{ids:[...]}`：下载到临时目录 → 校验 manifest.id 与三项能力 → 备份旧目录 → 原子替换 → 热重载 → 探活失败自动回滚 |
| `/api/logs` | GET/DELETE | 查日志（`level`/`source`/`q`/`since`/`before`/`limit`/`cursor`）/清空 |
| `/api/logs/stream` | GET | 日志 SSE 实时流（最多 20 个订阅） |

探活（`src/probe.js`）对每个插件按 `search → chapters → audio` 真实跑一遍：连续失败达到阈值判红、软失败折算、串行单轮（单轮预算 180 秒），结果持久化到 `data/`。

## 插件格式

每个插件是 `plugins/<id>/` 下的 `manifest.json` + `index.js`（ESM）：

```json
{
  "id": "lrts",
  "name": "懒人听书",
  "version": "1.0.0",
  "capabilities": ["search", "chapters", "audio"],
  "permissions": { "network": ["m.lrts.me", "shapi.lanrentingshu.com"] }
}
```

`index.js` 导出三个异步方法（宿主注入 `host` 作为第三参数）：

```js
export async function search(keyword, page, host) { return { books, total } }
export async function chapters(bookId, host) { return { chapters, total } }
export async function audio(chapterId, host) { return { url, headers?, expiresAt? } }
```

`host` 提供：`getText/getJson/postJson/request`、`cache`、`sleep`、`log`、`crypto`(md5/sha256/aes/base64)。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `9528` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据目录（`users.json`、`.auth-secret`、`users/<id>/*.json`、插件配置/探活/日志账本） |
| `ADMIN_USER` / `ADMIN_PASS_HASH` | 空 | 设置后启用 HTTP Basic Auth（`/healthz` 除外） |
| `API_TOKEN` | 空 | 额外允许 `Authorization: Bearer <token>` |
| `WEB_DIST` | `web/app/dist` | 前端产物目录 |
| `PLUGIN_REPO` | `zues0077/zues-ting` | 插件更新检查的 GitHub 仓库 |
| `PLUGIN_BRANCH` | `main` | 插件更新检查的分支 |
| `GITHUB_TOKEN` | 空 | 可选，提高 GitHub API 限流；私有库更新时必需 |

## 本地运行

```bash
node src/server.js            # 默认 0.0.0.0:9528
PORT=9599 node src/server.js  # 指定端口
npm test                      # node --test test/ 全量测试
```

测试覆盖：三接口自测、Web 静态托管、书架/进度集成、历史分页、多账号（token/Basic、用户 CRUD、数据隔离、音源权限、admin-only）、认证（401/200/healthz 免认证）、运维控制台（SSE 日志、before 翻页、设置读写）、插件管理（列表/探活/启停/配置/日志）。需要网络的探活脚本（`test/probe_bookinfo.js`、`test/selftest.js`）可单独跑。

前端开发（另开终端，代理到 9528）：

```bash
cd web/app
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # 产物 web/app/dist
```

依赖：Node >= 20。

## Docker 部署

多阶段构建：容器内自动 `npm ci` + `npm run build` 编译前端，运行时镜像只带 `src/` + `plugins/` + `web/app/dist`，非 root（uid 10001）运行，`/app/data` 卷持久化，健康检查打 `/healthz`。

```bash
docker build -t zues-ting:0.2.0 .
docker run -d --name zues-ting --restart unless-stopped -p 17960:9528 \
  -e ADMIN_USER=admin -e ADMIN_PASS_HASH='scrypt$...' \
  -v /vol1/1000/docker/zues-ting/data:/app/data zues-ting:0.2.0
```

或 `docker compose up -d`（见仓库 `docker-compose.yml`）。

## 状态

- [x] 宿主核心 + 懒人插件（lrts，免登录三段 API，实测搜索/章节/m4a 直链全通）
- [x] 蜻蜓FM 插件（qtfm，免登录三段接口 + HMAC-MD5 签名 302 到明文 m4a CDN）
- [x] 番茄听书插件（fanqie，openfanqie 签名 + spade_a→key + CENC AES-CTR 纯 JS 解密，本地流 /audio/stream 直出）
- [x] 在线听书网站（Vue 3：发现/搜索/详情/播放器/书架/历史/设置）
- [x] 服务端存储（书架/进度/设置，原子写 + 串行锁，按用户隔离）
- [x] 账号密码认证（Basic + scrypt 哈希 + Cookie 登录态）
- [x] 多账号与用户管理（admin/user 角色、音源权限、数据隔离）
- [x] 插件管理控制台（探活/启停/热重载/配置/日志 SSE/GitHub 更新）
- [x] lxserver gateway adapter（全链路通）
- [ ] 更多平台插件
