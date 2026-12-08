/**
 * action=uninstall（uninstallPackage）自验测试。纯 Node 内置 + Windows junction；
 * 全部写入落在临时目录，跑完自清理。
 *
 * 覆盖：dry-run 零写入、四层清理（bundles/link: 登记/树内 nm 链接/树目录+清单+updates+历史）、
 * persistent（不进 lifecycle restore 台账）、护栏（@deepseek-ai、未知包、未知 profile、
 * 真实目录副本/树外链接/registry 依赖/用户手写 link: 只报不删）、反向依赖预警、
 * 同名多实现拒绝、回滚命令 + 归档还原。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, cpSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { internal } from '../lib/index.js'

const failures = []
const check = (label, condition, detail) => {
  if (condition === true) console.log(`  ok  ${label}`)
  else {
    failures.push(label)
    console.error(`FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const base = mkdtempSync(join(tmpdir(), 'dsh-uninstall-'))
// 审查 F7：archiveOldVersion 走 dshHomePath(...BACKUP_SUBPATH)，会把归档写进**真实**主目录
// （%DSH_HOME% 或 ~/.dsh），每跑一次就覆盖 cache/shared-tree-backup/demo-app@1.0.0 且不清理。
// 这里把 DSH_HOME 指到临时目录，结束时还原。
const previousDshHome = process.env.DSH_HOME
process.env.DSH_HOME = base

const profilesDir = join(base, 'profiles')
const treeRoot = join(profilesDir, 'node_modules')
mkdirSync(treeRoot, { recursive: true })

const writeProfile = (name, dependencies, bundles) => {
  const dir = join(profilesDir, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${name}`, private: true, dependencies, dsh: { profile: { bundles } },
  }, null, 2)}\n`, 'utf8')
  return dir
}
const readProfile = (name) => JSON.parse(readFileSync(join(profilesDir, name, 'package.json'), 'utf8'))
const mkTreePkg = (name, extra = {}) => {
  const dir = join(treeRoot, name)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
    name, version: '1.0.0', description: `demo ${name}`, dependencies: {}, dsh: { bundle: { patch: './x.yml' } }, ...extra,
  }, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'x.yml'), '- insert:\n  - id: demo.entry\n', 'utf8')
  return dir
}
const mkJunction = (link, target) => {
  mkdirSync(dirname(link), { recursive: true })
  execFileSync('cmd', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' })
}

try {
  // ── 夹具 ────────────────────────────────────────────────────────────
  const demoDir = mkTreePkg('demo-app')
  mkTreePkg('other-app', { dependencies: { 'demo-app': '1.0.0' } }) // 反向依赖预警用
  // 树外自建插件源（solo-link / 同名多实现的两个源）：必须建在树外，
  // 否则 scanProfileLinks 的 link: 目标解析不到（曾因建在树内又被删导致 3 项假失败）。
  const mkOutsidePkg = (dir) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      name: 'solo-link', version: '1.0.0', dsh: { bundle: { patch: './x.yml' } },
    }, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'x.yml'), '- insert:\n  - id: solo.entry\n', 'utf8')
    return dir
  }
  const externalDir = mkOutsidePkg(join(base, 'src', 'solo-link'))

  const p1 = writeProfile('p1', {}, ['demo-app'])
  const p2 = writeProfile('p2', {}, ['demo-app'])
  const p3 = writeProfile('p3', { 'demo-app': '1.0.0' }, ['demo-app'])
  writeProfile('p4', {}, [])
  writeProfile('p5', { 'solo-link': `link:${externalDir.replace(/\\/g, '/')}` }, [])

  // p1：本插件写的 link: 登记（走 setPanelVisibility，产生面板台账）+ 指向树内的 nm 链接。
  const reg = internal.setPanelVisibility(treeRoot, 'p1', ['demo-app'], true)
  check('夹具：p1 登记 link: 成功', reg.ok === true && reg.changed.includes('demo-app'))
  mkJunction(join(p1, 'node_modules', 'demo-app'), demoDir)
  // p3：宿主 pnpm 风格的真实目录副本。
  mkdirSync(join(p3, 'node_modules', 'demo-app'), { recursive: true })
  writeFileSync(join(p3, 'node_modules', 'demo-app', 'package.json'), '{"name":"demo-app"}')
  // p5：树外链接（另一份实现）。
  mkJunction(join(profilesDir, 'p5', 'node_modules', 'solo-link'), externalDir)
  // 预置 updates 缓存（验证卸载后摘除）。
  writeFileSync(join(treeRoot, '.dsh-shared-tree-updates.json'), JSON.stringify({
    scheme: 'dsh-shared-tree-updates/1', scannedAt: new Date().toISOString(), entries: { 'demo-app': { current: '1.0.0' }, kept: { current: '0.1.0' } },
  }), 'utf8')
  // 台账基线：夹具自身的 setPanelVisibility（缺省 persistent=false）会写一条 panel-dependencies。
  // 之后断言「uninstall 没有新增台账条目」时以此为基准。
  const ledgerPath = join(treeRoot, '.dsh-shared-tree-lifecycle.json')
  const ledgerBaseline = (() => {
    try { return (JSON.parse(readFileSync(ledgerPath, 'utf8')).changes ?? []).length } catch { return 0 }
  })()

  console.log('== 护栏 ==')
  check('@deepseek-ai scope 拒绝', internal.uninstallPackage(treeRoot, '@deepseek-ai/dsh-base').ok === false)
  check('包名不合法拒绝', internal.uninstallPackage(treeRoot, 'bad name!').ok === false)
  check('未知 profile 拒绝', internal.uninstallPackage(treeRoot, 'demo-app', { profiles: ['ghost'] }).ok === false)
  check('既不在树内也无人引用 → 拒绝', internal.uninstallPackage(treeRoot, 'no-such-pkg').ok === false)
  const beforeGhost = readProfile('p1')

  console.log('== dry-run：零写入，逐层报告 ==')
  const snap = {
    p1: readFileSync(join(p1, 'package.json'), 'utf8'),
    treeManifest: existsSync(join(treeRoot, '.dsh-shared-tree.json')) ? readFileSync(join(treeRoot, '.dsh-shared-tree.json'), 'utf8') : null,
  }
  const dry = internal.uninstallPackage(treeRoot, 'demo-app')
  check('dry-run ok', dry.ok === true && dry.dryRun === true)
  check('dry-run：p1 的 package.json 逐字未动', readFileSync(join(p1, 'package.json'), 'utf8') === snap.p1)
  check('dry-run：树目录仍在', existsSync(demoDir))
  check('dry-run：p1 的 nm 链接仍在', existsSync(join(p1, 'node_modules', 'demo-app')))
  check('dry-run：树层报 planned-remove', dry.tree.dirAction === 'planned-remove' && dry.tree.version === '1.0.0')
  const p1row = dry.profiles.find((row) => row.profile === 'p1')
  check('dry-run：p1 三层全部 planned', p1row.bundle.action === 'planned-disable'
    && p1row.deps.action === 'planned-revoke' && p1row.nm.action === 'planned-remove')
  const p2row = dry.profiles.find((row) => row.profile === 'p2')
  const p3row = dry.profiles.find((row) => row.profile === 'p3')
  const p4row = dry.profiles.find((row) => row.profile === 'p4')
  check('dry-run：p2 只报停用', p2row.bundle.action === 'planned-disable' && p2row.deps.kind === 'none' && p2row.nm.kind === 'none')
  check('dry-run：p3 registry 依赖与真实目录报 manual，不动', p3row.deps.action === 'manual' && p3row.nm.action === 'manual')
  check('dry-run：p4 无残留', p4row.bundle.enabled === false && p4row.deps.kind === 'none' && p4row.nm.kind === 'none')
  check('dry-run：manual 汇总含 registry remove 指引与真实目录警示',
    dry.manual.some((item) => item.detail.includes('pnpm remove'))
    && dry.manual.some((item) => item.detail.includes('真实目录副本')))
  check('dry-run：反向依赖预警（other-app 依赖 demo-app）', dry.warnings.some((w) => w.includes('other-app')))
  check('dry-run：没有 profile 被误改（ghost 检查后 p1 仍原样）', readProfile('p1').dsh.profile.bundles.join() === beforeGhost.dsh.profile.bundles.join())

  console.log('== confirm=true：四层落盘 ==')
  const done = internal.uninstallPackage(treeRoot, 'demo-app', { confirm: true })
  check('confirm ok 且非 dry-run', done.ok === true && done.dryRun === false)
  check('① 树目录已删', !existsSync(demoDir))
  check('② 树清单已摘除 demo-app', !(JSON.parse(readFileSync(join(treeRoot, '.dsh-shared-tree.json'), 'utf8')).packages ?? []).some((p) => p.name === 'demo-app'))
  const updates = JSON.parse(readFileSync(join(treeRoot, '.dsh-shared-tree-updates.json'), 'utf8'))
  check('③ updates 缓存摘除 demo-app 且保留 kept', updates.entries['demo-app'] === undefined && updates.entries.kept !== undefined)
  check('④ 归档存在且含 package.json', done.tree.archivedPath !== null && existsSync(join(done.tree.archivedPath, 'package.json')))
  check('⑤ 历史记录 kind=uninstall、to=null', (() => {
    try {
      const history = JSON.parse(readFileSync(join(treeRoot, '.dsh-shared-tree-history.json'), 'utf8'))
      return history.packages.some((p) => p.name === 'demo-app' && p.kind === 'uninstall' && p.to === null)
    } catch { return false }
  })())

  const p1after = readProfile('p1')
  check('p1：bundles 摘名', !(p1after.dsh.profile.bundles ?? []).includes('demo-app'))
  check('p1：本插件写的 link: 依赖已撤销', p1after.dependencies['demo-app'] === undefined)
  check('p1：nm 树内链接已删', !existsSync(join(p1, 'node_modules', 'demo-app')))
  const p2after = readProfile('p2')
  check('p2：bundles 摘名', !(p2after.dsh.profile.bundles ?? []).includes('demo-app'))
  const p3after = readProfile('p3')
  check('p3：bundles 摘名', !(p3after.dsh.profile.bundles ?? []).includes('demo-app'))
  check('p3：registry 依赖保留（不自动删）', p3after.dependencies['demo-app'] === '1.0.0')
  check('p3：真实目录副本保留（不自动删）', existsSync(join(p3, 'node_modules', 'demo-app', 'package.json')))
  const doneManual = done.manual.map((item) => `${item.profile}|${item.layer}`)
  check('manual 只剩 p3 的两项', doneManual.includes('p3|dependencies') && doneManual.includes('p3|node_modules')
    && !doneManual.some((item) => item.startsWith('p1|')))

  console.log('== persistent：不进 lifecycle restore 台账 ==')
  const ledgerAfter = (() => {
    try { return (JSON.parse(readFileSync(ledgerPath, 'utf8')).changes ?? []).length } catch { return 0 }
  })()
  check('uninstall 没有新增 lifecycle 台账条目（persistent，夹具基线之外零增长）',
    ledgerAfter === ledgerBaseline, `baseline=${ledgerBaseline} after=${ledgerAfter}`)

  console.log('== 回滚通道 ==')
  check('rollback.commands 给出归档还原命令', done.rollback.commands.some((c) => c.includes('Copy-Item') && c.includes('demo-app')))
  cpSync(join(done.tree.archivedPath), demoDir, { recursive: true })
  check('按归档命令还原后树目录恢复', existsSync(join(demoDir, 'package.json')))

  console.log('== link-only 卸载（非树内名字）与同名多实现拒绝 ==')
  const solo = internal.uninstallPackage(treeRoot, 'solo-link', { profiles: ['p5'], confirm: true })
  check('link-only：ok 且树层报 not-in-tree', solo.ok === true && solo.tree.inTree === false)
  check('link-only：p5 的 link: 条目是用户手写 → manual 不删', readProfile('p5').dependencies['solo-link'] !== undefined
    && solo.manual.some((item) => item.profile === 'p5' && item.layer === 'dependencies'))
  // 同名多实现：两个 profile link 到**树外**两个不同源（同名不同实体）。
  const mkNamedPkg = (dir, id) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify({
      name: 'conflict-name', version: '1.0.0', dsh: { bundle: { patch: './x.yml' } },
    }, null, 2)}\n`, 'utf8')
    writeFileSync(join(dir, 'x.yml'), `- insert:\n  - id: ${id}\n`, 'utf8')
  }
  const srcA = join(base, 'src', 'conflict-a')
  const srcB = join(base, 'src', 'conflict-b')
  mkNamedPkg(srcA, 'conflict.entry.a')
  mkNamedPkg(srcB, 'conflict.entry.b')
  writeProfile('pa', { 'conflict-name': `link:${srcA.replace(/\\/g, '/')}` }, [])
  writeProfile('pb', { 'conflict-name': `link:${srcB.replace(/\\/g, '/')}` }, [])
  const conflict = internal.uninstallPackage(treeRoot, 'conflict-name', { confirm: true })
  check('同名多实现拒绝卸载', conflict.ok === false && conflict.error.includes('同名多实现'))

  console.log('== 审查 F1：树内路径安全校验 ==')
  // F1a：大小写/尾点别名不得被当成树内条目（否则会删目录但漏摘清单）。
  const aliasDir = mkTreePkg('alias-demo')
  const aliasOnDisk = join(treeRoot, 'alias-demo')
  check('夹具：别名包在树内', existsSync(aliasOnDisk))
  const upper = internal.uninstallPackage(treeRoot, 'Alias-Demo', { confirm: true })
  check('大小写别名被拒绝（不是精确条目）', upper.ok === false && /精确条目/.test(upper.error), upper.error)
  check('大小写别名被拒后树目录仍在', existsSync(aliasOnDisk))
  void aliasDir
  // F1b：树内该项本身是 junction → 拒绝（递归删会删到链接目标里的真实文件）。
  const linkTgt = join(base, 'src', 'linked-real')
  mkdirSync(linkTgt, { recursive: true })
  writeFileSync(join(linkTgt, 'package.json'), '{"name":"linked-in-tree","version":"1.0.0","dsh":{"bundle":{"patch":"./x.yml"}}}')
  writeFileSync(join(linkTgt, 'x.yml'), '- insert:\n  - id: linked.entry\n')
  execFileSync('cmd', ['/c', 'mklink', '/J', join(treeRoot, 'linked-in-tree'), linkTgt], { stdio: 'ignore' })
  const linked = internal.uninstallPackage(treeRoot, 'linked-in-tree', { confirm: true })
  check('树内项是链接时拒绝（不递归删链接目标）', linked.ok === false && /链接/.test(linked.error), linked.error)
  check('被拒后链接目标里的真实文件仍在', existsSync(join(linkTgt, 'package.json')) && existsSync(join(linkTgt, 'x.yml')))

  console.log('== 审查 F2：归档版本号穿越 ==')
  // 版本号里带 ../.. 的包：归档路径必须被拒绝/降级到 unknown，绝不能删到备份根外。
  const evilDir = join(treeRoot, 'evil-version')
  mkdirSync(evilDir, { recursive: true })
  writeFileSync(join(evilDir, 'package.json'), JSON.stringify({
    name: 'evil-version', version: 'x/../../../profiles/p1', dsh: { bundle: { patch: './x.yml' } },
  }))
  writeFileSync(join(evilDir, 'x.yml'), '- insert:\n  - id: evil.entry\n')
  const victim = join(profilesDir, 'p1')
  const victimBefore = readFileSync(join(victim, 'package.json'), 'utf8')
  const evil = internal.uninstallPackage(treeRoot, 'evil-version', { confirm: true })
  check('穿越版本号被降级为 unknown（不跳出备份根）',
    evil.ok === true && (evil.tree.version === 'unknown'
      || (evil.tree.archivedPath !== null && evil.tree.archivedPath.includes('evil-version@unknown'))),
    JSON.stringify({ version: evil.tree.version, archivedPath: evil.tree.archivedPath }))
  check('备份根外的 profile 目录未被删/未被覆盖', readFileSync(join(victim, 'package.json'), 'utf8') === victimBefore)

  console.log('== 审查 F5：卸载前专用备份（可回滚启用状态） ==')
  check('confirm 执行后 rollback.backups 有专用备份', (() => {
    const done2 = internal.uninstallPackage(treeRoot, 'alias-demo', { confirm: true })
    if (done2.ok !== true) return false
    const entries = Object.entries(done2.rollback.backups ?? {})
    return entries.length > 0 && entries.every(([, path]) => existsSync(path))
  })())
  check('回滚命令里出现 bak-uninstall 还原行', (() => {
    const demo = mkTreePkg('rollback-demo')
    writeProfile('prb', {}, ['rollback-demo'])
    const outcome = internal.uninstallPackage(treeRoot, 'rollback-demo', { confirm: true })
    void demo
    return outcome.ok === true && outcome.rollback.commands.some((c) => c.includes('bak-uninstall'))
  })())

  console.log('== 审查 F3：范围外 profile 残留如实告警 ==')
  const scoped = mkTreePkg('scoped-demo')
  void scoped
  writeProfile('pz1', {}, ['scoped-demo'])
  writeProfile('pz2', {}, ['scoped-demo'])
  const partial = internal.uninstallPackage(treeRoot, 'scoped-demo', { profiles: ['pz1'], confirm: true })
  check('范围外 profile 的残留进 warnings',
    partial.ok === true && partial.warnings.some((w) => w.includes('pz2') && w.includes('残留')))
} finally {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  rmSync(base, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\n${failures.length} 项失败`)
  process.exit(1)
}
console.log('\n全部通过')