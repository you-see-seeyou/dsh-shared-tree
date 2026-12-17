/**
 * dsh-shared-tree 浏览器侧的契约自验。
 *
 * 只验证「不依赖浏览器就能确证」的部分：模块 id、导出形态、槽位注册、
 * locale 注册、只读性（源码里没有写操作）、以及不 import Harness 客户端包。
 * 渲染结果本身无法在此环境验证，报告里会如实说明。
 *
 * 2026-11-27 精简后：客户端只剩「只读目录 + 刷新 + 跳官方配置页」。
 * 功能按钮与自建详情页已整体删除，这里同时钉住「不得复活」的契约。
 *
 * 运行：node test/client.test.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const PKG = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
const CLIENT_PATH = join(here, '..', 'lib', 'client.js')
const SOURCE = readFileSync(CLIENT_PATH, 'utf8')

let passed = 0
let failed = 0

/**
 * 跑一个用例。
 * @param {string} title 用例名。
 * @param {Function} body 用例体。
 */
async function test(title, body) {
  try {
    await body()
    passed += 1
    console.log(`  ✓ ${title}`)
  } catch (error) {
    failed += 1
    console.log(`  ✗ ${title}`)
    console.log(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 极简 React 桩：只需要工厂解构出来的那些 hook 名字存在。 */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useMemo: (factory) => factory(),
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
}

/**
 * 载入 client.js 并取回它声明的模块。
 * @returns {{ id: string, module: any }} 声明 id 与工厂返回值。
 */
function loadClientModule() {
  let declaration
  globalThis.window = {
    __ModuleLoader__: {
      load: (value) => { declaration = value },
    },
  }
  // client.js 通过 window.__ModuleLoader__.load 注册，不 export。
  // 用动态求值把它当作普通脚本来跑（与浏览器装载方式一致）。
  const factory = new Function('window', SOURCE)
  factory(globalThis.window)
  if (declaration === undefined) throw new Error('client.js 没有调用 window.__ModuleLoader__.load')
  const module = declaration.factory((request) => {
    if (request === 'react') return reactStub
    throw new Error(`意外 require('${request}')`)
  })
  return { id: declaration.id, module }
}

/**
 * 造一个记录注册的假客户端 ctx。
 * 关键：cordis 的客户端 Context 在**未 inject** 的服务上取值会抛
 * `cannot get property "x" without inject`，不是返回 undefined。
 * 这里如实模拟这个行为，才能压住那条真实发生的 bug。
 * @param {{ withRightTabs?: boolean }} [options] 是否提供 sidebarRightTabs。
 * @returns {any} 假 ctx。
 */
function fakeClientContext(options = {}) {
  const slots = { injected: [], registered: [] }
  const services = new Map()
  const localeCalls = []
  services.set('locale', {
    register: (ns, locale, dict) => { localeCalls.push([ns, locale, Object.keys(dict).length]); return () => {} },
    bind: () => (key) => `T:${key}`,
  })
  if (options.withRightTabs !== false) {
    services.set('sidebarRightTabs', {
      registered: [],
      register(descriptor) { this.registered.push(descriptor); return () => {} },
    })
  }
  const injected = options.withLocale === false ? [] : ['slots', 'locale']
  const effects = []

  /** 声明过的服务才可读，否则按 cordis 的行为抛错。 */
  const read = (key) => {
    if (!services.has(key)) throw new Error(`cannot get property "${key}" without inject`)
    return services.get(key)
  }

  const ctx = {
    slots: {
      inject: (key, factory) => {
        slots.injected.push(key)
        const value = factory()
        if (value !== null && typeof value === 'object' && typeof value.next === 'function') {
          let step = value.next()
          while (step.done !== true) step = value.next()
        }
      },
      register: (options_, Component) => { slots.registered.push({ options: options_, Component }) },
    },
    effect: (callback, label) => { effects.push(label); return callback() },
    inject: (deps, callback) => {
      const names = Array.isArray(deps) ? deps : [deps]
      if (!names.every((key) => services.has(key))) return undefined
      const face = { slots: ctx.slots, effect: ctx.effect }
      for (const key of names) face[key] = services.get(key)
      return callback(face)
    },
    slotsLog: slots,
    effects,
    services,
    localeCalls,
    get sidebarRightTabs() { return read('sidebarRightTabs') },
    get locale() { return read('locale') },
  }
  ctx.declaredInject = injected
  return ctx
}

console.log('dsh-shared-tree 客户端契约自验')
console.log('')

await test('模块 id 必须等于包名（否则 duplicate factory → web boot 失败）', () => {
  const { id } = loadClientModule()
  assert.equal(id, PKG.name)
})

await test('工厂返回 { inject, apply }，inject 声明 slots 与 locale', () => {
  const { module } = loadClientModule()
  assert.equal(typeof module.apply, 'function')
  assert.ok(Array.isArray(module.inject))
  assert.ok(module.inject.includes('slots'))
  // cordis 客户端上下文在未 inject 的服务上取值会抛错，所以 locale 必须声明。
  assert.ok(module.inject.includes('locale'))
  // sidebarRightTabs 必须**不**在 inject 里：放进会让缺少该服务的 profile 整体不激活。
  assert.ok(!module.inject.includes('sidebarRightTabs'), 'sidebarRightTabs 不能进 inject')
})

await test('不 import 任何 Harness 客户端包（避免版本漂移与槽位崩空）', () => {
  const requires = [...SOURCE.matchAll(/require\((['"])([^'"]+)\1\)/g)].map((m) => m[2])
  for (const request of requires) {
    assert.equal(request, 'react', `client.js 只应 require('react')，实际还有 ${request}`)
  }
})

await test('apply 注册三处入口：main(key) / sidebar.panellist(id) / 右栏 tab', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  module.apply(ctx)
  const names = ctx.slotsLog.registered.map((item) => item.options.name)
  assert.ok(names.includes('main'), '缺 main 面板')
  assert.ok(names.includes('sidebar.panellist'), '缺侧边栏图标')
  assert.ok(names.includes('sidebar.right.pane.tab'), '缺右栏 tab')
  // main 的 key 与 sidebar.panellist 的 id 必须相同，否则点图标打不开面板
  const main = ctx.slotsLog.registered.find((item) => item.options.name === 'main')
  const icon = ctx.slotsLog.registered.find((item) => item.options.name === 'sidebar.panellist')
  assert.equal(main.options.key, icon.options.id, 'main.key 必须等于 sidebar.panellist.id')
  assert.equal(typeof icon.options.label, 'function')
  assert.equal(typeof icon.Component, 'function')
  assert.equal(typeof main.Component, 'function')
})

await test('侧边栏图标有排位（order）且在合理区间', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  module.apply(ctx)
  const icon = ctx.slotsLog.registered.find((item) => item.options.name === 'sidebar.panellist')
  assert.equal(typeof icon.options.order, 'number')
  assert.ok(icon.options.order >= 0 && icon.options.order <= 100)
})

await test('右栏 tab 声明 kind/title/guide 且被注册', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  module.apply(ctx)
  assert.equal(ctx.sidebarRightTabs.registered.length, 1)
  const descriptor = ctx.sidebarRightTabs.registered[0]
  assert.equal(descriptor.kind, descriptor.id)
  assert.equal(typeof descriptor.title, 'function')
  assert.ok(Array.isArray(descriptor.guide) && descriptor.guide.length > 0)
  assert.match(descriptor.guide[0].description(), /\S/)
})

await test('locale 字典按 en/zh 两种语言注册到同一命名空间', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  module.apply(ctx)
  const locales = ctx.localeCalls.map((call) => call[1]).sort()
  assert.deepEqual(locales, ['en', 'zh'])
  const namespaces = new Set(ctx.localeCalls.map((call) => call[0]))
  assert.equal(namespaces.size, 1, '两个语言必须同属一个命名空间')
  for (const call of ctx.localeCalls) assert.ok(call[2] > 20, `字典 key 太少：${call[2]}`)
  const [first, second] = ctx.localeCalls
  assert.equal(first[2], second[2], 'en/zh 字典 key 数量必须一致')
})

await test('回归：未 inject 的服务被访问时必须走 try/catch，不得冒泡', () => {
  // 这条对应真实运行时出现过的两条 renderer 错误：
  //   [dsh-shared-tree] 文案注册失败 … cannot get property "locale" without inject
  //   [dsh-shared-tree] 右栏 tab 注册失败 … cannot get property "sidebarRightTabs" without inject
  const { module } = loadClientModule()
  const ctx = fakeClientContext({ withLocale: false, withRightTabs: false })
  const errors = []
  const originalError = console.error
  console.error = (...args) => { errors.push(args.join(' ')) }
  try {
    // locale 已声明在 inject 里 → 正常运行时不缺；这里模拟"真缺"的极端情况。
    module.apply(ctx)
  } finally {
    console.error = originalError
  }
  // 关键断言：apply 不能抛出；前两处入口仍要注册成功。
  const names = ctx.slotsLog.registered.map((item) => item.options.name)
  assert.ok(names.includes('main'), 'main 仍应注册')
  assert.ok(names.includes('sidebar.panellist'), '侧边栏图标仍应注册')
  assert.ok(!names.includes('sidebar.right.pane.tab'), '缺 sidebarRightTabs 时不应注册右栏 tab')
})

await test('sidebarRightTabs 存在时右栏 tab 通过 ctx.inject 注册', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  module.apply(ctx)
  assert.equal(ctx.services.get('sidebarRightTabs').registered.length, 1)
})

await test('en/zh 字典 key 完全对齐', () => {
  // 直接从源码里取两个字典对象并比较 key 集合（不经过 locale 服务）。
  const enBlock = SOURCE.slice(SOURCE.indexOf('en: {'), SOURCE.indexOf('zh: {'))
  const zhBlock = SOURCE.slice(SOURCE.indexOf('zh: {'), SOURCE.indexOf('},\n    }'))
  const keysOf = (block) => [...block.matchAll(/^\s{8}([a-zA-Z]+):/gm)].map((m) => m[1]).sort()
  const enKeys = keysOf(enBlock)
  const zhKeys = keysOf(zhBlock)
  assert.ok(enKeys.length > 20, `en key 太少：${enKeys.length}`)
  assert.deepEqual(enKeys, zhKeys, 'en/zh key 必须一一对应')
})

await test('slots 注册抛错时不连累其他入口', () => {
  const { module } = loadClientModule()
  const ctx = fakeClientContext()
  const originalInject = ctx.slots.inject
  let first = true
  ctx.slots.inject = (key, factory) => {
    if (first) { first = false; throw new Error('boom') }
    return originalInject(key, factory)
  }
  module.apply(ctx)
  const names = ctx.slotsLog.registered.map((item) => item.options.name)
  assert.ok(names.includes('sidebar.panellist'), '第一处失败后第二处仍应注册')
})

await test('写请求白名单：/panel（登记）+/set（行内启停，t3）+/uninstall（卸载）+ 升级通道 /install、/check-profiles、/updates', () => {
  const calls = [...SOURCE.matchAll(/postJson\(\s*('([^']+)'|`([^`]+)`)/g)].map((m) => m[2] ?? m[3])
  assert.ok(calls.length > 0, '客户端必须显式声明写请求路径')
  const allowed = new Set(['/panel', '/install', '/check-profiles', '/updates', '/set', '/uninstall'])
  for (const path of calls) {
    assert.ok(allowed.has(path), `不允许的写请求：${path}`)
  }
  // 升级通道必须真的被使用（2026-11-27 恢复的长期保留功能）。
  assert.ok(calls.includes('/install'), '升级必须走 POST /install')
  assert.ok(calls.includes('/check-profiles'), '升级完成后必须调 /check-profiles 出验证结果卡')
  assert.ok(calls.includes('/updates'), '「立即检查」必须走 POST /updates 触发一次服务端扫描')
  // t3：行内启停开关必须走 POST /set。
  assert.ok(calls.includes('/set'), '行内启停必须走 POST /set')
  // 卸载走 POST /uninstall：面板入口两段式都打这一条路由。
  assert.ok(calls.includes('/uninstall'), '卸载必须走 POST /uninstall')
  // 已删除的功能按钮对应的路由一个都不得再出现（升级相关与 /set 除外）。
  for (const gone of ['/rollback', '/set-profile', '/set-entry', '/set-row', '/lifecycle-baseline-restore', '/entries', '/debug', '/detail', '/rows']) {
    assert.ok(!SOURCE.includes(gone), `已删除的路由不得再出现：${gone}`)
  }
})

await test('安装/启用状态徽标与行内启停开关（t4 契约 H + 方案A 语义修正）', () => {
  const enBlock = SOURCE.slice(SOURCE.indexOf('en: {'), SOURCE.indexOf('zh: {'))
  const zhBlock = SOURCE.slice(SOURCE.indexOf('zh: {'), SOURCE.indexOf('},\n    }'))
  // 徽标文案键：中英都有。三态 = 已登记（installedTag）/ 仅共享树（treeOnlyTag）/ 未安装（notInstalledTag）。
  for (const key of ['installedTag', 'treeOnlyTag', 'treeOnlyHint', 'notInstalledTag']) {
    assert.ok(new RegExp(`\\b${key}:`).test(enBlock), `en 字典缺 ${key}`)
    assert.ok(new RegExp(`\\b${key}:`).test(zhBlock), `zh 字典缺 ${key}`)
  }
  // 就地更新必须使用 Host 回传的 bundleState（数据只来自 Host，不猜）。
  assert.ok(/results\?\.\[0\]\?\.bundleState/.test(SOURCE), '启停后必须读 results[0].bundleState 就地更新')
  // 方案A：开关门禁是 resolvable（按名解析得到），不是 installed —— 树内包未登记也能启用。
  assert.ok(/item\.resolvable !== false/.test(SOURCE), 'canToggle 必须用 resolvable 门禁（未登记≠不能启用）')
  // 只有真解析不到（resolvable === false）才拦下并提示先安装。
  assert.ok(/item\.resolvable === false/.test(SOURCE), '必须存在 resolvable===false 的分支条件（解析不到才拦）')
})

await test('降级文案三键中英对齐；client-only 分支不跳转（t4 契约 I）', () => {
  const enBlock = SOURCE.slice(SOURCE.indexOf('en: {'), SOURCE.indexOf('zh: {'))
  const zhBlock = SOURCE.slice(SOURCE.indexOf('zh: {'), SOURCE.indexOf('},\n    }'))
  // clientRowHint / componentRowHint 既有，clientOnlyPageHint 是本轮新增的「无独立功能页」降级键。
  for (const key of ['clientRowHint', 'componentRowHint', 'clientOnlyPageHint']) {
    assert.ok(new RegExp(`\\b${key}:`).test(enBlock), `en 字典缺 ${key}`)
    assert.ok(new RegExp(`\\b${key}:`).test(zhBlock), `zh 字典缺 ${key}`)
  }
  // onRowClick：真 bundle 分支跳 openOfficialConfig；client-only 兜底分支只给提示，绝不跳转。
  const start = SOURCE.indexOf('const onRowClick')
  const end = SOURCE.indexOf('/** 行悬浮提示', start)
  assert.ok(start > 0 && end > start, '定位不到 onRowClick 函数体')
  const block = SOURCE.slice(start, end)
  assert.ok(block.includes("openOfficialConfig(item.name)"), '真 bundle 分支必须尝试跳官方配置页')
  const hintAt = block.indexOf("fill('clientOnlyPageHint'")
  assert.ok(hintAt > 0, 'client-only 分支必须有专门文案')
  const clientBranch = block.slice(Math.max(0, hintAt - 300), hintAt + 120)
  assert.ok(!clientBranch.includes('openOfficialConfig'), 'client-only 分支不得调用 openOfficialConfig')
  assert.match(clientBranch, /setNotice/, 'client-only 点击必须给出明确提示')
})

await test('精简契约：自建详情页与无关功能按钮不得复活（升级能力除外）', () => {
  // 组件级死代码检查：这些组件/函数整体删除，任何引用都算复活。
  // ConfirmModal / JobCard / checkKindLabel 属升级能力，2026-11-27 恢复，不在禁止之列。
  for (const gone of ['DetailPanel', 'SmallSwitch', 'renderMarkdown', 'toneOf']) {
    assert.ok(!SOURCE.includes(gone), `已删除的组件/函数不得再出现：${gone}`)
  }
  // 按钮文案（中英字典 key）不得残留（升级相关 key 已恢复，不在禁止之列）。
  // 只扫字典区：job 对象的 detail 字段是升级进度卡的合法数据，不是文案 key。
  const dictSource = SOURCE.slice(SOURCE.indexOf('en: {'), SOURCE.indexOf('},\n    }'))
  for (const gone of [
    'enable', 'disable', 'rollback', 'detail', 'back', 'panelPin', 'panelPinned',
    'openConfig', 'rowsShow', 'rowsHide', 'lifeBaseline', 'verify', 'working', 'pendingTag',
    'tabDoc', 'tabUpgrade', 'tabVersion', 'tabProfiles', 'docSection', 'rowsSection',
    'featuresTitle', 'debugTitle', 'impactTitle', 'depsTitle', 'versionTitle',
  ]) {
    assert.ok(!new RegExp(`\\b${gone}:`).test(dictSource), `已删除的文案 key 不得残留：${gone}`)
  }
  // 按钮形态：刷新 + 检查更新 + 行内升级 + 弹窗取消/开始 + 进度卡关闭 + 首次引导「知道了」
  // + 行内卸载 + 卸载弹窗取消/确认，共 10 处；
  // 不得出现启用/停用、详情、功能展开等已删按钮。
  const buttons = [...SOURCE.matchAll(/h\('button'/g)]
  assert.equal(buttons.length, 10, `面板应有 10 个按钮（刷新/检查更新/行内升级/取消/开始/进度卡关闭/引导关闭/行内卸载/卸载取消/卸载确认），实际 ${buttons.length} 个`)
  assert.ok(SOURCE.includes("t('refresh')"), '必须有刷新按钮')
  assert.ok(SOURCE.includes("t('checkNow')"), '必须有立即检查按钮')
  assert.ok(SOURCE.includes("t('upgrade')"), '必须有行内升级按钮')
  assert.ok(SOURCE.includes("t('guideDismiss')"), '必须有首次引导的关闭按钮')
})

await test('首次启动引导契约：仅在树为空时出现，一次性，纯 UI 不碰 junction', () => {
  // 判据：data 到位（不闪）且 counts.total === 0。
  assert.ok(/const treeIsEmpty = data !== null && counts !== undefined && counts\.total === 0/.test(SOURCE), '空树判据必须等数据到位')
  assert.ok(SOURCE.includes('showEmptyGuide'), '需要 showEmptyGuide 计算')
  assert.ok(/guideDismissed !== true/.test(SOURCE), '用户已关闭后不得再显示')
  // 一次性：状态存在 localStorage，键名独立。
  assert.ok(SOURCE.includes('GUIDE_DISMISSED_KEY'), '需要本地存储键名常量')
  assert.ok(/localStorage\?\.getItem\(GUIDE_DISMISSED_KEY\)/.test(SOURCE), '读取已看过的标记')
  assert.ok(/localStorage\?\.setItem\(GUIDE_DISMISSED_KEY, '1'\)/.test(SOURCE), '关闭时写入已看过')
  // 读写都要吞异常：隐私模式下 localStorage 会抛，不能因此让面板崩或关不掉。
  assert.ok(/隐私模式|禁用存储/.test(SOURCE), '读取失败要有注释说明为何吞异常')
  assert.ok(/写不进去就只在本次会话里关掉/.test(SOURCE), '写入失败要有注释说明降级行为')
  // 内容要求：给出下一步命令 + 提醒重启。
  assert.ok(SOURCE.includes('shared_tree action=install packages='), '引导必须给出可照敲的命令')
  assert.ok(SOURCE.includes("t('guideRestart')"), '必须提醒重启 DSH')
  assert.ok(SOURCE.includes("t('guideBody')"), '必须说明下一步做什么')
  assert.ok(SOURCE.includes('data-empty-guide'), '引导要有 data 标记便于测试定位')
  // 安全边界：纯 UI，不创建 junction / 不写 @deepseek-ai / 不碰安装目录。
  const guideBlock = SOURCE.slice(
    SOURCE.indexOf('data-empty-guide') - 200,
    SOURCE.indexOf("t('guideRestart')") + 200,
  )
  assert.ok(!/postJson|getJson/.test(guideBlock), '引导块不得发任何请求')
  assert.ok(!/junction|@deepseek-ai/.test(guideBlock.replace(/\/\/.*$/gm, '')), '引导块代码不得操作 junction')
  assert.ok(SOURCE.includes('刻意不') || SOURCE.includes('安全边界'), '必须有注释解释为何不自动建 junction')
  // ensureTreeDir 等既有行为不变：服务端仍只有一处建树调用。
  const host = readFileSync(join(here, '..', 'lib', 'index.js'), 'utf8')
  assert.equal((host.match(/ensureTreeDir\(/g) ?? []).length, 1, 'ensureTreeDir 调用点不得增减')
})

await test('升级能力契约：可升级判据、确认弹窗、进度轮询、完成后刷新（与 38555d5 删除前同源）', () => {
  // 可升级判据：/deps?ver=latest 的 available===true 且 version !== 树内版本。
  assert.ok(SOURCE.includes('/deps?pkg='), '可升级判据必须走 /deps（registry 最新版本 + 依赖检查）')
  assert.ok(SOURCE.includes('&ver=latest'), '必须问 latest 版本')
  assert.ok(/deps\.available !== true/.test(SOURCE), 'registry 不可达时不得显示升级按钮')
  // 判据改为严格版本比较：只有 latest > current 才算可升级（相等是已最新，更小是降级方向）。
  assert.ok(SOURCE.includes('compareVersionStrings'), '必须用版本比较而非字符串不等')
  assert.ok(/return order > 0 \? deps : null/.test(SOURCE), '只有严格更新才返回升级信息')
  // 确认弹窗：精确版本锁定 + 影响面 + 依赖检查不通过置灰。
  assert.ok(SOURCE.includes('ConfirmModal'), '必须有确认弹窗组件')
  assert.ok(SOURCE.includes('affectedProfiles'), '弹窗必须展示"影响 N 个 profile"')
  assert.ok(SOURCE.includes('upgradeBlocked'), '依赖检查 ok===false 时开始按钮必须置灰')
  assert.ok(SOURCE.includes("useState(true)"), '精确版本锁定默认开启')
  // 执行通道：POST /install 总是覆盖（replace:true），四阶段进度轮询。
  assert.ok(SOURCE.includes('replace: true'), 'install 请求必须显式 replace:true（覆盖升级）')
  assert.ok(SOURCE.includes("['prepare', 'build', 'merge', 'verify']"), '四阶段顺序必须固定')
  assert.ok(SOURCE.includes('JobCard'), '必须有任务进度卡组件')
  assert.ok(SOURCE.includes('/install/progress'), '进度必须轮询任务接口')
  // 完成后：逐 profile 验证 + 列表刷新 + 清掉旧的可升级缓存。
  assert.ok(SOURCE.includes("postJson('/check-profiles'"), '升级完成后必须出逐 profile 验证结果')
  assert.ok(/setUpdates\(\{\}\)/.test(SOURCE), '升级完成后必须清掉旧的可升级缓存')
  // 行内升级按钮必须 stopPropagation，避免误触发行点击跳转。
  assert.ok(/event\.stopPropagation\(\); void openConfirm/.test(SOURCE), '升级按钮必须 stopPropagation')
  // 定时扫描架构：刷新只读缓存（不打 registry），只有「立即检查」才触发一次真扫。
  assert.ok(SOURCE.includes("getJson('/updates')"), '刷新必须只读定时扫描缓存 /updates')
  assert.ok(/postJson\('\/updates'/.test(SOURCE), '「立即检查」必须 POST /updates')
  // 刷新路径不得再逐包打 /deps。唯一允许的 /deps 调用在升级确认弹窗里（缓存缺该包时兜底取依赖检查），
  // 不是刷新路径 —— 所以这里断言"没有任何逐包扫描循环"，而不是"完全没有 /deps 字样"。
  assert.ok(!/for \(const item of targets\)[\s\S]{0,400}\/deps/.test(SOURCE), '不得再有逐包 /deps 扫描循环')
  assert.ok(!/checkProgress/.test(SOURCE), '逐包扫描进度状态必须删除')
  assert.ok(SOURCE.includes('scanMeta'), '要展示扫描元信息（上次扫描时间 / 下次时间）')
  assert.ok(SOURCE.includes('scannedAt'), '要显示"扫描于 时间"')
  assert.ok(SOURCE.includes('neverScanned'), '从未扫描时要有引导文案')
  assert.ok(SOURCE.includes('loadUpdates'), '必须有只读缓存的 loadUpdates')
  // 升级完成后要重新读缓存（版本已变，旧的"可升级"结论作废）。
  assert.ok(/setUpdates\(\{\}\)/.test(SOURCE), '升级完成后必须清掉旧的可升级缓存')
})

await test('升级成功后进度卡自动收起（失败不自动收起，结论落到通知区）', () => {
  const pollBody = SOURCE.slice(
    SOURCE.indexOf("getJson('/install/progress')") - 400,
    SOURCE.indexOf('}, 800)'),
  )
  // 自动收起只在 done 分支：必须有延时收起，且用 state==='done' 守卫（避免覆盖新一轮任务）。
  assert.ok(/JOB_AUTO_DISMISS_MS/.test(SOURCE), '必须有自动收起延时常量')
  assert.match(pollBody, /value\.state === 'done'/, '只有成功才走自动收起分支')
  assert.match(pollBody, /setTimeout\(/, '必须用延时收起（让用户看清逐 profile 验证结论）')
  assert.match(pollBody, /prev\.state === 'done' \? null : prev/, '收起前必须校验仍是 done 态（不误关新一轮任务）')
  // 失败态绝不自动收起：错误原因必须留在界面上让用户读。
  const doneBlock = pollBody.slice(pollBody.indexOf("value.state === 'done'"))
  assert.ok(!/value\.state === 'failed'[\s\S]{0,400}setTimeout/.test(pollBody), '失败分支不得自动收起')
  // 结论必须落到通知区（组件收起后仍有记录）。
  assert.match(pollBody, /setNotice\(\{[\s\S]*?tone: 'ok'/, '成功结论必须落到 notice（收起后不丢信息）')
  // 卡片上要提前告知会自动收起。
  assert.ok(SOURCE.includes('jobAutoDismissHint'), '进度卡要提示"几秒后自动收起"')
  assert.ok(SOURCE.includes('jobDoneHint'), '通知文案要说明列表已刷新')
})

await test('样式只用主题 token 或透明值，没有硬编码配色（图标除外）', () => {
  // 只扫真正承载样式的那两段：styles 对象 + <style> 模板。
  // 扫全文会把注释和文案里的 issue #470 之类编号误判成颜色。
  const stylesStart = SOURCE.indexOf('const styles = {')
  const stylesEnd = SOURCE.indexOf('function SharedTreePanel')
  const templateStart = SOURCE.indexOf("h('style', null, `")
  const templateEnd = SOURCE.indexOf('`),', templateStart)
  assert.ok(stylesStart > 0 && stylesEnd > stylesStart, '找不到 styles 对象')
  assert.ok(templateStart > 0 && templateEnd > templateStart, '找不到 <style> 模板')
  const css = SOURCE.slice(stylesStart, stylesEnd) + SOURCE.slice(templateStart, templateEnd)

  const hexColors = [...css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0])
  // 允许作为 token 缺省值的少量兜底色（#3b6ef5 / #fff，升级 UI 恢复后与删除前一致），其余不允许。
  const allowed = new Set(['#3b6ef5', '#fff'])
  const offending = hexColors.filter((value) => !allowed.has(value))
  assert.deepEqual(offending, [], `样式区出现硬编码颜色：${offending.join(', ')}`)
  assert.ok(!/rgba?\(\s*\d/.test(css.replace(/rgba\(127,\s*127,\s*127/g, '')), '不应出现硬编码 rgb 颜色')
  // 兜底：样式区必须真的引用了主题 token，否则上面的检查会变成空转
  assert.ok((css.match(/--dsw-alias-/g) ?? []).length > 10, '样式区应大量引用 --dsw-alias-* token')
})

await test('不写 DOM：没有 document./appendChild/querySelector 用法', () => {
  assert.ok(!/document\.(body|querySelector|getElementById|createElement)/.test(SOURCE))
  assert.ok(!/\.appendChild\(/.test(SOURCE))
})

await test('类别过滤与工具同源：一律按 kind 单字段判定', () => {
  // 界面若用 hasBundle/hasClient 各自判定，一个同时具备两者的包会同时出现在
  // "dsh.bundle" 与 "dsh.client" 两个类别里，而 `shared_tree action=search kind=`
  // 用的是单个 kind 字段 —— 两处结论会分叉。这里钉死界面必须用 kind。
  assert.ok(/item\.kind !== kind/.test(SOURCE), '类别过滤必须用 item.kind')
  assert.ok(!/kind === 'bundle' && item\.hasBundle/.test(SOURCE), '不得用 hasBundle 做类别过滤')
  assert.ok(!/kind === 'client' && item\.hasClient/.test(SOURCE), '不得用 hasClient 做类别过滤')
})

await test('竞态保护：load 必须 bump epoch（旧 Refresh 不得覆盖新状态）', () => {
  const loadBody = SOURCE.slice(SOURCE.indexOf('const load = useCallback'), SOURCE.indexOf('useEffect(() => { void load() }'))
  assert.match(loadBody, /\+\+epoch\.current/)
  assert.match(loadBody, /request !== epoch\.current/, 'load 必须校验 epoch 后再写入')
})

await test('读不到启用状态时按"未知"处理，而不是全显示未启用', () => {
  assert.ok(/stateKnown/.test(SOURCE), '需要 stateKnown 判断')
  assert.ok(/profileBundlesAvailable !== false/.test(SOURCE), '必须读 profileBundlesAvailable')
  assert.ok(/unknownTag/.test(SOURCE), '需要 unknownTag 文案')
})

await test('提醒与可访问性：aria-live、焦点环、描述限行', () => {
  assert.ok(/aria-live/.test(SOURCE), '通知区需要 aria-live')
  assert.ok(/focus-visible/.test(SOURCE), '需要 focus-visible 焦点环')
  assert.ok(/-btn:disabled/.test(SOURCE), '需要 disabled 样式')
  assert.ok(/-webkit-line-clamp/.test(SOURCE), '描述要限行数，避免挤压窄栏')
})

await test('alive 必须在挂载时重置（否则双挂载后一直卡在读取中）', () => {
  const effect = SOURCE.slice(SOURCE.indexOf('useEffect(() => {'), SOURCE.indexOf('const load = useCallback'))
  assert.match(effect, /alive\.current = true/, '挂载时必须把 alive 置回 true')
  assert.match(effect, /alive\.current = false/, '卸载时必须置 false')
})

await test('类别筛选不再有 library 选项，改用过滤说明', () => {
  // 纯依赖库在数据源就被过滤，列表里不会出现；因此类别下拉不该再提供"纯运行时库"。
  const selectBlock = SOURCE.slice(SOURCE.indexOf("value: 'all'"), SOURCE.indexOf("value: 'stateAll'"))
  assert.ok(!/value: 'library'/.test(selectBlock), '类别下拉不应再有 library 选项')
  assert.ok(!/t\('kindLibrary'\)/.test(SOURCE), '不应再渲染"纯运行时库"类别 badge')
  // 但要给出"过滤掉多少条"的可见说明
  assert.ok(/filteredNote/.test(SOURCE), '需要被过滤条数的说明文案')
  assert.ok(/counts\.libraries/.test(SOURCE), '说明必须读 counts.libraries')
  assert.ok(/componentsNote/.test(SOURCE), '需要归组组件条数的说明文案')
})

await test('组件渲染为归属行下的子行，且没有任何按钮', () => {
  // 子行来自 item.components（数据源已把组件从顶层摘掉）
  assert.ok(/item\.components/.test(SOURCE), '必须渲染 item.components')
  assert.ok(/styles\.childRow/.test(SOURCE), '需要子行样式')
  assert.ok(/fill\('componentOf'/.test(SOURCE), '子行要标注归属')
  assert.ok(/fill\('componentHint'/.test(SOURCE), '子行要说明为何不能独立启用')
  // 关键：子行里不能有任何按钮或写请求。
  const childStart = SOURCE.indexOf('components.map((child)')
  const childBlock = SOURCE.slice(childStart, SOURCE.indexOf('}))', childStart))
  assert.ok(!/h\('button'/.test(childBlock), '子行不得渲染按钮')
  assert.ok(!/postJson/.test(childBlock), '子行不得发写请求')
})

await test('搜索命中子项时仍能看到归属行', () => {
  // 组件不参与类别/状态过滤，但关键字命中子项应让归属行可见，否则搜 "scoped" 会找不到。
  const block = SOURCE.slice(SOURCE.indexOf('const visible = useMemo'), SOURCE.indexOf('const junction = data'))
  assert.match(block, /components\.some\(\(child\) => matchesText\(child\)\)/, '关键字需匹配子项')
})

await test('只读分区：渲染 linked 列表且区块内没有任何按钮', () => {
  // 分区数据来自 Host 的 data.linked（源自 listBundles().source 的 link: 条目）
  assert.ok(/data\?\.linked/.test(SOURCE), '必须读 data.linked')
  assert.ok(/linkedSection/.test(SOURCE), '需要 linkedSection 渲染函数')
  assert.ok(/t\('linkedNote'\)/.test(SOURCE), '分区要有只读说明')
  assert.ok(/t\('linkedTarget'\)/.test(SOURCE), '要显示 link: 目标路径')
  // 关键：只读 —— 分区内不得出现任何按钮或写请求。
  const start = SOURCE.indexOf('const linkedSection = ()')
  const end = SOURCE.indexOf('return h(\'div\', { style: styles.root }', start)
  assert.ok(start > 0 && end > start, '定位不到 linkedSection 函数体')
  const block = SOURCE.slice(start, end)
  assert.ok(!/h\('button'/.test(block), '只读分区不得渲染按钮')
  assert.ok(!/postJson/.test(block), '只读分区不得发写请求')
})

await test('只读分区不参与四个计数，只影响自己的条数', () => {
  // 顶部计数仍用 counts.total / counts.enabled；linked 只用于分区标题与说明
  const header = SOURCE.slice(
    SOURCE.indexOf("h('span', { style: styles.meta }"),
    SOURCE.indexOf("h('button'", SOURCE.indexOf("h('span', { style: styles.meta }")),
  )
  assert.ok(/counts\.total/.test(header) && /counts\.enabled/.test(header), '顶部计数口径不变')
  assert.ok(!/counts\.linked/.test(header), '顶部计数不得把 linked 算进来')
  assert.ok(/counts\.linked/.test(SOURCE) || /linked\.length/.test(SOURCE), '分区标题用 linked 自身条数')
})

await test('生命周期状态条契约：只读展示，状态必须在 SharedTreePanel 作用域内声明', () => {
  // 2026-11-27 实测：lifecycle 的 useState 被误插进别的组件 → 渲染期 ReferenceError → 整面板黑屏。
  const panelStart = SOURCE.indexOf('function SharedTreePanel')
  const panelBody = SOURCE.slice(panelStart)
  const stateAt = panelBody.indexOf('const [lifecycle, setLifecycle] = useState(null)')
  assert.ok(stateAt > 0, 'lifecycle 状态必须声明在 SharedTreePanel 内')
  const renderAt = panelBody.indexOf('lifecycle !== null')
  assert.ok(renderAt > stateAt, '渲染必须在状态声明之后')
  // 状态条数据来自 /lifecycle。
  assert.ok(SOURCE.includes("getJson('/lifecycle')"), '总览页必须拉取 /lifecycle')
  assert.ok(SOURCE.includes('data-lifecycle'), '状态条必须带 data 标记')
  // 精简后：只读展示，不得再有基线还原按钮。
  assert.ok(!/baselineArm/.test(SOURCE), '基线还原按钮已删除，不得残留状态')
  assert.ok(!/lifecycle-baseline-restore/.test(SOURCE), '基线还原路由不得再出现')
})

await test('面板可见性契约：登记状态只从 Host 的只读判据读，读不到不猜、不跳', () => {
  // 2026-12-11 实测：客户端上下文里 `ctx.remote` 未 inject → 取值直接抛
  // `cannot get property "remote" without inject`，旧实现吞成 null 后仍「登记 + 跳转」，
  // 于是跳到页内 available 判据落空的空白详情页。判据必须来自 Host 路由。
  assert.ok(SOURCE.includes("getJson(`/bundle-state?target="), '登记状态必须走 Host 的 GET /bundle-state')
  assert.ok(!SOURCE.includes('remote?.pluginManager'), '不得再读未 inject 的 ctx.remote（会抛 without inject）')
  assert.ok(!/hostCtx\?\.remote/.test(SOURCE), '不得从 hostCtx 直接取 remote')
  assert.ok(SOURCE.includes('ensurePanelVisible'), '跳转前必须有 ensurePanelVisible')
  assert.ok(SOURCE.includes("postJson('/panel'"), '登记必须走 /panel 路由')
  assert.ok(/async function openOfficialConfig/.test(SOURCE), '跳转必须异步（先确认/登记再跳）')
  assert.ok(SOURCE.includes("get?.('pluginNavigation')"), '必须懒取宿主 pluginNavigation 服务')
  assert.ok(SOURCE.includes('nav.openBundle('), '跳转必须走 pluginNavigation.openBundle')
  // 四态：只有 listed 才跳；registered / failed / unknown 都不跳（交给调用方给明确提示）。
  const fnStart = SOURCE.indexOf('async function openOfficialConfig')
  const fnEnd = SOURCE.indexOf('/** 行悬浮提示', fnStart)
  assert.ok(fnStart > 0 && fnEnd > fnStart, '定位不到 openOfficialConfig')
  const body = SOURCE.slice(fnStart, fnEnd)
  assert.match(body, /visibility\.state === 'listed'/, '只在 Host 判定 listed 时才调 openBundle')
  assert.match(body, /outcome: 'opened'/, '成功跳转要回传 opened')
  assert.match(body, /outcome: visibility\.state/, '其余三态原样回传，供调用方提示')
})

await test('行点击契约：独立 bundle 只在能渲染详情页时跳转；其余给明确提示、不跳', () => {
  // 独立 bundle：openOfficialConfig 内部先读 Host 判据，只有 opened 才不提示。
  assert.ok(SOURCE.includes('openOfficialConfig(item.name)'), '行点击必须先尝试跳官方配置页')
  assert.ok(/rowMain,\s*cursor:\s*'pointer'/.test(SOURCE), 'rowMain 必须 pointer + 可点')
  // 组件（entry id 归属别的插件）绝不能走官方跳转：它不该作为独立 bundle 出现。
  assert.ok(/item\.hasBundle === true && item\.standaloneConflict === undefined/.test(SOURCE), '只有独立 bundle 才跳转')
  // 自建详情页已删除：跳转失败 / 组件 / client-only 一律只给提示，不得回退到详情页。
  assert.ok(!/setDetailName/.test(SOURCE), '详情页状态已删除，不得残留')
  assert.ok(SOURCE.includes('componentRowHint'), '组件点击要有专门提示')
  assert.ok(SOURCE.includes('clientRowHint'), 'client-only 点击要有专门提示')
  assert.ok(SOURCE.includes('jumpDegraded'), '跳转失败要有提示文案')
  // 结果必须真的接到 openOfficialConfig 的返回值上，并且区分四种结局。
  assert.ok(/openOfficialConfig\(item\.name\)\.then\(\(result\) =>/.test(SOURCE), '必须处理跳转结果')
  const clickStart = SOURCE.indexOf('const onRowClick = (item) =>')
  const clickEnd = SOURCE.indexOf('/** 行悬浮提示', clickStart)
  const block = SOURCE.slice(clickStart, clickEnd)
  assert.match(block, /outcome === 'opened'/, 'opened 时静默（已跳转）')
  assert.match(block, /outcome === 'registered'/, '刚登记成功要单独提示，不能跳进旧快照的空白详情页')
  assert.match(block, /jumpRegistered/, '刚登记必须给「重开插件页/重启后查看」的明确提示')
  assert.match(block, /item\.installed === true && item\.navigable === false/, '已登记却不可导航时先拦截，不再重复写依赖')
  assert.match(block, /setNotice\(\{ tone: 'warn'/, '未跳转必须给 notice')
  assert.ok(!/if \(!opened\) setNotice/.test(block), '旧布尔返回值契约已废弃')
})

await test('mcp-dkl 跳转行键盘可达：tabIndex + onKeyDown，空格 preventDefault，与 onClick 同一激活函数', () => {
  // 行必须可聚焦（键盘 Tab 能到达）。
  assert.ok(/tabIndex: 0/.test(SOURCE), '跳转行必须 tabIndex: 0（可聚焦）')
  assert.ok(/onClick: activateDklEntry/.test(SOURCE), 'onClick 必须指向 activateDklEntry')
  assert.ok(/onKeyDown: onDklEntryKeyDown/.test(SOURCE), 'onKeyDown 必须指向键盘处理器')
  // 键盘处理器：Enter 与空格都触发；空格分支 preventDefault 防页面滚动；调用同一个 activate 函数。
  const handlerStart = SOURCE.indexOf('const onDklEntryKeyDown')
  const handlerEnd = SOURCE.indexOf('return h(\'div\', { style: styles.root }', handlerStart)
  assert.ok(handlerStart > 0 && handlerEnd > handlerStart, '定位不到键盘处理器')
  const handler = SOURCE.slice(handlerStart, handlerEnd)
  assert.match(handler, /event\.key === 'Enter'/, 'Enter 必须触发')
  assert.match(handler, /event\.key === ' '/, '空格必须触发')
  assert.match(handler, /event\.preventDefault\(\)/, '触发分支必须 preventDefault（空格防滚动）')
  assert.match(handler, /activateDklEntry\(\)/, '键盘触发必须走与 onClick 同一个 activate 函数')
})

await test('profileLinks 只读分区：无按钮无写请求，按 name 聚合并渲染 refs 徽标', () => {
  const start = SOURCE.indexOf('const profileLinksSection = ()')
  const end = SOURCE.indexOf('const onRowClick', start)
  assert.ok(start > 0 && end > start, '定位不到 profileLinksSection 函数体')
  const block = SOURCE.slice(start, end)
  // 只读：分区里不得有按钮，不得发任何写请求（/panel、/set 之类）。
  assert.ok(!/h\('button'/.test(block), '只读分区不得渲染按钮')
  assert.ok(!/postJson/.test(block), '只读分区不得发写请求')
  const codeOnly = block.replace(/\/\/.*$/gm, '')
  assert.ok(!codeOnly.includes('/panel') && !codeOnly.includes('/set'), '只读分区代码不得引用写请求路由')
  // 数据源是 Host 的 profileLinks，缺省空数组。
  assert.match(block, /data\?\.profileLinks \?\? \[\]/, '分区必须读 data.profileLinks')
  // 按插件名聚合：同名多条引用合成一行，实体数、冲突、遮蔽随聚合更新。
  assert.match(block, /new Map\(\)/, '必须用 Map 聚合')
  assert.match(block, /grouped\.has\(item\.name\)/, '必须按 name 聚合')
  assert.match(block, /entry\.targets\.add\(item\.target\)/, '聚合必须收集实体目标')
  assert.match(block, /entry\.refs\.push\(\{ profile: item\.profile, enabled: item\.enabled === true \}\)/, '聚合必须保留每条引用的 profile 与启用态')
  // 渲染：实体数徽标 + 每条引用一个 profile 徽标（启用的用高亮徽标）。
  assert.match(block, /fill\('profileLinksRefCount'/, '分区标题要显示引用总数徽标')
  assert.match(block, /fill\('profileLinksEntities'/, '每行要有实体数徽标')
  assert.match(block, /item\.refs\.map\(\(ref\) =>/, '每条引用要渲染成徽标')
  assert.match(block, /ref\.enabled \? styles\.badgeOn : styles\.badge/, '启用的引用要用高亮徽标')
})

await test('卸载入口：行内按钮 → dry-run 预览 → 确认才落盘（两段式，绝不一点就删）', () => {
  // 行内按钮指向 openUninstall（取预览），不是直接删。
  assert.ok(/void openUninstall\(item\.name\)/.test(SOURCE), '行内卸载按钮必须先取预览')
  // 第一段：confirm: false —— 服务端一个文件都不动。第二段：confirm: true 才落盘。
  const previewCall = SOURCE.slice(SOURCE.indexOf('const openUninstall'), SOURCE.indexOf('const runUninstall'))
  assert.ok(previewCall.length > 0, '定位不到 openUninstall')
  assert.match(previewCall, /postJson\('\/uninstall', \{ target: name, profiles: 'all', confirm: false \}\)/, '预览必须 confirm:false')
  const confirmCall = SOURCE.slice(SOURCE.indexOf('const runUninstall'), SOURCE.indexOf('// ── t3：就地启停开关'))
  assert.ok(confirmCall.length > 0, '定位不到 runUninstall')
  assert.match(confirmCall, /postJson\('\/uninstall', \{ target: name, profiles: 'all', confirm: true \}\)/, '确认必须 confirm:true')
  // 预览→确认的串联：确认按钮回调才触发落盘，取消只关弹窗。
  const renderBlock = SOURCE.slice(SOURCE.indexOf('purge !== null'), SOURCE.indexOf("t('hint')", SOURCE.indexOf('purge !== null')))
  assert.match(renderBlock, /h\(RemoveModal/, '必须渲染卸载弹窗')
  assert.match(renderBlock, /onConfirm: \(\) => void runUninstall\(purge\.name\)/, '确认按钮才触发落盘')
  assert.match(renderBlock, /onCancel: \(\) => setPurge\(null\)/, '取消只关弹窗、不动文件')
  assert.match(renderBlock, /state: purge/, '弹窗状态只来自 purge（单一数据源）')
  // 弹窗内容：预览态必须说明"还没改动任何文件"，并摊开树层/profile 层/需人工处理/提醒。
  const modal = SOURCE.slice(SOURCE.indexOf('function RemoveModal'), SOURCE.indexOf('function JobCard'))
  assert.ok(modal.length > 0, '定位不到 RemoveModal')
  for (const key of ['uninstallPreviewNote', 'uninstallTreeLayer', 'uninstallProfilesLayer', 'uninstallManualLayer', 'uninstallWarningsLayer']) {
    assert.ok(modal.includes(`t('${key}')`), `弹窗缺 ${key}`)
  }
  // 结果态：归档路径 + 重启提醒 + 回滚说明，不许只说"卸载了"。
  assert.match(modal, /uninstallArchived/, '结果必须显示归档路径')
  assert.match(modal, /uninstallRestart/, '结果必须提醒重启 profile')
  assert.match(modal, /uninstallRollback/, '结果必须说明回滚通道')
  // 只读保证：弹窗组件自身不发请求（预览/确认都由父级回调驱动）。
  assert.ok(!/postJson|getJson/.test(modal), 'RemoveModal 不得自己发请求')
  // 字典键存在（en/zh 对齐由既有用例保证）。
  for (const key of ['uninstall', 'uninstallHint', 'uninstallTitle', 'uninstallConfirm', 'uninstallClose']) {
    assert.ok(new RegExp(`\\b${key}:`).test(SOURCE), `字典缺 ${key}`)
  }
})

console.log('')
console.log(`${passed} 通过，${failed} 失败`)
if (failed > 0) process.exitCode = 1
