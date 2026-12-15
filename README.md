# zues-ting

插件化有声书网关。对外提供 `search / chapters / audio` 三个 HTTP 接口，供 [lxserver](https://github.com/lyswhut/lx-music-desktop) 的有声书模块连接。目标是彻底解耦：以后加源、改源、源失效都只动插件，不动 lxserver 主程序、不发版。

## 架构

```
浏览器/lxserver → gateway adapter → zues-ting 网关
                                    ├─ 宿主核心：三接口路由 + 插件加载器 + host 能力层 + 健康巡检
                                    └─ plugins/：懒人、番茄（规划）、更多平台
```

- 宿主核心负责：超时/重试、域名白名单、SSRF 防护、响应大小限制、短 TTL 缓存、失败冷却。
- 插件只通过宿主注入的 `host` 访问网络/缓存/日志/加解密，彼此隔离。
- 音频默认返回直链（`{url, headers}`），`?redirect=1` 可走 302；短期签名 URL 每次现取，不写回章节 ID。

## 接口

| 接口 | 参数 | 返回 |
|---|---|---|
| `GET /healthz` | — | `{ok, plugins}` |
| `GET /sources` | — | `{sources:[{id,name,version,capabilities}]}` |
| `GET /search` | `source`, `q`(或`keyword`), `page` | `{books:[{id,title,author,cover,...}], total, source, page}` |
| `GET /chapters` | `book_id`(形如 `lrts:24186919`) | `{chapters:[{id,title,section,duration}], total, source}` |
| `GET /audio` | `chapter_id`(形如 `lrts:sectionId\|bookId\|section`), `redirect=1` | `{url, headers, expiresAt, source}` 或 302 |

跨源稳定 ID 用 `source:opaqueId` 前缀；懒人章节 id 为复合格式 `sectionId|bookId|section`，取链无状态（网关重启不影响）。

设置环境变量 `API_TOKEN` 后，所有接口需带 `Authorization: Bearer <token>`；本地开发留空则不校验。

## 在线听书网站（Vue 3）

`http://<网关地址>:9528/` 是完整可用的在线听书站（不是静态封面页）：发现 / 搜索 `/find` / 书籍详情+章节目录 / 在线播放器（倍速、±15s、拖动、睡眠定时、断点续播）/ 书架（收藏、筛选、进度角标）。前端由后端同源托管，无需单独 nginx。

- 书架 / 进度 / 播放偏好存服务端 `data/users/default/*.json`（原子写 + 串行锁，重启不丢）。
- 音频直连 CDN 播放（不加 crossorigin），临近签名过期自动重新取链。
- 自建登录页，凭证存 sessionStorage；`/healthz` 免认证。

前端工程在 `web/app/`（Vue3 + Vite + vue-router + Pinia），产物 `web/app/dist`，Docker 构建时自动编译。

## 业务接口（书架/进度/设置）

均需认证，统一返回 JSON；路径 `/api/*`，未知路径返回 JSON 404（不会被 SPA fallback 吞）。

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/bookshelf` | GET | 书架列表，支持 `favorite=1`、`source`、`q`、`tag`、`sort`、`limit`、`offset` |
| `/api/bookshelf` | POST | 加书（幂等，已存在则更新） |
| `/api/bookshelf/:id` | PATCH | 改收藏/标签/进度角标 |
| `/api/bookshelf?id=` | DELETE | 移出书架 |
| `/api/progress/continue` | GET | 最近播放（未听完） |
| `/api/progress/:bookId` | GET | 单本进度明细 |
| `/api/progress` | PUT | 上报进度 `{bookId,chapterId,positionMs,durationMs}` |
| `/api/progress?bookId=` | DELETE | 删除进度 |
| `/api/settings` | GET/PUT | 播放/界面/网络偏好（PUT 部分合并） |

## 账号密码认证（推荐）

设置 `ADMIN_USER` + `ADMIN_PASS_HASH` 后，除 `/healthz` 外的所有接口启用 HTTP Basic Auth：

```bash
# 1. 生成密码哈希（明文不落仓库）
node tools/hashpass.js '你的密码'
# 输出: scrypt$salt$hex

# 2. 启动时传入
set ADMIN_USER=admin
set ADMIN_PASS_HASH=scrypt$xxxx$yyyy
node src/server.js

# 3. 调用时带 Basic Auth
curl -u admin:你的密码 http://127.0.0.1:9528/sources
```

- 密码只存 scrypt 哈希，仓库/配置里无明文；`timingSafeEqual` 防时序攻击。
- `/healthz` 免认证，供容器 healthcheck。
- Bearer token（`API_TOKEN`）与 Basic 可并存，任一通过即可。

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

## 本地运行

```bash
node src/server.js            # 默认 0.0.0.0:9528
PORT=9599 node src/server.js  # 指定端口
node test/selftest.js         # 三接口自测（需改脚本里的 NODE/PORT）
node test/store_test.js       # 存储层并发写测试
node test/api_test.js         # 新接口 + 静态托管集成测试
```

前端开发（另开终端，代理到 9599）：
```bash
cd web/app
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # 产物 web/app/dist
```

依赖：Node >= 20（本机用 v24.23.0）。后端零 npm 依赖；前端依赖在 `web/app/`（vue/router/pinia/vite）。

## Docker 部署

多阶段构建：容器内自动 `npm ci` + `npm run build` 编译前端，运行时镜像只带 `src/` + `plugins/` + `web/app/dist`，非 root（uid 10001）运行，data 卷持久化。

```bash
docker build -t zues-ting:0.2.0 .
docker run -d --name zues-ting --restart unless-stopped -p 17960:9528 \
  -e ADMIN_USER=admin -e ADMIN_PASS_HASH='scrypt$...' \
  -v /vol1/1000/docker/zues-ting/data:/app/data zues-ting:0.2.0
```

## 状态

- [x] 宿主核心 + 懒人插件（免登录三段 API，2026-12-15 实测：搜索/320集章节/m4a直链全通）
- [x] 在线听书网站（Vue3：发现/搜索/详情/播放器/书架，浏览器实测闭环全通）
- [x] 服务端存储（书架/进度/设置，原子写+串行锁）
- [x] 账号密码认证（Basic + scrypt 哈希，healthz 免认证）
- [x] lxserver gateway adapter（17957 全链路通）
- [ ] 插件管理控制台（有效性检测/GitHub 更新/启停/配置/日志 — 二期）
- [ ] 番茄插件（fanqie-lite-api + CENC 解密）

> 本项目仅供个人自托管自用。音源来自各平台非官方接口，随时可能失效。
