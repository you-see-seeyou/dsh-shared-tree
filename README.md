# dsh-shared-tree

管理 `<DSH_HOME>/profiles/node_modules` 这份**跨 profile 共享的插件树**，提供 `shared_tree` 工具与 App 内的侧边栏界面。

| action | 作用 |
|---|---|
| `status` | 树概况：包数、bundle 数、`@deepseek-ai` junction 健康、本 profile 已启用哪些 |
| `search` | 按关键字/类型/启用状态搜索树里的包 |
| `profiles` | 汇总所有 profile 里 `link:` 本地路径安装的自建插件：来源 profile、启用态、同名多实现冲突、对共享树同名包的遮蔽（**按实体 realpath 判定**，link 直指树内同一目录不算遮蔽）。界面按插件聚合显示：一个插件一行，行内列出引用它的 profile（各 profile 的 link 只是引用，不是第二份副本） |
| `enable` / `disable` | 启用/停用 bundle。缺省作用于**当前 profile**（走 pluginManager）；带 `profile` 参数时直接改写该 profile 的 `dsh.profile.bundles`，目标可以是该 profile 的 `link:` 自建插件（不必在树里），组件冲突检查按目标 profile 自身已启用 bundle 计算（issue #470） |
| `install` | 把 npm 包装进树（hoisted 构建 + 依赖闭包 + 只合并顶层目录）。**装完立即登记为 `link:` 依赖**，所以新包即使未启用也可见、可跳转 |
| `expose` | **把树做成插件统一入口**：整树（省略 `target`）或子集登记为目标 profile 的 `link:` 依赖，使每个树内真插件都能跳到自己的功能页；只写 `dependencies`，不写 `bundles`（可见性与启用解耦）。组件 / 仅 client / 纯库逐条跳过并报原因 |
| `uninstall` | **卸载**（默认 dry-run，`confirm=true` 才落盘）：逐 profile 摘启用项、撤销**本插件写的** `link:` 登记、删指向树内的 `node_modules` 链接；树目录先归档到 `cache/shared-tree-backup/<pkg>@<ver>` 再删，同步摘树清单/updates 缓存并记历史。真实目录副本、registry 依赖、用户手写 `link:` 只报不删（manual 清单给出对应命令）；`profiles=` 限定联动范围，缺省全部 profile |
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

### 点行行为（2026-12-07 起：树 = 插件统一入口）

面板是共享树的**目录 + 跳转入口 + 启停入口 + 升级入口 + 卸载入口**，不自建详情页。

**跳转为什么会静默失效（根因，已实测）**：宿主 `pluginNavigation.openBundle(name)` 只做
`setView({kind:'package', name})`，详情页能否渲染取决于**页内 `available` 判据**：

```
available = packages.filter(p => !HIDDEN_BUNDLES.has(p.name)
    && (p.listedByDefault !== false || p.enabled || p.installed || rowsRunning(p))
    && (p.installed || p.official || p.error !== undefined))
openPkg = available.find(p => p.name === view.name)   // 找不到 → 静默退回列表
```

而 `packages` 来自宿主 `readBundles()`，其 `names` 只取
`dsh.profile.bundles ∪ profile.dependencies ∪ installAnchor.dependencies ∪ OFFICIAL_ON_DEMAND_CATALOG`，
其中 `installed = dependencies.includes(name)`。

**所以树里的包只要没进 profile 的 `dependencies`，`installed` 就是 false，第三段判据不成立，
`openBundle` 必然落空——点了没反应。** 实测 desktop profile：21 个树内插件里只有 6 个能跳。

