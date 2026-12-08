/**
 * scanProfileLinks（跨 profile link: 自建插件发现）与 setProfileBundle（跨 profile 启用）的自验测试。
 * 纯 Node 内置，无外部依赖；跑完自清理临时目录。
 */
import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { internal } from '../lib/index.js'

const failures = []
const check = (label, condition) => {
  if (condition === true) console.log(`  ok  ${label}`)
  else {
    failures.push(label)
    console.error(`FAIL  ${label}`)
  }
}

const base = mkdtempSync(join(tmpdir(), 'dsh-shared-tree-links-'))
// 布局：<base>/profiles/<profile>/ + <base>/profiles/node_modules（共享树根） + <base>/tools/<源>
const profilesDir = join(base, 'profiles')
const treeRoot = join(profilesDir, 'node_modules')
mkdirSync(treeRoot, { recursive: true })

// 两个自建插件源：alpha-tool（bundle）、beta-tool（bundle）；另加一个无 dsh 清单的纯库。
const makeSource = (dirName, extra = {}) => {
  const dir = join(base, 'tools', dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: dirName, version: '1.0.0', description: `source ${dirName}`, ...extra,
  }, null, 2))
  return dir
}
const alphaA = makeSource('alpha-tool', { dsh: { bundle: { patch: './x.yml' } } })
const alphaB = makeSource('alpha-tool-variant', { name: 'alpha-tool', version: '2.0.0', dsh: { bundle: { patch: './x.yml' } } })
const beta = makeSource('beta-tool', { dsh: { client: { platform: 'web' } } })
makeSource('plain-lib')
// entry id 冲突夹具：两个 link 插件的 patch yml 插同一个 id。
const withEntry = (dirName, id) => {
  const dir = makeSource(dirName, { dsh: { bundle: { patch: './x.yml' } } })
  writeFileSync(join(dir, 'x.yml'), `- insert:\n  - id: ${id}\n`, 'utf8')
  return dir
}
const dupA = withEntry('dup-a', 'test.entry')
const dupB = withEntry('dup-b', 'test.entry')
// solo-link：只在 alpha 声明的 bundle 插件，用于「跨 profile 登记到没有它的 delta」。
const solo = withEntry('solo-link', 'solo.entry')
// 树内组件夹具：tree-owner 与 tree-comp 声明同一 entry id（comp 是组件，登记应被拦，与启用无关）。
const makeTreePkg = (name, id) => {
  const dir = join(treeRoot, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name, version: '1.0.0', dsh: { bundle: { patch: './x.yml' } },
  }, null, 2))
  writeFileSync(join(dir, 'x.yml'), `- insert:\n  - id: ${id}\n`, 'utf8')
  return dir
}
makeTreePkg('tree-owner', 'tree.shared')
makeTreePkg('tree-comp', 'tree.shared')

