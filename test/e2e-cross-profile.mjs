/**
 * 端到端联调：用**真实包内容**（从本机共享树 junction 进临时树）+ 临时 profile，
 * 跑 shared_tree 工具的真实 execute 链路，验证跨 profile 启停的 4 条行为保证。
 *
 * 为什么不直接打真实 profile：那会改写用户的 profile 配置。这里用 junction 把真实包目录
 * 挂进临时树，包内容（package.json / cordis.patch.yml）与线上完全一致，但写入落在临时目录。
 *
 * 手工运行（不进 npm test，依赖本机共享树存在）：
 *   node test/e2e-cross-profile.mjs
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, internal } from '../lib/index.js'

const REAL_TREE = 'D:/DSH/data/profiles/node_modules'
/**
 * 参与联调的真实包：树内一个真 bundle + 一个纯依赖库。
 * 选 dsh-config-manager 而不是 dsh-shared-tree 自己——后者是 `link:` 依赖，物理上不在共享树里，
 * 拿它当"树内 bundle"会把夹具自身的假设搞错（曾因此产生 3 项假失败）。
 */
const REAL_BUNDLE = 'dsh-config-manager'
const REAL_LIBRARY = 'zod'

const failures = []
const check = (label, condition, detail) => {
  if (condition === true) console.log(`  ok  ${label}`)
  else {
    failures.push(label)
    console.error(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const base = mkdtempSync(join(tmpdir(), 'dsh-shared-tree-e2e-'))
const profilesDir = join(base, 'profiles')
const treeRoot = join(profilesDir, 'node_modules')
mkdirSync(treeRoot, { recursive: true })

/** 把真实包以 junction 挂进临时树（Windows 用 mklink /J，失败则深拷贝做兜底）。 */
const linkReal = (name) => {
  const src = join(REAL_TREE, name).replace(/\//g, '\\')
  const dst = join(treeRoot, name)
  try {
    mkdirSync(join(dst, '..'), { recursive: true })
    execFileSync('cmd', ['/c', 'mklink', '/J', dst, src], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const writeProfile = (name, dependencies, bundles) => {
  const dir = join(profilesDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${name}`, private: true, dependencies, dsh: { profile: { bundles } },
  }, null, 2)}\n`, 'utf8')
  return dir
}

try {
  const hasBundle = linkReal(REAL_BUNDLE)
  const hasLibrary = linkReal(REAL_LIBRARY)
  if (!hasBundle || !hasLibrary) {
    console.error(`跳过：本机共享树缺少 ${REAL_BUNDLE} 或 ${REAL_LIBRARY}（e2e 需要真实包）`)
    process.exit(0)
  }

  // 目标 profile：一个空 profile（用来验证跨 profile 启用），一个已有 npm 依赖名的 profile。
  writeProfile('target', {}, [])
  writeProfile('owner', { 'npm-dep': '^1.0.0' }, ['npm-dep'])

  console.log('== 工具链路：profiles 汇总（真实树）==')
  const registered = []
  const fakeCtx = {
    tools: { register: (tool) => registered.push(tool) },
    get: () => undefined,
    inject: () => () => {},
    effect: () => () => {},
    on: () => () => {},
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }
  apply(fakeCtx, { treeRoot })
  const tool = registered.find((item) => item.name === 'shared_tree')
  check('工具已注册', tool !== undefined)
  const run = (args) => tool.execute(args, { signal: undefined })

  const profilesOut = await run({ action: 'profiles' })
  check('profiles 在空树里给出明确空态，不抛错',
    typeof profilesOut === 'string' && profilesOut.includes('没有'), profilesOut)
  const statusOut = await run({ action: 'status' })
  check('status 在临时树上可执行且输出非空', typeof statusOut === 'string' && statusOut.length > 0)

  console.log('== 行为 1：只收真 bundle ==')
  const libEnable = await run({ action: 'enable', target: REAL_LIBRARY, profile: 'target' })
  check(`纯依赖库 ${REAL_LIBRARY} 被拒绝启用`, libEnable.includes('dsh.bundle'), libEnable)
  const afterLib = JSON.parse(readFileSync(join(profilesDir, 'target', 'package.json'), 'utf8'))
  check('被拒绝时目标 profile 的 bundles 未被改动', (afterLib.dsh.profile.bundles ?? []).length === 0)

  console.log('== 行为 2：停得掉已声明的 npm 依赖名 ==')
  const disableNpm = await run({ action: 'disable', target: 'npm-dep', profile: 'owner' })
  check('清单里的 npm 依赖名可以停用', disableNpm.includes('移出'), disableNpm)
  const ownerAfter = JSON.parse(readFileSync(join(profilesDir, 'owner', 'package.json'), 'utf8'))
  check('停用后 bundles 不再含 npm-dep', !(ownerAfter.dsh.profile.bundles ?? []).includes('npm-dep'))
  check('停用未误删 dependencies', ownerAfter.dependencies['npm-dep'] === '^1.0.0')

  console.log('== 行为 3：幂等与保序 ==')
  const first = await run({ action: 'enable', target: REAL_BUNDLE, profile: 'target' })
  check('首次启用成功', first.includes('已加入'), first)
  const snap1 = readFileSync(join(profilesDir, 'target', 'package.json'), 'utf8')
  const second = await run({ action: 'enable', target: REAL_BUNDLE, profile: 'target' })
  check('重复启用输出"已是目标状态"', second.includes('已是目标状态'), second)
  const snap2 = readFileSync(join(profilesDir, 'target', 'package.json'), 'utf8')
  check('重复启用未改写文件（逐字相同）', snap1 === snap2)

  console.log('== 行为 4：persistent（dispose 不回滚）==')
  const { restoreFromLedger } = await import('../lib/lifecycle.js')
  const report = restoreFromLedger(treeRoot)
  const revertedTarget = (report.reverted ?? []).some((item) => String(item).startsWith('target:'))
  check('跨 profile 启用未被 restore 回滚', revertedTarget === false, JSON.stringify(report.reverted))
  const afterRestore = JSON.parse(readFileSync(join(profilesDir, 'target', 'package.json'), 'utf8'))
  check('restore 后 target 仍启用该 plugin', (afterRestore.dsh.profile.bundles ?? []).includes(REAL_BUNDLE))

  console.log('== 行为 5：可解析性告警（真实包已在树内 → 不告警）==')
  check('共享树内的包启用时无解析告警', !first.includes('link-plugin.ps1'), first)

  console.log('== 内部一致性：真实树数据形状 ==')
  const scan = internal.scanProfileLinks(treeRoot)
  check('scanProfileLinks 返回 rows 数组', Array.isArray(scan.rows))
  // 复用 treeItems 必须与内部自己扫描得到完全一致（D5 修复的等价性保证）。
  const treeItems = internal.scanProfileLinks(treeRoot).rows
  const reused = internal.scanProfileLinks(treeRoot, treeItems.map((row) => ({ name: row.name, kind: row.kind })))
  check('scanProfileLinks 复用 treeItems 与缺省扫描同结果',
    JSON.stringify(reused.conflictNames) === JSON.stringify(scan.conflictNames))
  console.log('== 行为 6：树 = 插件统一入口（ensureTreeVisible 可见性解耦，t4 契约 K）==')
  const expose = internal.ensureTreeVisible(treeRoot, 'target')
  check('ensureTreeVisible 返回 ok', expose.ok === true)
  check('真 bundle 落进统一入口（首次 changed；已被 enable 默认登记则幂等 kept）',
    expose.changed.includes(REAL_BUNDLE) || expose.kept.includes(REAL_BUNDLE), JSON.stringify(expose))
  check('纯依赖库被跳过且写明「无独立功能页」',
    (expose.skipped ?? []).some((item) => item.name === REAL_LIBRARY && item.reason.includes('无独立功能页')),
    JSON.stringify(expose.skipped))
  const targetManifest = JSON.parse(readFileSync(join(profilesDir, 'target', 'package.json'), 'utf8'))
  check('登记后 dependencies 里可解析（link: 入口）',
    typeof targetManifest.dependencies?.[REAL_BUNDLE] === 'string'
      && targetManifest.dependencies[REAL_BUNDLE].startsWith('link:'))
  check('登记绝不写 dsh.profile.bundles（可见性与启用解耦）',
    (targetManifest.dsh.profile.bundles ?? []).length === 1
      && (targetManifest.dsh.profile.bundles ?? []).includes(REAL_BUNDLE))
  const exposeAgain = internal.ensureTreeVisible(treeRoot, 'target')
  check('幂等：第二次 changed 为空、命中项进 kept',
    exposeAgain.changed.length === 0 && exposeAgain.kept.includes(REAL_BUNDLE), JSON.stringify(exposeAgain))
  check('既有 15 项全部通过', failures.length === 0, JSON.stringify(failures))
} finally {
  rmSync(base, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')