| 行类型 | 点击行为 |
|---|---|
| 独立 bundle（有 `dsh.bundle`、entry id 不归属别的包） | **只在宿主确认「它现在就在面板里」时跳**。未登记 → 先登记 `link:` 依赖，然后给明确提示「已登记，请重开插件页/重启该 profile 后再打开详情」，**不跳**（见下节）；已登记 → 直接跳官方详情页。失败/读不到状态一律带原因与下一步动作的降级文案，不再静默 |
| 组件（entry id 已由树内另一个 bundle 提供） | **不跳转**，提示「请在归属插件的设置页里切换」。判据优先用 Host 的 `item.component`（entry id 所有权，**与启用状态无关**），再退回 `standaloneConflict`（启用敏感）——只用后者时归属包未启用会走错分支 |
| 仅 client 包（只有 `dsh.client`） | **不跳转**，明确提示「仅浏览器侧，没有独立功能页」 |

### 未登记时为什么不能直接跳（2026-12-11 修复：详情页空白）

**现象**：在别的 profile（如 `writing`）里，树内插件处于「已启用但未登记」状态时，点行会跳到
官方 Plugin 详情页，但页面内容为空。

**根因（两层）**：

1. 客户端的「登记状态读取」是坏的：旧实现读 `ctx.remote?.pluginManager`，而 `remote` 没有写进
   客户端 `inject`，cordis 对未注入服务取值会直接抛
   `cannot get property "remote" without inject`（App renderer 日志可复现：
   `[dsh-shared-tree] 读取官方面板清单失败 Error: cannot get property "remote" without inject`）。
   异常被吞成 `null` 后，代码把「读不到」当成「需要登记」，登记完仍返回「成功」并继续跳转。
2. 宿主详情页只渲染页内 `available` 里的包，而
   `available = … && (installed || official || error !== undefined)`；树内包既非官方也无 error，
   **没有 `dependencies` 入口（未登记）就渲染不出详情**。刚写进 `dependencies` 也不会立刻生效：
   插件页的清单在启动/挂载时读取，跳过去仍是旧快照。
   实测（2026-12-11 只读统计）：`writing` 有 8 个树内插件「启用但未登记」（旧判据误报为面板可见），
   `desktop` 有 3 个；这些正是「点进去空白」的全部候选。

**修法**：

- 登记状态改读 Host 自己的只读路由 `GET /dsh-shared-tree/bundle-state`（复用 `profileBundleState()`，
  与页内 `available` 的 `installed` 段、`HIDDEN_BUNDLES`、`listedByDefault` **同源**），
  不再依赖未注入的 `remote`；读不到（`unknown`）就**不猜也不跳**。
- `openOfficialConfig()` 只在 `listed`（本来就在面板里）时调 `pluginNavigation.openBundle`；
  `registered`（本次刚登记）/`failed`/`unknown` 都不跳，由行点击给原因与下一步动作。
- `panelReport`（`shared_tree action=panel`）的「官方面板可见」判据同步改成 `installed`，
  不再把 `dsh.profile.bundles` 里「仅启用」的包误报为可见。
- **已开启插件登记（`listed`）时的行为完全不变**：仍然点行即跳官方详情页。


### 统一入口：`shared_tree action=expose`（2026-12-07 新增）

把**树内全部真插件**一次性登记为目标 profile 的 `link:` 依赖，让它们无论是否启用都出现在
官方面板并**都能跳到自己的功能页**——可见性与启用状态彻底解耦。

- `shared_tree action=expose`：整树；`action=expose target=a,b`：只做子集。
- 只写 `dependencies`，**绝不写 `dsh.profile.bundles`**（不加载、不改变启用状态）。
- 组件、仅 client 包、纯库**逐条跳过并报原因**（「无独立功能页」），不静默略过。
- 复用 `setPanelVisibility` 的全部约束：幂等（已登记不重写）、不覆盖用户手写依赖、
  `expose=false` 撤销尊重、`.bak` 备份 + 面板台账。
- 实测（临时 profile + 真实包 junction）：`navigable` 由 **0 → 13**（13 个真 bundle 全部可达），
  8 个无独立功能页的包（4 client-only + 4 组件）被明确跳过。
- **`action=panel` 无 target 仍只读报告**，语义未变；批量登记只在 `expose`。

### 安装状态与就地启停（2026-12-07 新增）

每个包行显示徽标，数据**全部来自 Host**，客户端不自行推断：

