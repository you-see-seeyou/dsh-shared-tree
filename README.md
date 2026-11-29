# dsh-shared-tree

管理 `<DSH_HOME>/profiles/node_modules` 这份**跨 profile 共享的插件树**，提供 `shared_tree` 工具与 App 内的侧边栏界面。

| action | 作用 |
|---|---|
| `status` | 树概况：包数、bundle 数、`@deepseek-ai` junction 健康、本 profile 已启用哪些 |
| `search` | 按关键字/类型/启用状态搜索树里的包 |
| `enable` / `disable` | 决定**当前 profile** 启用树里的哪些 bundle |
| `install` | 把 npm 包装进树（hoisted 构建 + 依赖闭包 + 只合并顶层目录） |
| `verify` | 逐包复核 sha256，报告版本漂移 / 内容变化 / 未登记 |

## App 界面

浏览器侧提供三处入口，都指向同一个**只读目录面板**（插件列表 + 搜索 + 过滤 + 刷新）：

1. **左侧边栏图标** → 点开后在**主列**展开完整列表（`main` 面板）。
2. **右侧边栏 tab**（原生右栏，`sidebarRightTabs` + `sidebar.right.pane.tab`）。

**列表只显示具备插件语义的包**：判据是包自带 `dsh.*` 清单（不是包名白名单），
所以 pnpm 按 hoisted 提升进来的纯依赖库（d3 / mermaid / codemirror …）会自动被过滤，
不进列表、不计入计数，只在顶部报一句"已隐藏 N 个纯依赖库"。
示例（某台开发机）：180 个顶层包 → 过滤 160 个依赖库 → 20 个插件 → 4 个 mnemon strategy 组件
收进 `dsh-mnemon` 之下 → **列表 16 行**（数字随树的实际内容变化，此处仅示意）。

组件子行没有独立开关（它们的 entry id 已由归属包提供，单独启用会重复插入 id 触发 issue #470），
开关由归属包状态 + profile patch 行控制。

### 点行行为（2026-11-27 精简后）

面板是共享树的**目录 + 跳转入口 + 升级入口**，不再自建详情页：

| 行类型 | 点击行为 |
|---|---|
| 独立 bundle（有 `dsh.bundle`、entry id 不归属别的包） | 先 `ensurePanelVisible()`（面板列不出就登记 `link:` 依赖），再跳官方 Plugins 页里该插件自己的配置面板（宿主 `pluginNavigation.openBundle`）；跳转失败给提示 |
| 组件（entry id 已由树内另一个 bundle 提供） | **不跳转**，提示「请在归属插件的设置页里切换」 |
| 仅 client 包（只有 `dsh.client`） | **不跳转**，提示「没有 bundle 配置页，请到官方 Plugins 页管理」 |

启用/停用、功能行开关、描述文档一律在**官方 Plugins 页**（或 `shared_tree` 工具）里做。

### 升级能力（2026-11-27 恢复，长期保留）

**版本检测是定时的，刷新不再扫描**（2026-11-27 改）：这是本插件唯一会打 registry 的动作，
每包两次 `pnpm view`、实测 3–7 秒/包，一次全量约 35–40 秒，所以**绝不放在刷新路径上**。

- **后台定时扫描**：Host 侧 `ctx.effect` 注册定时器，启动 5 秒后先扫一次，之后每
  **6 小时**一次（`scanIntervalMs` 可配，下限 60 秒）。结果落盘到
  `.dsh-shared-tree-updates.json`（`scannedAt` / `durationMs` / 每包 `current`/`latest`/`checks`）。
  扫描并发 3，同一时刻只允许一个。
- **界面读缓存**：打开/刷新面板只 `GET /updates`（实测 **1–2ms**），完全不碰 registry。
  顶部显示「N 个插件有新版本 · 扫描于 MM-DD HH:mm」；从未扫描过则提示「每 6h 自动扫一次」。
- **「立即检查」按钮**：`POST /updates` 触发一次真扫（约 35–40 秒），用于想马上确认。
- **可升级判据**：`latest` **严格大于** `current` 才算。相等＝已最新；更小＝当前装的是另一条
  来源（如 `dsh-douyin@0.3.2` 从 git commit 装，而 registry 只有 `0.0.1`），那是**降级方向，
  不给升级按钮**。版本不可解析时也不提供（保守）。
- **行内「升级」按钮**：只在可升级时出现，版本号旁显示 `→ v新版`；点击弹**确认弹窗**
  （精确版本锁定 + 影响面 + 依赖检查，`ok===false` 置灰）。
- **执行通道**：`POST /install`（`replace: true`）→ 四阶段进度卡（800ms 轮询
  `/install/progress`）→ 完成后 `POST /check-profiles` 逐 profile 验证 + 刷新列表 + 重读缓存。
  **成功后进度卡 6 秒自动收起**（结论落到通知区，卡上有「几秒后自动收起」提示）；
  **失败不自动收起** —— 错误必须留在界面上，只能手动「取消」关闭。

