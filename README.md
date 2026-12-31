# 抖音视频下载工具（Cloudflare Pages 版）

粘贴抖音分享链接或整段分享文案，解析出无水印视频并下载；图文 / 实况图文帖也能解析，图片逐张保存、实况片段逐段保存。

这是从 Muse Space 版移植到 Cloudflare Pages 的版本，功能和界面与 Space 版一致，主要区别在存储方式（见下）。

在线地址：https://dytool.pages.dev （Cloudflare Pages 绑定本仓库，push 到 main 自动部署）

## 架构

```
浏览器 (React + Vite)
  ├─ POST /api/parse   → Pages Function：跑解析管线，返回作品信息
  ├─ GET  /api/image   → Pages Function：代理抖音图片 CDN
  ├─ localStorage      → 解析历史文字记录（只存在本机浏览器里）
  └─ IndexedDB         → 每条记录的封面 / 作者头像小图（blob）
```

- **没有数据库、没有 R2/D1、不需要任何绑定或环境变量。**
- **解析历史分两层存**（`src/api.ts` + `src/thumbs.ts`）：
  - **文字记录存 localStorage**：原始链接、标题、作者、统计（赞/评论/收藏/分享）、解析时间。最多保存最新 100 条，超出自动删最旧的；同一作品（按 awemeId）重复解析会刷新原记录，不重复占位。
  - **封面和头像存 IndexedDB**（小图 blob，按记录 id 索引）：localStorage 装不下 100 条的图，所以图片走 IndexedDB。删除单条 / 清空历史 / 记录被挤出 100 条上限时，对应缩略图一并删除。
  - **成果媒体不存**：图文图片、视频、实况片段都不落本地存储；点开历史记录时凭原始链接重新解析拿新媒体，解析结果只是临时展示。
  - **默认图兜底**：显示时优先用 IndexedDB 里存的封面/头像，其次用记录里的实时链接；存的图失效、丢失或加载失败时显示默认占位图（`src/StoredThumb.tsx`），不留破图。旧记录没有存过图时，打开历史会顺手补存一次。
  - 历史是**按浏览器 / 按设备**的：换手机、换浏览器、清浏览器数据，历史就没了，也不会跨设备同步。
- **下载是单次流式下载**（`src/App.tsx`）：一次请求一次传完、速度优先，不做分块下载；进度边收边数、粗粒度真实更新，直接显示在下载按钮上（`下载中 X/Y MB · N%`，拿不到总大小时显示已用秒数），不另加进度条、按钮下方不加大小小字行。同一次打开页面里已下载过的文件再次点下载会直接用已取到的内容，不重新传输。
- **解析管线**（`functions/_lib/parse.ts`，与 Space 版同一套逻辑）：
  - 主源自研解析（2026-12-31 起）：短链展开拿作品 ID 后直连抖音免登录详情接口（`api.amemv.com`），视频 / 图文 / 实况片段 / 原画直链都在服务端自己解析，不依赖第三方解析站；BugPk（`api.bugpk.com`）与星之阁降为兜底源，自研通道失败时才走它们；
  - 实况图文返回不完整（有图无片段）时自动重试，再换作品的标准链接（`www.douyin.com/video|note/<id>`）再试；
  - 全部失败时给统一的人话错误，不透传某个上游的原始报错；短链已失效会明确提示回抖音重新复制。
- **图片走代理**（`functions/api/image.ts`）：抖音图片 CDN 没有 CORS 头，浏览器直连拿不到；代理转发时还会剥掉 JPEG 里的 ICC 色彩描述段（带这段的图文截图在部分手机浏览器上会显示空白）。代理只允许抖音相关 CDN 域名，不是开放代理。
- **视频不走代理**：视频和实况片段是抖音 CDN 的直链（带 CORS `*`），浏览器直接预览和下载。
- **签名链接会过期**：历史记录里存的视频/图片地址是带签名的，过一段时间会失效。失效时点下载会自动重新解析一次再重试；图片显示不出来时点「重新获取图片」也会重新解析刷新（`refreshMedia`）。封面/头像不受此影响——它们已存进 IndexedDB，链接过期后历史列表照样有图。

## 本地开发

```bash
npm install
npm run build      # 构建前端到 dist/
npm run dev:cf     # 构建 + 用 wrangler pages dev 在本地跑完整站点（含 /api 函数）
```

只调前端界面可以用 `npm run dev`（Vite 开发服务器），但 `/api/parse`、`/api/image` 是 Pages Functions，Vite 下没有这两个接口，解析会报连不上——完整功能请用 `npm run dev:cf`。

类型检查：`npm run typecheck`

## 部署到 Cloudflare Pages（连 GitHub 自动部署）

1. 把本仓库推到 GitHub。
2. Cloudflare 控制台 → Workers & Pages → Create → Pages → Connect to Git，选择这个仓库。
3. 构建设置：
   - **Build command**：`npm run build`
   - **Build output directory**：`dist`
   - Framework preset 选 None / Vite 都可以，以上面两项为准。
4. 不需要配置任何 D1/R2/KV 绑定，也不需要环境变量。
5. 之后每次 push 到主分支，Cloudflare Pages 会自动构建部署。

`wrangler.toml` 里已写好项目名 `douyin-downloader` 和输出目录，也可以直接用 `npx wrangler pages deploy dist` 手动部署。

## 目录

```
index.html            入口页（#root）
src/
  main.tsx            React 入口（自建 QueryClient）
  App.tsx             全部界面（解析、结果、图文分页、历史页、流式下载进度）
  api.ts              前端 API 垫片：解析走 /api/parse，历史文字记录走 localStorage
  thumbs.ts           IndexedDB 封面/头像存储 + 默认占位图
  StoredThumb.tsx     封面/头像显示组件（存图优先，失效显示默认图）
  theme.css           样式（Tailwind v4）
functions/
  api/parse.ts        POST /api/parse
  api/image.ts        GET /api/image?url=...
  _lib/parse.ts       解析管线（BugPk 主源 / 星之阁备用 / ICC 剥离等）
wrangler.toml         Pages 配置
```

## 已知限制

- 解析主源是自研通道（直连抖音详情接口）；BugPk、星之阁只是兜底，2026-12-31 两家曾同时下线导致全线解析失败，自研通道上线后单家下线不再影响解析。抖音详情接口本身若改版或封禁 Cloudflare 出口，仍可能解析失败，届时兜底源顶上。
- 作品被作者删除、设为私密，或分享短链过期，都会解析失败，页面会给出相应提示。
- localStorage 容量有限（一般约 5MB）：文字记录里存的是链接和文字，100 条足够放；极端情况下存不下时会自动只保留较新的记录。封面/头像在 IndexedDB 里，不占 localStorage 容量；IndexedDB 不可用或存不下时，历史文字记录照常工作，图片位显示默认图。
- 请只下载你有权保存的内容，尊重原作者版权。