| 字段 | 来源 | 含义 |
|---|---|---|
| `installed` | profile `package.json` 的 `dependencies` **键名**（任意 spec 形态：`link:`、registry 版本号都算） | 是否已登记（= 宿主 `readBundles` 的 `installed` 口径 `dependencies.includes(name)`） |
| `resolvable` | 三条任一：共享树 `<root>/<name>` 存在 / profile `node_modules` 里有 / `link:` 目标存在 | **按名真的解析得到**——启停开关的门禁判据 |
| `enabled` | profile `dsh.profile.bundles` | 是否已启用 |
| `listed` / `navigable` | `installed` + 包清单 `dsh.bundle.listedByDefault` + 宿主 `HIDDEN_BUNDLES` | 点行能否真的落到详情页（`navigable` 是 `listed` 的别名，`listed` 为权威字段） |

**徽标三态**（2026-12-07 方案A：登记 ≠ 可用，两个概念分开）：

| 徽标 | 条件 | 含义 |
|---|---|---|
| 已登记 | `installed=true` | dependencies 里有名字，能跳功能页 |
| 仅共享树 | `installed=false && resolvable=true` | **能用、能启用**；只是没登记 dependencies，所以暂时跳不了功能页。悬浮提示指向 `shared_tree action=expose target=<包名>` 补登记 |
| 未安装 | `resolvable=false`（罕见） | 既不在树里也解析不到，才提示先 `action=install` |

- **就地启停**：真 bundle 行有开关，走 `POST /set`（宿主原生 `setBundleEnabled`），
  成功后按返回的 `bundleState` 就地更新，不必整页刷新。
- **开关门禁是 `resolvable`，不是 `installed`**（2026-12-07 修正）：共享树在 `<profiles>/node_modules`，
  Node 沿祖先链对所有 profile 按名可见——树内包没登记 dependencies 也能启用
  （`dsh-taskboard` / `dsh-better-sidebar` 等正是这样在跑）。「未登记」只是不可跳转，
  不构成「不能启用」；只有真解析不到的包才拦下。
- `GET /dsh-shared-tree/bundle-state?profile=&target=` 只读查询上述字段，不写任何文件。

### 统一安装位置（2026-12-07 定案）

`install` / 升级的目标**始终是共享树根**（`<DSH_HOME>/profiles/node_modules`，可用 `treeRoot` 配置）。
装完立即对每个新包执行 `autoPinOne(..., { persistent: true })` 登记为 `link:` 依赖，
所以**新装插件即便没启用也会出现在树上并可见**（可见性与启用解耦）；
headless 等无 profile 场景跳过登记并在返回值 `note` 里说明，不抛错。

启用/停用、功能行开关、描述文档一律在**官方 Plugins 页**（或 `shared_tree` 工具）里做。

### 卸载（2026-12-08 新增：面板可视化，两段式）

树里**每一行**都有「卸载」按钮（含 client-only 与组件行——它们在面板里没有功能页，
卸载反而是唯一的清理通道）。点击分两段，绝不一点就删：

1. **第一击 = dry-run 预览**（`POST /uninstall`，`confirm: false`，服务端**一个文件都不动**）。
   弹窗摊开四层影响面：树层（将被删除 / 版本 / 归档路径）、profile 层（启用项、`dependencies`
   形态与将执行的动作、`node_modules` 链接形态）、**需人工处理**（真实目录副本、registry 依赖、
   用户手写的 `link:` —— 这些永远不自动做）、提醒（反向依赖、范围外 profile 残留）。
2. **第二击 = 确认**（同一路由 `confirm: true`）才真正落盘：先归档到
   `cache/shared-tree-backup/<pkg>@<ver>`，再删树目录、摘树清单与 updates 缓存，
   然后把弹窗原地变成结果摘要（归档路径 + 重启提醒 + 回滚通道）。列表随即刷新。

