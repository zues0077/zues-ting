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

## Web 管理页

浏览器打开 `http://<网关地址>:9528/` 即可看到品牌封面页：服务状态、已加载插件卡片、接口速查。`/healthz` 免认证供探针；页面内插件详情走 Basic Auth（浏览器会弹密码框）。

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
```

依赖：Node >= 20（本机用 v24.23.0），零 npm 依赖。

## 状态

- [x] 宿主核心 + 懒人插件（免登录三段 API，2026-12-15 实测：搜索/320集章节/m4a直链全通）
- [x] Web 管理页/封面主题（品牌 Hero + 插件卡片 + 接口速查）
- [x] 账号密码认证（Basic + scrypt 哈希，healthz 免认证）
- [ ] 番茄插件（fanqie-lite-api + CENC 解密）
- [ ] 部署到 246
- [ ] lxserver gateway adapter

> 本项目仅供个人自托管自用。音源来自各平台非官方接口，随时可能失效。
