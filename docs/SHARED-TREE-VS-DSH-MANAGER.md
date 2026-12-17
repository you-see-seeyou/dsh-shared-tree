# dsh-shared-tree × DSH Manager 0.3.31：冲突矩阵、对比与落地方案

> 生成：2026-12-16（t4/synthesis）。依据 t1（共享树源码审计）、t2（DSH Manager 0.3.31 逆向）、t3（实机只读取证）+ t4 补充抽查。
> 术语：**DSH Manager 0.3.31** = 第三方 Tauri 桌面应用（dshpm，`C:\Users\quanhe\DSH Manager\dsh-manager.exe`，数据目录 `%APPDATA%\dsh-plugin-manager`），**不是** DSH 官方 Plugins 面板/pluginManager。官方 pluginManager 仅作为共享树插件自身的依赖出现。
> 结论分级：**已证实冲突**（有实机证据）/ **潜在冲突**（代码+行为推断，给触发条件与验证步骤）/ **证据不足** / **无冲突**（已证实）。

## 0. 总判决

**当前实机状态：无致命冲突，共存是「互不感知的弱耦合 + 一个已实际发生的分叉点」。**
- Manager 不认识共享树：exe 内零 `link:` 处理逻辑、零共享树管理代码；它把每个 profile 当普通 pnpm hoisted 项目，装包只进 profile 本地 node_modules。
- 共享树通过 link: 依赖被 profile 间接消费；`@deepseek-ai` junction 10/10 完好，Manager 无直接写操作。
- **但**：共享树「expose/panel 登记」只写 dependencies，不跑 pnpm、不建 node_modules 链接、不更新 lockfile → apl_slt 已实际出现 *dependencies 与 lockfile/实体层分叉*（见矩阵 C1）。这是从 t2「弱耦合」结论必须上调的风险点。

---

## 1. 冲突矩阵

### C1. Manager 触发 pnpm install → 剪枝/重建共享树链接 【潜在冲突，优先级最高之一】

| 项 | 内容 |
|---|---|
| 证据 | ①t2：Manager install/remove/check_deps/fix_deps 均经 `pnpm.mjs`+`ELECTRON_RUN_AS_NODE` 在 profile 内跑 pnpm，写 pnpm-lock.yaml；②t4 抽查：apl_slt 最新 Manager pnpm 日志 `operation-RQYdlf`（11-26）显示 install 会把 link: 写进 lockfile 并在 node_modules 建链接；③t4 抽查：今天 9:29 `package.json.bak-shared-tree` 后 dependencies 里有 8 条共享树 link:（dsh-context/dsh-mnemon/dsh-taskboard/better-sidebar/super-kanban/prompt-rewriter 等），但 `pnpm-lock.yaml` 里只有 4 条 link:（全是 workspace 插件）、node_modules 里这 8 个包**均无实体链接**——package.json 与 lockfile 已分叉；④共享树树根刻意无 package.json/lockfile（防 pnpm 直跑），但 profile 层拦不住。 |
| 机制 | 本机实测（2026-11-23）：在 hoisted profile 里 pnpm install/add 会**剪掉 node_modules 里不在 lockfile/dependencies 的编外目录**，且 lockfile 只增不减。共享树 `scripts/link-plugin.ps1` 正因此选择「不跑 pnpm、手工 Junction 三件套」。 |
| 触发条件 | 用户在 Manager 里对这个 profile 执行 install / remove / check_deps / fix_deps（任一触发 pnpm 的操作）。 |
| 实际影响 | 两个方向：a) *偏良性*：pnpm 读到 dependencies 里的共享树 link:，把它们补进 lockfile 并建 node_modules 链接——反而「补全」了分叉；b) *破坏性*：用户或其它工具手工建的、未登记进 dependencies 的 node_modules Junction/目录被剪掉；lockfile 由不同大版本 pnpm 重写造成大 diff。 |
| 规避 | 共享树包一律走 expose/link: 登记进 dependencies（已在做）；不要在 profile node_modules 手工放 dependencies 之外的链接；Manager 操作前先 `shared_tree verify` 存档快照。 |
| 验证步骤（只读） | ①对比 `apl_slt\node_modules\<链接>` 的 CreationTime 与 `.plugin-manager\logs\operation-*\pnpm.log` 时间戳：链接创建时间≈pnpm 操作时间即证明由 pnpm 重建；②`Select-String pnpm-lock.yaml 'link:'` 对比 dependencies 的 link: 条目，判断分叉是否已被一次 install 收敛；③下次重跑 Manager install 前后各做一次 `Get-ChildItem node_modules` 快照 diff。 |

### C2. dependencies + dsh.profile.bundles 双写（谁后写谁赢）【潜在冲突】