护栏与工具 `shared_tree action=uninstall` **完全同一实现**（`uninstallPackage`），
面板只是多一层可见性：受保护 scope 拒绝、同名多实现/遮蔽拒绝、归档失败即中止。
`profiles` 可传 `all`（缺省=全部）；全部失败才返回 400，部分成功仍 200 并逐项给出原因。

**覆盖四层，其中第 4 层只报告不执行**（2026-12-08 补）：

| 层 | 自动？ | 说明 |
|---|---|---|
| 共享树目录 + 树清单 + updates 缓存 | ✅ | 先归档到 `cache/shared-tree-backup/<pkg>@<ver>`，归档失败即中止 |
| profile `dsh.profile.bundles` 启用项 | ✅ | 所有 profile（缺省全量）逐条摘除 |
| profile `node_modules` 里指向树内的链接 | ✅ | 只删 realpath 落在共享树内的 junction/symlink |
| profile `cordis.patch.yml` 的 `- id: <pkg>` 配置覆盖 | ❌ 只报告 | 给出**精确行号**。文件里有大量人工注释，机械删块易破坏结构；且该覆盖里的 `dataDir` 之类常指向用户数据（登录态/账本），卸载绝不碰那些数据 |

`patchRefsOf(profileDir, pkg)` 只认非注释的 `- id: <pkg>` 行——很多 profile 会把「为什么加这条」
「怎么回滚」写成注释并提到包名，那些不是活的配置。

| 路由 | 作用 |
|---|---|
| `POST /uninstall` | `{ target, profiles?: 'all'\|'a,b'\|[..], confirm?: boolean }`，缺省 `confirm=false`（只读预览） |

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
**注意候选集合 ≠ 渲染**：页内还会按 `available = … && (installed || official || error !== undefined)`
过滤，树内包只可能靠 `installed`（`dependencies` 里有入口）入列；只在
`dsh.profile.bundles` 里启用、没有 `dependencies` 入口的包**仍然渲染不出来**（2026-12-11 实测）。

**默认行为（2026-11-27 起）**：共享树里处于**启用**状态的插件，默认自动登记进官方 Plugins
面板，用户无需手动执行任何登记动作。触发点：
- **启动补扫（存量）**：插件 apply 时异步扫一遍——当前 profile 已启用、但 `dependencies` 里
  还没有 `link:` 入口的独立 bundle，自动补登记；
- **启用/停用后（增量，对称）**：`/set` 与 `shared_tree enable/disable` 成功后自动登记；
- **点行跳转（兜底）**：客户端点独立 bundle 行时先读 `GET /bundle-state`（与页内
  `available` 同源）。已登记（`listed`）才跳详情页；未登记先登记并提示重开插件页/重启，
  **不跳**——旧快照里没有它，跳过去就是空白详情页。读不到状态（`unknown`）不猜也不跳。

登记机制与约束（沿用，不重做）：把包登记为当前 profile 的 `dependencies[name] = "link:<树内绝对路径>"`。
- 只写 dependencies，**绝不写 `dsh.profile.bundles`**——包不会被加载，停用/隔离语义不变；
- 面板因此能看到它（`installed: true / enabled: false`），可打开配置页、可在面板里自行启用；
- 只改**当前 profile**，其他 profile 与共享树目录零改动；
- 「组件」（entry id 已由树内另一个 bundle 声明，如 `dsh-mnemon-strategy-*`）与 client-only 包
  一律跳过——在面板里出现独立开关只会诱发 issue #470；
- 幂等：已是目标状态不重写文件；用户自己写的同名依赖绝不覆盖、绝不删除；
- 改前备份 `package.json.bak-shared-tree`，写入面板台账 `.dsh-shared-tree-panel.json`，
  并记进生命周期台账（停用插件时随还原一起回滚）。