// profile alpha：link 到 alphaA + beta，启用了 alpha-tool；profile beta：link 到 alphaB（同名不同路径 → 冲突）+ 纯库（应被过滤）。
const writeProfile = (name, dependencies, bundles) => {
  const dir = join(profilesDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${name}`, private: true, dependencies,
    dsh: { profile: { bundles } },
  }, null, 2))
}
writeProfile('alpha', { 'alpha-tool': `link:${alphaA}`, 'beta-tool': `link:${beta}`, 'solo-link': `link:${solo}` }, ['alpha-tool'])
writeProfile('beta', { 'alpha-tool': `link:${alphaB}`, 'plain-lib': `link:${join(base, 'tools', 'plain-lib')}` }, [])
writeProfile('gamma', { 'dup-a': `link:${dupA}`, 'dup-b': `link:${dupB}` }, ['dup-a'])
writeProfile('delta', {}, [])

try {
  console.log('== scanProfileLinks ==')
  const { rows, conflictNames } = internal.scanProfileLinks(treeRoot)
  check('纯依赖库被过滤，只收 6 条插件记录', rows.length === 6)
  check('同名冲突识别出 alpha-tool', conflictNames.includes('alpha-tool') && conflictNames.length === 1)
  const alphaInA = rows.find((row) => row.name === 'alpha-tool' && row.profile === 'alpha')
  check('alpha profile 的 alpha-tool 指向源 A 且已启用', alphaInA !== undefined
    && alphaInA.target === alphaA && alphaInA.enabled === true && alphaInA.kind === 'bundle')
  const alphaInB = rows.find((row) => row.name === 'alpha-tool' && row.profile === 'beta')
  check('beta profile 的 alpha-tool 指向源 B 且未启用、版本取 2.0.0',
    alphaInB !== undefined && alphaInB.target === alphaB && alphaInB.enabled === false && alphaInB.version === '2.0.0')
  const betaRow = rows.find((row) => row.name === 'beta-tool')
  check('beta-tool 识别为 client 且未启用', betaRow !== undefined && betaRow.kind === 'client' && betaRow.enabled === false)

  console.log('== setProfileBundle ==')
  const on = internal.setProfileBundle(treeRoot, 'alpha', 'beta-tool', true)
  check('启用 link: 自建插件成功', on.ok === true && existsSync(`${on.backupPath}`))
  const afterOn = JSON.parse(readFileSync(join(profilesDir, 'alpha', 'package.json'), 'utf8'))
  check('bundles 里出现 beta-tool，原有条目保留', afterOn.dsh.profile.bundles.includes('beta-tool')
    && afterOn.dsh.profile.bundles.includes('alpha-tool'))
  const off = internal.setProfileBundle(treeRoot, 'alpha', 'beta-tool', false)
  check('停用成功', off.ok === true)
  const afterOff = JSON.parse(readFileSync(join(profilesDir, 'alpha', 'package.json'), 'utf8'))
  check('停用后 bundles 不再含 beta-tool 且依赖未被误删',
    !afterOff.dsh.profile.bundles.includes('beta-tool') && afterOff.dependencies['beta-tool'] !== undefined)
  const missing = internal.setProfileBundle(treeRoot, 'no-such-profile', 'beta-tool', true)
  check('不存在的 profile 报错而非崩溃', missing.ok === false && typeof missing.error === 'string')

  console.log('== crossProfilePreflight ==')
  const dupOn = internal.crossProfilePreflight(treeRoot, 'gamma', ['dup-b'], true)
  check('link↔link 同 entry id 被拦（issue #470 盲区已补）', dupOn.ok === true && dupOn.problems.length === 1
    && dupOn.problems[0].includes('dup-a'))
  const unknownTarget = internal.crossProfilePreflight(treeRoot, 'gamma', ['no-such-pkg'], true)
  check('不可发现目标被拦', unknownTarget.ok === true && unknownTarget.problems.some((item) => item.includes('no-such-pkg')))
  const dupOff = internal.crossProfilePreflight(treeRoot, 'gamma', ['dup-b'], false)
  check('停用不做冲突检查、可发现目标放行', dupOff.ok === true && dupOff.problems.length === 0)
  const badProfile = internal.crossProfilePreflight(treeRoot, 'ghost', ['dup-b'], true)
  check('不存在的 profile 报 profile 错误', badProfile.ok === false && badProfile.error.includes('ghost'))

  console.log('== setPanelVisibility：跨 profile link 登记（根因修复）==')
  // solo-link 只在 alpha 声明；delta 没有它。旧实现会以「不在共享树里」skip，修复后应能登记。
  const reg = internal.setPanelVisibility(treeRoot, 'delta', ['solo-link'], true)
  check('跨 profile 登记 link 插件成功（changed 含 solo-link）', reg.ok === true && reg.changed.includes('solo-link'))
  const deltaManifest = JSON.parse(readFileSync(join(profilesDir, 'delta', 'package.json'), 'utf8'))
  check('delta 的 dependencies 写入 link: 目标', deltaManifest.dependencies['solo-link'] === `link:${solo.replace(/\\/g, '/')}`)
  check('登记不写 bundles（不加载）', !(deltaManifest.dsh?.profile?.bundles ?? []).includes('solo-link'))
  check('登记前备份存在', existsSync(join(profilesDir, 'delta', 'package.json.bak-shared-tree')))
  const regAgain = internal.setPanelVisibility(treeRoot, 'delta', ['solo-link'], true)
  check('重复登记幂等（kept，不再 changed）', regAgain.ok === true && regAgain.kept.includes('solo-link') && !regAgain.changed.includes('solo-link'))
  // panelReport 应能确认 link 插件在 delta 可见。
  const report = internal.panelReport(treeRoot, 'delta')
  const soloVisible = (report.linkPlugins ?? []).find((x) => x.name === 'solo-link' && x.profile === 'delta')
  check('panelReport 确认 solo-link 在 delta 可见', soloVisible !== undefined && soloVisible.visible === true)
  // 撤销：只撤本插件登记过的，且当前值仍是它。
  const revoke = internal.setPanelVisibility(treeRoot, 'delta', ['solo-link'], false)
  check('撤销登记成功', revoke.ok === true && revoke.changed.includes('solo-link'))
  const deltaAfter = JSON.parse(readFileSync(join(profilesDir, 'delta', 'package.json'), 'utf8'))
  check('撤销后 dependencies 不再含 solo-link', deltaAfter.dependencies?.['solo-link'] === undefined)

  console.log('== setPanelVisibility：组件检测不削弱（issue #470）==')
  // tree-comp 与 tree-owner 同 entry id；scanTree 按字母序，tree-comp 先 → 它是 owner，
  // tree-owner 是组件。即便都未启用，登记组件 tree-owner 也应被拦（纯看树内声明，不削弱）。
  const compReg = internal.setPanelVisibility(treeRoot, 'delta', ['tree-owner'], true)
  check('树内组件即便未启用也被拦（全量声明检测未削弱）',
    compReg.ok === true && !compReg.changed.includes('tree-owner')
    && compReg.skipped.some((s) => s.name === 'tree-owner' && s.reason.includes('issue #470')))
  // 同名多实现的 link 插件不自动挑选。
  const conflictReg = internal.setPanelVisibility(treeRoot, 'delta', ['alpha-tool'], true)
  check('同名多实现 link 插件登记被拦（要求人工消解）',
    conflictReg.ok === true && !conflictReg.changed.includes('alpha-tool')
    && conflictReg.skipped.some((s) => s.name === 'alpha-tool' && s.reason.includes('同名多实现')))

  console.log('== A：shadowsTree 只比实体，不比名字 ==')
  // epsilon 把 link: 直接指向共享树里的 tree-owner 目录本身（自指链接，同一实体）。
  writeProfile('epsilon', { 'tree-owner': `link:${join(treeRoot, 'tree-owner')}` }, [])
  const selfLink = internal.scanProfileLinks(treeRoot).rows
    .find((row) => row.profile === 'epsilon' && row.name === 'tree-owner')
  check('link 直指树内同一目录 → 不算遮蔽（修误报）', selfLink !== undefined && selfLink.shadowsTree === false)
  // zeta 用另一份同名实现（workspace 里的独立目录）→ 真遮蔽。
  const shadowSrc = withEntry('tree-owner', 'tree.shared')
  writeProfile('zeta', { 'tree-owner': `link:${shadowSrc}` }, [])
  const realShadow = internal.scanProfileLinks(treeRoot).rows
    .find((row) => row.profile === 'zeta' && row.name === 'tree-owner')
  check('同名但指向另一实体 → 仍标遮蔽', realShadow !== undefined && realShadow.shadowsTree === true)

  console.log('== C1：persistent 登记不被 dispose 回滚 ==')
  // 普通登记（缺省）：进 restore 台账 → restoreFromLedger 会回滚。
  internal.setPanelVisibility(treeRoot, 'delta', ['solo-link'], true)
  const ledgerFile = join(treeRoot, '.dsh-shared-tree-lifecycle.json')
  const ledgerNormal = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  check('缺省登记进 restore 台账（既有语义不变）',
    ledgerNormal.changes.some((c) => c.profile === 'delta' && c.kind === 'panel-dependencies'))
  // persistent 登记：不进台账。
  const persist = internal.setPanelVisibility(treeRoot, 'delta', ['dup-a'], true, { persistent: true })
  check('persistent 登记成功', persist.ok === true && persist.changed.includes('dup-a'))
  const ledgerPersist = JSON.parse(readFileSync(ledgerFile, 'utf8'))
  const dupAChanges = ledgerPersist.changes.filter((c) => c.profile === 'delta'
    && typeof c.after === 'string' && c.after.includes('dup-a'))
  check('persistent 登记不进 restore 台账（重启不回滚）', dupAChanges.length === 0)
  // 撤销通道仍在：expose=false 能精确撤掉 persistent 登记。
  const persistRevoke = internal.setPanelVisibility(treeRoot, 'delta', ['dup-a'], false, { persistent: true })
  check('persistent 登记仍可用 expose=false 撤销', persistRevoke.ok === true && persistRevoke.changed.includes('dup-a'))

  console.log('== D1：bundle 校验（纯库 / 仅 client 不能作为 profile bundle 启用）==')
  // 树内纯库：有 package.json 但没有任何 dsh 清单。
  const treeLibDir = join(treeRoot, 'tree-lib')
  mkdirSync(treeLibDir, { recursive: true })
  writeFileSync(join(treeLibDir, 'package.json'), JSON.stringify({ name: 'tree-lib', version: '1.0.0' }, null, 2))
  writeProfile('theta', {}, [])
  const libCheck = internal.crossProfilePreflight(treeRoot, 'theta', ['tree-lib'], true)
  check('树内纯库 enable 被拦且文案含 dsh.bundle',
    libCheck.ok === true && libCheck.problems.length === 1 && libCheck.problems[0].includes('dsh.bundle'))
  const clientCheck = internal.crossProfilePreflight(treeRoot, 'theta', ['beta-tool'], true)
  check('仅 client 包 enable 被拦且文案含 dsh.bundle',
    clientCheck.ok === true && clientCheck.problems.length === 1 && clientCheck.problems[0].includes('dsh.bundle'))

  console.log('== D2：可停用性（清单里的 npm 依赖名，停用放行、启用拦下）==')
  // eta 声明了一个普通 npm 依赖（不在树内、也无 link:）并把它的名字写进 bundles。
  writeProfile('eta', { 'some-npm-lib': '^1.0.0' }, ['npm-dep'])
  const npmOff = internal.crossProfilePreflight(treeRoot, 'eta', ['npm-dep'], false)
  check('停用清单里的 npm 依赖名：problems 为空',
    npmOff.ok === true && Array.isArray(npmOff.problems) && npmOff.problems.length === 0)
  const npmOn = internal.crossProfilePreflight(treeRoot, 'eta', ['npm-dep'], true)
  check('启用不可发现目标仍报不可发现',
    npmOn.ok === true && npmOn.problems.some((p) => p.includes('npm-dep') && p.includes('既不在共享树里')))

  console.log('== D4：幂等与顺序 ==')
  const alphaFile = join(profilesDir, 'alpha', 'package.json')
  const firstOn = internal.setProfileBundle(treeRoot, 'alpha', 'beta-tool', true)
  check('首次启用 changed=true', firstOn.ok === true && firstOn.changed === true)
  const bakPath = `${alphaFile}.bak-shared-tree`
  const bakMtime = statSync(bakPath).mtimeMs
  const textBefore = readFileSync(alphaFile, 'utf8')
  const again = internal.setProfileBundle(treeRoot, 'alpha', 'beta-tool', true)
  check('重复启用 changed=false', again.ok === true && again.changed === false)
  check('幂等启用不逐字改写 package.json', readFileSync(alphaFile, 'utf8') === textBefore)
  check('幂等启用不生成新的 .bak', existsSync(bakPath) && statSync(bakPath).mtimeMs === bakMtime)
  // 顺序：启用只追加到末尾，停用按原序移除。
  writeProfile('iota', {}, ['b-one', 'b-two', 'b-three'])
  const append = internal.setProfileBundle(treeRoot, 'iota', 'b-four', true)
  check('启用新包成功', append.ok === true && append.changed === true)
  const iotaManifest = JSON.parse(readFileSync(join(profilesDir, 'iota', 'package.json'), 'utf8'))
  check('新包追加在末尾，前三项相对顺序不变',
    JSON.stringify(iotaManifest.dsh.profile.bundles) === JSON.stringify(['b-one', 'b-two', 'b-three', 'b-four']))
  const removeMid = internal.setProfileBundle(treeRoot, 'iota', 'b-two', false)
  check('停用成功', removeMid.ok === true && removeMid.changed === true)
  const iotaAfter = JSON.parse(readFileSync(join(profilesDir, 'iota', 'package.json'), 'utf8'))
  check('停用后剩余条目保持原序',
    JSON.stringify(iotaAfter.dsh.profile.bundles) === JSON.stringify(['b-one', 'b-three', 'b-four']))

  console.log('== persistent：profile-bundles 台账语义 ==')
  const ledgerPath = join(treeRoot, '.dsh-shared-tree-lifecycle.json')
  const persistentOn = internal.setProfileBundle(treeRoot, 'delta', 'dup-a', true, { persistent: true })
  check('persistent 启用成功', persistentOn.ok === true && persistentOn.changed === true)
  const ledgerPersistent = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  check('persistent 启用不进 lifecycle 台账',
    !ledgerPersistent.changes.some((c) => c.kind === 'profile-bundles' && c.profile === 'delta'))
  const defaultOff = internal.setProfileBundle(treeRoot, 'delta', 'dup-a', false)
  check('缺省停用成功', defaultOff.ok === true && defaultOff.changed === true)
  const ledgerDefault = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  check('缺省（不带 options）写 lifecycle 台账',
    ledgerDefault.changes.some((c) => c.kind === 'profile-bundles' && c.profile === 'delta'))

  console.log('== 可解析性告警 ==')
  // delta 的 node_modules 里没有 dup-a 的链接（delta 的 dependencies 也不含它）：
  // 启用后宿主 readBundles 按名解析不到 → 非阻断 warning 提示先跑 link-plugin.ps1。
  // （不用 solo-link：前面 C1 段把它缺省登记进了 delta，那条 link: 让它已可解析。）
  const warnCase = internal.crossProfilePreflight(treeRoot, 'delta', ['dup-a'], true)
  check('目标 profile 无链接时 warnings 非空且提示 link-plugin.ps1',
    warnCase.ok === true && warnCase.problems.length === 0
    && warnCase.warnings.some((w) => w.includes('dup-a') && w.includes('link-plugin.ps1')))
  // 建好链接目录后告警消失。
  mkdirSync(join(profilesDir, 'delta', 'node_modules', 'dup-a'), { recursive: true })
  const resolvedCase = internal.crossProfilePreflight(treeRoot, 'delta', ['dup-a'], true)
  check('node_modules 链接建立后 warnings 为空',
    resolvedCase.ok === true && resolvedCase.warnings.length === 0)

  console.log('== 扫描等价性：显式 treeItems 与缺省扫描同结果 ==')
  const treeItemsManual = readdirSync(treeRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const manifest = JSON.parse(readFileSync(join(treeRoot, entry.name, 'package.json'), 'utf8'))
      const kind = manifest.dsh?.bundle !== undefined ? 'bundle' : manifest.dsh?.client !== undefined ? 'client' : 'library'
      return { name: entry.name, kind }
    })
  const withItems = internal.scanProfileLinks(treeRoot, treeItemsManual)
  const withoutItems = internal.scanProfileLinks(treeRoot)
  check('rows deepEqual', JSON.stringify(withItems.rows) === JSON.stringify(withoutItems.rows))
  check('conflictNames deepEqual', JSON.stringify(withItems.conflictNames) === JSON.stringify(withoutItems.conflictNames))
} finally {
  rmSync(base, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')