| 项 | 内容 |
|---|---|
| 证据 | ①两工具都写 profile package.json 的 `dependencies` 与 `dsh.profile.bundles`（t1：index.js:2648/3200；t2：profile_io.rs/installer.rs）；②各自有备份：shared-tree `.bak-shared-tree`/`.bak-*-linkplugin` + `.dsh-shared-tree-lifecycle.json` 台账；Manager `package.json.bak-*` + `.plugin-manager/logs`。 |
| 关键差异 | shared-tree 的撤销只认**自己台账**里的 revoked 记录（t1 ④），不感知 Manager 的 remove/disable；且插件有「启动补扫自动登记」机制（t3：dshpm 日志可见它把 9 个包登记进官方面板）。 |
| 触发条件 | Manager remove/disable 一个 shared-tree 用 link: 登记的包，随后 profile 重启触发 shared-tree 补扫。 |
| 实际影响 | **「卸了又回来」**：Manager 从 dependencies/bundles 摘掉条目并跑 pnpm 清理 → 重启后 shared-tree 补扫把它重新登记 → 用户视角是卸载失效。反之，shared-tree 的 dispose 还原只回滚 `当前内容===after` 的条目，Manager 改过的会被跳过（不会覆盖 Manager 的操作），这一方向安全。 |
| 判定 | 单次并发写：后写者赢，均为整文件改写、无字段级合并——冲突概率低（两工具不会同时写），但**语义冲突（撤销不互通）概率高**，评级为潜在冲突（语义级）。 |
| 规避 | 在 Manager 里卸载前，先用 `shared_tree uninstall`（dry-run 预览）撤销登记；或给共享树插件的撤销逻辑增加对 `.plugin-manager/logs` / dependencies 缺失的感知（见 §4 方案B）。 |
| 验证步骤（只读） | 看 `apl_slt` 近 24h 的 `package.json.bak-*` 与 `.dsh-shared-tree-panel.json` 时间线（t4 已抽：`.bak-shared-tree` 2026-12-16 9:29:50，与 dshpm-run 日志、lifecycle.json 的 09:30 panel-dependencies 记录吻合，当前是 shared-tree 后写）。 |

### C3. 工具链 / registry / lockfile 版本分叉 【潜在冲突（低频）】

| 项 | 内容 |
|---|---|
| 证据 | t3：PATH node v24.21.0 + pnpm 11.8.0；Manager runtime node v27.0.0-alpha.0.3.0 + pnpm 12.29.0；t4 抽查：Manager 日志实际出现过 pnpm v11.28.5（runtime 版本与日志不完全一致，Manager 可能多套工具链）；store 两条链均解析到 `D:\.pnpm-store\v11`；Manager 强制写 `.npmrc registry=npmmirror`，shared-tree 缺省沿用 pnpm 配置。 |
| 触发条件 | 同一 profile 的 lockfile 被一个版本写、被另一个版本读（pnpm 12 写 → pnpm 11 读，或反之）；或两边 registry 不一致导致同一包解析到不同 tarball。 |
| 实际影响 | lockfile 格式兼容目前是前向兼容的（12 写的 11 多半能读），风险是语义差异（resolution 字段、补充字段）导致反复重写 lockfile；store v11 同库反而降低重复下载成本，基本无害。npmmirror 镜像延迟/版本不一致是小概率漂移源。 |
| 规避 | profile 层 pnpm 操作尽量固定由一方执行；Manager 的 npmmirror 与本机 PATH pnpm 的 registry 保持一致。 |
| 附注 | engines 校验三套口径不一致：Manager 用 allow/disallow_version 豁免表，shared-tree 用自写 satisfiesRange + `@deepseek-ai/*`/react 宿主豁免 + `DSH_VERSION` 环境变量（读不到按未知放行）。同一插件可能被一方放行、另一方拦截——属可用性不一致，非数据破坏。 |

### C4. 真实目录副本 vs link: 遮蔽 【无冲突（已证实）】

t3 遮蔽检查：8 个共享树插件在 11 个 profile 的 node_modules 中均无同名真实副本；apl_slt 的共享树包目前**连实体链接都没有**（仅 dependencies 登记，见 C1）；workspace 插件为 SymbolicLink/Junction 混用，功能等价。无遮蔽/多实现。（但 pnpm 新旧两种链接写法混存给第三方工具兼容性留隐患，t3 异常清单#2。）

### C5. `@deepseek-ai` junction 态度 【无冲突（已证实）】