**⚠ 面板登记 ≠ link: 安装（2026-11-30 定案）**：`panel` / `setPanelVisibility` 只写
`dependencies` 文本 + 台账，**不建 `node_modules` 链接、不写 `dsh.profile.bundles`、不跑 pnpm**。
所以「已登记」的插件在目标 profile 里仍可能 `require.resolve` 报 `MODULE_NOT_FOUND`、宿主不加载。
要让一个 workspace 自建插件真正在别的 profile 跑起来，需要**三件套**：
`dependencies` 的 `link:` 条目 + `dsh.profile.bundles` 里的包名 + `node_modules\<pkg>` 的实体链接。
用 `scripts/link-plugin.ps1 -Profile <name>[,<name2>…]`（支持 `-WhatIf` 预览、`-Undo` 回滚）一次做完；
它不跑 pnpm（hoisted 布局下 pnpm 会剪掉编外目录），改前备份 `package.json.bak-<stamp>-linkplugin`。

**跨 profile 登记 = 持久配置（2026-11-30 起）**：`link:` 自建插件也能登记（不必在共享树里，
目标按名字在所有 profile 的 link 声明中解析；同名多实现不自动挑选）。**显式带 `profile` 参数**
的登记（工具 `panel` / `enable`、`POST /panel`）视为用户的持久意图：
- **不记生命周期 restore 台账** → 本插件 dispose（DSH 重启 / 停用）**不会回滚**它；
- 撤销通道不变：`.bak-shared-tree` 备份 + 面板台账 + `expose=false` 精确撤销；
- 不带 `profile` 参数（作用于当前 profile）时语义完全不变：仍记台账、仍随停用还原。

背景：早期跨 profile 登记会被 dispose 一并 revert（实测 `.dsh-shared-tree-restore-report.json`
里出现 `reverted:["coding:panel-dependencies"]`），表现为"重启后面板里又看不到该插件"。

**跨 profile 启停的四条行为保证（2026-12-06 定案）**：`shared_tree action=enable|disable profile=<名>`
走的是直接改写该 profile 的 `dsh.profile.bundles`，与「当前 profile 走 pluginManager」是两条路径，
因此下面四条必须显式成立（都有自验用例钉住）：

1. **只收真 bundle**：启用前校验目标 `package.json` 有 `dsh.bundle`。纯依赖库、仅 `dsh.client`
   的包一律拒绝——它们进 `dsh.profile.bundles` 只会让宿主在 boot 时报错，且没有可停用的开关语义。
2. **停得掉**：只要名字已在该 profile 的 `dsh.profile.bundles` 里（精确或 `name/` 子条目），
   停用就必须放行——即便它既不在共享树里、也不是任何 profile 的 `link:` 插件。
   典型是 npm 依赖名（如 `@nanmicoder/dsh-agent-teams`）与 `@deepseek-ai/*` 子条目；
   旧实现把它们判成"不可发现"直接拒绝，导致**能启用不能停用**。
3. **幂等且保序**：已是目标状态时不写文件、不重做备份，返回 `changed: false`；
   启用只往数组末尾追加，已有条目的相对顺序原样保留（旧实现 `filter + push`
   会把被启用的条目挪到末尾，制造无意义的 diff）。
4. **持久**：跨 profile 启停视为用户的持久配置意图，**不记生命周期 restore 台账**——
   本插件 dispose（DSH 重启 / 停用插件）不会把它回滚。仍有 `.bak-shared-tree` 备份可手工恢复。

**可解析性告警（不阻断）**：启用时若目标 profile 里按名解析不到该包
（共享树里没有、`<profile>/node_modules` 里没有、`dependencies` 也没有指向存在的目录的 `link:`），
输出一条 `⚠` 提示先跑 `scripts/link-plugin.ps1`。这一条**对共享树内的包不会触发**——
共享树在 `<profiles>/node_modules`，沿祖先链对所有 profile 都按名可见。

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