| 路由 | 作用 |
|---|---|
| `GET /dsh-shared-tree/updates` | 读定时扫描缓存（含 `scannedAt` / `upgradable` / `scanning` / `nextScanAt` / `intervalMs`） |
| `POST /dsh-shared-tree/updates` | 立即扫描一次（同一时刻只允许一个，重复请求 409） |

**依赖检查的两条判据修正**（否则升级按钮会被大面积错误置灰）：
1. `satisfiesRange` 支持 `||` 并联（如 `engines.node: "^22.19 || >=24"`）；旧实现把整串当不满足，
   本机 node 24.21.0 也被判不通过。
2. **宿主自带 peer 不再判"未安装"**：`react` / `react-dom` / `@deepseek-ai/*` 打进 `app.asar`，
   磁盘上本来就不存在；旧实现一律 `ok=false`，导致几乎每个插件的依赖检查都失败。
   现在标 `hostProvided: true / ok: null`（不拦），真第三方 peer（如
   `@huanlin/dsh-plugin-better-locale`）缺失仍会正确拦下。

已删除的界面能力（服务端路由与工具 action 保持不变，仍可经工具/HTTP 使用）：
行内「启用/关闭」「详情」「功能」按钮、行内功能行展开开关、自建详情页
（描述文档 / 功能开关 / 依赖检查 / 版本回滚 / 逐 profile 灰度 / 功能项覆盖 / 调试 七个区块）、
详情页「配置页」「加入插件面板」按钮、「校验」按钮、
生命周期「恢复到基线」按钮（状态条保留为只读）。

## 官方面板可见性（panel）

**根因**：官方 Plugins 面板的数据源是宿主 `pluginManager.readBundles()`，它的候选集合
**只来自 profile 清单**（`dsh.profile.bundles` ∪ `dependencies` ∪ 安装目录 ∪ 官方目录），
从不 readdir `profiles/node_modules`。所以共享树里放着的包、一旦没有进当前 profile 的清单
（从未启用过 / 被停用摘掉了名字），面板就再也列不出它——它"消失"了。

**默认行为（2026-11-27 起）**：共享树里处于**启用**状态的插件，默认自动登记进官方 Plugins
面板，用户无需手动执行任何登记动作。触发点：
- **启动补扫（存量）**：插件 apply 时异步扫一遍——当前 profile 已启用、但 `dependencies` 里
  还没有 `link:` 入口的独立 bundle，自动补登记；
- **启用/停用后（增量，对称）**：`/set` 与 `shared_tree enable/disable` 成功后自动登记；
- **点行跳转（兜底）**：客户端点独立 bundle 行时 `ensurePanelVisible()` 仍会先确认/登记。

登记机制与约束（沿用，不重做）：把包登记为当前 profile 的 `dependencies[name] = "link:<树内绝对路径>"`。
- 只写 dependencies，**绝不写 `dsh.profile.bundles`**——包不会被加载，停用/隔离语义不变；
- 面板因此能看到它（`installed: true / enabled: false`），可打开配置页、可在面板里自行启用；
- 只改**当前 profile**，其他 profile 与共享树目录零改动；
- 「组件」（entry id 已由树内另一个 bundle 声明，如 `dsh-mnemon-strategy-*`）与 client-only 包
  一律跳过——在面板里出现独立开关只会诱发 issue #470；
- 幂等：已是目标状态不重写文件；用户自己写的同名依赖绝不覆盖、绝不删除；
- 改前备份 `package.json.bak-shared-tree`，写入面板台账 `.dsh-shared-tree-panel.json`，
  并记进生命周期台账（停用插件时随还原一起回滚）。

**撤销尊重**：`shared_tree action=panel target=<包名> expose=false`（或 `POST /panel`）撤销后，
该包记进面板台账的 `revoked`，**启动补扫与启用/停用后的自动登记都不再碰它**，直到显式
`expose=true` 重新登记（同时清除撤销标记）。

手动入口（仍保留）：
- 工具：`shared_tree action=panel`（无 target=只读报告；`target=a,b expose=true|false` 执行登记/撤销）。
- HTTP：`GET/POST /dsh-shared-tree/panel`。
- **宿主清单在启动时读取：新登记的包需重启 DSH（或该 profile）后才能在官方面板看到。**

面板底部还有一个**只读分区**，列出本 profile 以 `link:` 本地路径安装的插件
（示例中为 3 条，通常含 `dsh-shared-tree` 自己），标 `linked` 徽标与原始路径。
分区内没有按钮，也**不计入** `total / plugins / components / libraries` 任何计数
（只多一个 `counts.linked`）；这些包物理上不在共享树里，启停请用 Plugins 页。

界面数据来自 Host 的只读路由 `/dsh-shared-tree/status`、`/lifecycle`、`/updates`、
`/impact`、`/install/progress`，写请求只有四个：`POST /panel`（登记面板可见性）、
`POST /updates`（立即扫描一次版本）、`POST /install`（升级）、`POST /check-profiles`（升级后验证）。
搜索与过滤、以及版本检测结果的日常读取全在浏览器内完成，不发网络请求打 registry。
启用/停用等写操作归官方 Plugins 页与 `shared_tree` 工具。