Manager exe 内无 junction 管理逻辑（t2⑤）；共享树全程只读保护该 scope（t1：isProtectedScope:1426、destroyTree:416）；实机 10/10 junction 完好。唯一间接触碰：export/clone 时 skippedSymlinks 跳过符号链接、clone_profile 有 excludeNodeModules 参数——**导出包/克隆体里共享树插件会缺失（靠 link: 重新登记恢复），属可接受行为**，但要在「导出=完整备份」的心智里打折扣（潜在坑，非冲突）。

### C6. 生命周期还原（dispose/baseline） vs 外部管理器 【潜在冲突（低概率、影响可控）】

dispose 还原按台账 before/after，Manager 改过的条目自动跳过（t1③）；但 **restoreBaseline 会把基线后一切变更（含 Manager 写的 package.json/lockfile）一并回滚**，需 confirm。触发条件：用户在 Manager 操作后执行 `shared_tree lifecycle restore` 基线还原。规避：基线还原前确认 Manager 近期无 profile 变更；优先用台账级 restore 而非 baseline。

### C7. registry 安装 vs link: 安装（双轨并存）【无冲突（结构性互补）】

Manager=registry 安装进 profile 本地；shared-tree=link: 指向共享树，单份代码多 profile 复用。两者落在 dependencies 的不同条目上，互不覆盖。结构上互补而非竞争。

### C8. 启动方式 【无冲突（已证实）】

Manager `chcp 65001 && <cmd> --port <port> --profile <name> --no-open` + running_ledger + Get-CimInstance 存活检测 + 可 adopted 接管外部实例；shared-tree 只在 profile 进程内跑生命周期钩子。t3 时间线：9:25–9:30 的 package.json/panel/lifecycle 变更与 dshpm-run 日志自洽，无竞争写。

### C9. find_orphan_nodes / kill_orphans / clean_junk 【证据不足】

这些清理命令扫描孤儿 node 进程与垃圾包，理论上有误伤共享树内容或 link: 目标包的可能（t2⑤ 推断），但无实机触发证据。**验证方法**：只读模式下先跑 `scan_junk` 看它把哪些目录列为垃圾（不执行 clean），确认共享树/链接目标不在清单内再谈放行。

---

## 2. 功能对比表

