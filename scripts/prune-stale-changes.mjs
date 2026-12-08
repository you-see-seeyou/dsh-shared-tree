/**
 * 清理生命周期台账里「永久 skip」的僵尸变更条目。
 *
 * 判据（与 restoreFromLedger 的 skip 逻辑一致，逐条实读当前文件比对）：
 *   当前文件内容 !== change.after  → 该条永远不可能被还原（restore 只认内容全等）。
 * 这类条目留在台账里只会让每次 dispose 报告都出现一串 skip 噪声。
 *
 * 安全约束：
 *   - 只删「内容已不匹配」的条目；仍匹配的（真能回滚的）一律保留；
 *   - before/after 被截断（clipped）的条目**保留**（无法安全判断，交人工）；
 *   - 不动 profiles 基线快照、不动 baselineDir、不动其他字段；
 *   - 改前备份整个台账；默认 dry-run，必须显式 --apply 才落盘。
 *
 * 用法：
 *   node scripts/prune-stale-changes.mjs                     # 预览（默认 dry-run）
 *   node scripts/prune-stale-changes.mjs --apply             # 落盘
 *   node scripts/prune-stale-changes.mjs --root <共享树根> --apply
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const rootIdx = args.indexOf('--root')
const root = rootIdx >= 0 && args[rootIdx + 1] !== undefined
  ? resolve(args[rootIdx + 1])
  : 'D:/DSH/data/profiles/node_modules'

const file = join(root, '.dsh-shared-tree-lifecycle.json')
if (!existsSync(file)) {
  console.error(`台账不存在：${file}`)
  process.exit(1)
}
const ledger = JSON.parse(readFileSync(file, 'utf8'))
const changes = Array.isArray(ledger.changes) ? ledger.changes : []

/** 读当前文件内容；读不到返回 null（与 lifecycle.js 的 textOf 语义一致）。 */
const textOf = (profile, relFile) => {
  try {
    return readFileSync(resolve(root, '..', profile, relFile), 'utf8')
  } catch {
    return null
  }
}

const keep = []
const prune = []
for (const change of changes) {
  const label = `${change.profile}:${change.kind}@${change.at}`
  if (change.beforeClipped === true || change.afterClipped === true) {
    keep.push(change)
    console.log(`  保留（快照截断，无法安全判断）：${label}`)
    continue
  }
  const current = textOf(change.profile, change.file)
  if (current === null || change.after === null || current !== change.after) {
    prune.push(change)
    console.log(`  清理（当前内容 ≠ after，永久 skip）：${label}`)
  } else {
    keep.push(change)
    console.log(`  保留（仍可回滚）：${label}`)
  }
}

console.log('')
console.log(`台账：${file}`)
console.log(`总 ${changes.length} 条 → 清理 ${prune.length} 条，保留 ${keep.length} 条`)

if (prune.length === 0) {
  console.log('没有可清理的条目，未改动任何文件。')
  process.exit(0)
}
if (!apply) {
  console.log('')
  console.log('这是预览（未落盘）。确认后加 --apply 执行。')
  process.exit(0)
}

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
const backup = `${file}.bak-${stamp}-prune`
copyFileSync(file, backup)
ledger.changes = keep
writeFileSync(file, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
console.log('')
console.log(`备份 -> ${backup}`)
console.log(`已落盘：changes ${changes.length} → ${keep.length}`)
console.log(`回滚：Copy-Item '${backup}' '${file}' -Force`)