三处注册各自 try/catch：任何一处失败（例如宿主没有 `sidebarRightTabs`）只少一个入口，
不影响其他入口，也不影响工具本身。

## 典型用法

```
shared_tree action=status
shared_tree action=search kind=bundle
shared_tree action=install packages=["dsh-taskboard@0.10.0"]
shared_tree action=enable target=dsh-taskboard
shared_tree action=verify
shared_tree action=panel
shared_tree action=panel target=dsh-douyin,dsh-config-manager
```

## 为什么放在 profiles/node_modules

`profiles/<name>/` 的上一级就是 `profiles/`，Node 沿祖先链解析时会经过 `profiles/node_modules`。放在这里的包对所有 profile 都是"按名可见"的，不必各自安装。

它不是插件：这份目录里没有 `package.json`，也没有 `cordis.patch.yml`，只有一个 `.dsh-shared-tree.json` 清单（本插件的记账文件）。

## 安全边界

- **绝不写 `@deepseek-ai/*`** —— 那是 dsh 安装目录的 10 个 junction。
- **组合包整族进** —— `dsh-mnemon` 需要 18 个子包 + `zod`/`yaml`/`fflate`，install 算的是依赖闭包。
- **零 `@deepseek-ai` 依赖** —— Host 与客户端两侧都只用 Node 内置模块 / `react`。
  客户端尤其不 require `@deepseek-ai/dsh-client-*`：那些包会在版本间变化，且抛错的组件会让槽位直接空白。
- **界面写操作受限** —— 客户端写请求只有 `/panel`（面板登记）、`/updates`（立即扫一次版本）、
  `/install`（升级，覆盖式）、`/check-profiles`（升级后验证）；
  启用/停用、装包不在界面里做，归官方 Plugins 页与工具。
- **版本检测不打在刷新路径上** —— 扫描由 Host 定时器后台跑（默认 6h），结果落盘
  `.dsh-shared-tree-updates.json`；界面刷新只读缓存（1–2ms）。
- **HTTP 路由接入宿主准入校验** —— `/dsh-shared-tree/*` 的每条请求先过
  `ctx.connection.admit()`（宿主无该 API 时退回 `requestRejection()`），由宿主统一执行 Host/Origin fence、
  浏览器 cookie 认证与 API 凭据校验；宿主没有 `connection` 服务时才退回插件自己的同源 Origin 比较。
  三态语义：宿主明确拒绝 → 原样回 401/403；宿主明确放行 → 不再做 Origin 比较；
  判据不可用（无该服务 / 调用抛错）→ **仍走 Origin 兜底**，绝不把「探测失败」当放行。

`engines.dsh` 声明为 `>=0.2.2-rc.5 <0.3.0-0 || >=0.2.3-0 <0.3.0-0` —— 不能写 `>=0.2.3`：
真实 semver 的该写法不含预发布版，而当前 `latest` 仍是 `0.2.2-rc.5`、`0.2.3` 线只有 alpha，
写死会让插件在所有已发布版本上都判为不兼容（宿主会直接拒绝导入）。原因见 `docs/DETAIL.md`。

完整说明与已知限制见 [docs/DETAIL.md](docs/DETAIL.md)。

## 测试

```
npm test
```

- `test/shared-tree.test.mjs` —— Host 侧 88 项（工具 8 个 action + HTTP 通道 + `application` 语义 +
  `safetyNote` + 只读保证 + 面板可见性登记/撤销/组件拒登记/生命周期联动 +
  **默认登记：启用后自动登记、幂等、不覆盖用户依赖、启动补扫存量、跳过组件、撤销尊重** +
  **pnpm 输出解析 + 依赖检查（`\|\|` 并联、宿主自带 peer 不误判）** +
  **版本更新缓存：定时扫描落盘、只读回放、损坏降级、并发 409、可升级判据（严格大于、降级不算）**）。
- `test/client.test.mjs` —— 客户端契约 30 项（模块 id、槽位注册、locale 双语言对齐、inject 行为回归、
  竞态保护、类别过滤与工具同源、未知状态、可访问性、无硬编码配色、
  **精简契约：自建详情页与无关按钮不得复活（升级能力除外）、写请求白名单 /panel+/install+/check-profiles**、
  **升级能力契约：可升级判据、确认弹窗、进度轮询、并发检查+进度、成功后自动收起（失败不收起）**）。
- `test/lifecycle.test.mjs` —— 生命周期 13 项。
- `test/origin-guard.test.mjs` —— 同源 Origin 兜底 9 项（旧宿主无 `connection` 时的 CSRF 防护、无副作用）。
- `test/admission.test.mjs` —— 宿主准入 15 项（`requestRejection` 优先 / `admit` 兜底 / 401 与 403 不混 /
  拒绝对称 / **无服务与抛错时必须退回 Origin 兜底而非放行** / 两者并存以 `requestRejection` 为准）。

渲染后的视觉表现需要有浏览器才能确认；无浏览器控制时只能验证到契约层。
但「客户端半边是否被组合进页面、服务端发出的 bundle 是否确为本插件代码」可以实测：
见 `docs/DETAIL.md` 的「怎么确认界面真的被组合进页面」。