| 维度 | dsh-shared-tree | DSH Manager 0.3.31 |
|---|---|---|
| 定位 | 共享插件树管理插件（DSH 进程内，HTTP /dsh-shared-tree/*） | 第三方多 profile 桌面管理器（Tauri/Rust，进程外） |
| 安装位置 | `<DSH_HOME>/profiles/node_modules`（单份）+ profile dependencies link: | 每 profile 本地 node_modules（pnpm hoisted，多份） |
| 启停 | enable/disable：当前 profile 走宿主 setBundleEnabled；跨 profile 直改 bundles（persistent） | install/remove/enable/disable + 启停 profile 实例（端口分配/账本） |
| 升级 | install replace（归档旧版到 cache/shared-tree-backup） | install_dsh_version / 市场 pack 下载（gh-proxy 镜像） |
| 卸载 | 四层清理（启用/登记/链接/树），默认 dry-run，归档失败即中止 | remove：改 package.json + 跑 pnpm（触发 C1） |
| 跨 profile | 核心能力：一份树服务多 profile（expose 批量登记） | 无（per-profile 隔离是其设计目标） |
| 可见性 | panel/expose 登记进官方面板 | 自己的 GUI + 它也在喂官方面板（间接） |
| 备份回滚 | .bak + 台账 + 基线 + restore 脚本，粒度细 | package.json.bak-* + .plugin-manager/logs + session zstd 备份 |
| 界面形态 | DSH Web GUI 插件面板 | 独立桌面 App（WebView2） |
| 工具链 | PATH pnpm（构建目录临时跑） | 自带 runtime node+pnpm + npmmirror |
| 对共享树 | 它自己就是管理者 | 零感知；export/clone 跳过 symlink |

---

## 3. 分工建议与操作纪律

**分工**：共享树（装/卸/升级/跨 profile 登记共享插件）↔ Manager（profile 生命周期：create/clone/export/import/启停实例/会话备份/垃圾清理）。registry 类插件装谁？——共享插件走共享树；profile 私有、重依赖原生编译或市场独有插件走 Manager。**不要用 Manager 的 remove 卸载共享树登记的包**（先 shared_tree uninstall）。

**操作纪律（可执行清单）**
1. 共享插件只经 `shared_tree` 装/卸/升级；profile 内不手工改 dependencies 的 link: 条目。
2. 在 Manager 执行任何会跑 pnpm 的操作（install/remove/fix_deps）之前：`shared_tree verify` 留快照；之后复查 `pnpm-lock.yaml` 的 link: 条目与 node_modules 链接数量（C1 验证步骤①②）。
3. 永远不在 profile 目录手工跑 `pnpm add/remove`（剪枝风险）；确需跑，跑完 `shared_tree verify` 修复漂移报告。
4. `lifecycle restore` 优先用台账级；`restoreBaseline` 前确认 Manager 近期无改动（C6）。
5. export/clone 的包不包含共享树内容（symlink 被跳过）——导入侧需重新 `shared_tree expose` 登记。
6. Manager GUI 卸载插件前，先确认该包 dependencies 值是否为 `link:D:/DSH/data/profiles/node_modules/...`；是则改走 shared_tree uninstall。

---

## 4. 共享树利用三档方案

### 方案A：立即可做（零代码）
1. **收敛 apl_slt 分叉**（C1 的 a 向，借 Manager/一次 pnpm install 或手工核对后补 lockfile）：让 8 条共享树 link: 进 lockfile 并建实体链接，消除「dependencies 有、lockfile 无」的漂移态。风险：pnpm 重写 lockfile 大 diff；回滚：package.json.bak-* + lockfile 副本 + `shared_tree verify`。
2. **把操作纪律 §3 写进 README/docs**，并给每条纪律配一个 verify 子命令提示。
3. **定期 `shared_tree verify` + panel 一致性对照**：`.dsh-shared-tree-panel.json` vs 各 profile dependencies，发现「登记了但实体缺失」即预警 C1。

### 方案B：需改插件（中等成本）
1. **撤销感知 Manager**：uninstall/补扫登记前探测 dependencies 里是否已被外部摘除（package.json 当前态 vs 自己台账），被摘除的不再自动补回——根治「卸了又回来」（C2）。改动点：setPanelVisibility/expose 的幂等判断 + 补扫逻辑。
2. **verify 增加「lockfile 分叉检测」**：对比 dependencies link: 条目与 pnpm-lock.yaml，输出待收敛清单（C1 预警自动化）。
3. **expose 提供实体链接选项**（可选 Junction 三件套，与 link-plugin.ps1 同路径），让不跑 pnpm 的用户也有实体解析路径。
4. 风险与回滚：均为加法逻辑 + dry-run 先行；回归用现有 7 个测试套件 + 新增 C1/C2 用例。

### 方案C：需与 DSH Manager 协作（低成本沟通/高上限）
1. **提需求：export/clone 保留 link: 元数据**（或导出 manifest 单列 shared-tree 依赖），导入侧一键重建。
2. **提需求：操作前 hook 或 docs 标注**——Manager 在 profile 有 `.dsh-shared-tree*.json` 时提示「该 profile 使用共享树，remove 建议先走 shared_tree uninstall」。
3. **提需求：orphan/junk 清理白名单**：把 `profiles/node_modules` 与共享树 link 目标列入默认排除。
4. 若 Manager 不响应：方案B 的插件侧防御已足够（补扫感知 + verify 分叉检测），Manager 只是失去便利性，不产生数据破坏。

---

## 5. 未验证项与下一步

| 项 | 现状 | 下一步（只读优先） |
|---|---|---|
| pnpm 剪枝对共享树链接的实际破坏 | 推断（11-23 实测在别处 profile） | 在测试 profile 复制 apl_slt 场景，跑一次 pnpm install 前后 node_modules diff |
| Manager kill_orphans/clean_junk 是否误伤 | 证据不足 | 只读跑 scan_junk/scan 看清单，不执行 clean |
| Manager runtime 多套 pnpm（日志 11.28.5 vs runtime 12.29.0） | 矛盾未解 | 查 `%APPDATA%\dsh-plugin-manager\runtime` 实际 pnpm 版本与日志对应关系 |
| pnpm 12 写 lockfile 被 PATH pnpm 11 读 | 推断兼容 | 测试 profile 单包验证 round-trip |
| shared-tree 补扫在 Manager remove 后是否真的重登记 | 代码+日志推断 | 复现：测试 profile 上 Manager remove → 重启 → 看 panel.json 是否回填（全程可回滚） |
| t1 报告中「DSH Manager 0.3.31 的官方 plugin_manager」表述 | 已废弃 | 本文档统一为「Manager 写 profile 字段」，官方 pluginManager 仅指宿主内置依赖 |

## 附：证据文件
- t2 逆向证据：`D:\dsh_workspace\dsh-shared-tree\_audit_dshpm\`（ascii_strings.txt / u16_strings.txt / exe 副本）
- t3/t4 实机抽查：apl_slt `package.json.bak-*` 时间线、`.plugin-manager/logs/operation-RQYdlf/pnpm.log`、`pnpm-lock.yaml` link: 条目、node_modules 链接类型与目标
- t1 源码证据：`lib/index.js` / `lib/lifecycle.js` / `scripts/link-plugin.ps1` 行号见上文引用