- `test/shared-tree.test.mjs` —— Host 侧 106 项（工具 9 个 action + HTTP 通道 + `application` 语义 +
  `safetyNote` + 只读保证 + 面板可见性登记/撤销/组件拒登记/生命周期联动 +
  **面板可见性判据与宿主 available 同源（`visibleBasis: 'installed'`；只在 bundles 里启用不算可见，2026-12-11）** +
  **默认登记：启用后自动登记、幂等、不覆盖用户依赖、启动补扫存量、跳过组件、撤销尊重** +
  **pnpm 输出解析 + 依赖检查（`\|\|` 并联、宿主自带 peer 不误判）** +
  **版本更新缓存：定时扫描落盘、只读回放、损坏降级、并发 409、可升级判据（严格大于、降级不算）** +
  **`resolveBundlePage` 五态（bundle / client-only / component / library / missing）、
  `ensureTreeVisible` 只登记真 bundle 且跳过项带「无独立功能页」原因、幂等 `kept`、
  `installed`（dependencies 键名，任意 spec 形态）/`enabled`/`resolvable`（启停门禁）/
  `listed`/`listedByDefault`/`navigable` 字段、
  `GET /bundle-state` 只读（mtime 哨兵）、`POST /set` 的 `bundleState` 回传**）。
- `test/profile-links.test.mjs` —— 跨 profile `link:` 自建插件发现与启停 50 项
  （`scanProfileLinks` 过滤纯库/同名冲突/`shadowsTree` 只比实体、
  `setProfileBundle` 幂等与保序、`crossProfilePreflight` 的 bundle 类型校验/可停用性/
  可解析性告警/扫描等价性、跨 profile 登记与 `persistent` 台账语义）。
- `test/client.test.mjs` —— 客户端契约 36 项（模块 id、槽位注册、locale 双语言对齐、inject 行为回归、
  竞态保护、类别过滤与工具同源、未知状态、可访问性、无硬编码配色、
  **精简契约：自建详情页与无关按钮不得复活（升级能力除外）、写请求白名单 /panel+/set+/install+/check-profiles**、
  **升级能力契约：可升级判据、确认弹窗、进度轮询、并发检查+进度、成功后自动收起（失败不收起）**、
  **mcp-dkl 跳转行键盘可达（Enter/空格、空格 preventDefault、激活逻辑单点复用）、
  `profileLinks` 只读分区聚合契约**、
  **跳转降级三键中英对齐、client-only 分支不得调 openBundle、安装/启用双徽标与 `bundleState` 就地更新**、
  **登记状态只从 `GET /bundle-state` 读（不得读未 inject 的 `ctx.remote`）、只有 `listed` 才跳、刚登记/读不到/被拒都只给提示**）。
- `test/lifecycle.test.mjs` —— 生命周期 13 项。
- `test/origin-guard.test.mjs` —— 同源 Origin 兜底 9 项（旧宿主无 `connection` 时的 CSRF 防护、无副作用）。
- `test/admission.test.mjs` —— 宿主准入 14 项（`requestRejection` 优先 / `admit` 兜底 / 401 与 403 不混 /
  拒绝对称 / **无服务与抛错时必须退回 Origin 兜底而非放行** / 两者并存以 `requestRejection` 为准）。
- `test/e2e-cross-profile.mjs` —— 端到端联调 **23 项**（真实包 junction 进临时树 + 临时 profile，
  跑 `shared_tree` 真实 `execute`；含行为 1–5 的跨 profile 保证与行为 6「可见性与启用解耦」）。

渲染后的视觉表现需要有浏览器才能确认；无浏览器控制时只能验证到契约层。
但「客户端半边是否被组合进页面、服务端发出的 bundle 是否确为本插件代码」可以实测：
见 `docs/DETAIL.md` 的「怎么确认界面真的被组合进页面」。

**端到端联调（不进 `npm test`，依赖本机共享树）**：

```
node test/e2e-cross-profile.mjs
```

它用 junction 把**真实包**（`dsh-config-manager` + `zod`）挂进临时树、建临时 profile，
跑 `shared_tree` 工具的**真实 execute 链路**，依次验证上面四条行为保证 + 可解析性告警 +
`scanProfileLinks` 复用等价性，以及行为 6「可见性与启用解耦」（`ensureTreeVisible` 后
真 bundle 全部可达、组件与 client-only 被明确跳过）。写入全部落在临时目录，真实 profile 零改动。