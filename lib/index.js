/**
 * dsh-shared-tree —— 跨 profile 共享插件树管理。
 *
 * 共享树 = `<DSH_HOME>/profiles/node_modules`。它是 profiles/<name>/ 的祖先目录，
 * Node 的模块解析会自然经过它，所以放在这里的包可被所有 profile "按名引用"，
 * 不必各自安装。本插件只做三件事：
 *
 *   1. install —— 把 npm 包装进共享树（临时目录 hoisted 构建 + 只合并顶层包目录）
 *   2. search  —— 列出/搜索共享树里有哪些包、哪些是可加载的 bundle
 *   3. enable/disable —— 决定当前 profile 启用共享树里的哪些 bundle
 *
 * 设计约束（均为实测得来，勿改）：
 *   - 绝不写 `profiles/node_modules/@deepseek-ai`：那是 dsh 安装目录的 10 个 junction，
 *     在 profiles/ 层跑 pnpm 会把它们剪掉。
 *   - 绝不从 profile 解析 `@deepseek-ai/*`：npm 镜像版会遮蔽 CLI 内置 build，
 *     导致整个 base 层工具调度失效。因此本包零 `@deepseek-ai` 依赖，全部用 Node 内置实现。
 *   - mnemon 这类"组合包"必须连同其依赖闭包一起复制，否则加载时 MODULE_NOT_FOUND。
 *
 * @module dsh-shared-tree
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { captureProfileFiles, destroyTree, ensureTreeDir, lifecycleStatus, recordChange, recordProfileFileChanges, restoreBaseline, restoreFromLedger, snapshotBaseline } from './lifecycle.js'

/** 插件在 loader 中的条目 id。 */
const name = 'shared-tree'
/** 需要的宿主服务：工具注册表。pluginManager 用懒取，缺失时降级报告。 */
const inject = ['tools']

/** dsh 安装自带的 scope，共享树里禁止改写。 */
/**
 * 比较两个版本号（忽略预发布后缀，数字段逐个比）。
 *
 * 用途：只有 `latest > current` 才算"可升级"。相等是"已最新"；**小于**说明当前装的是
 * 另一条来源（如从 git commit 装的 `dsh-douyin@0.3.2`，而 registry 上只有 `0.0.1`），
 * 那不是升级而是降级，绝不能显示升级按钮。
 * @param {string|null} left 左侧版本。
 * @param {string|null} right 右侧版本。
 * @returns {number|null} >0 左大；<0 右大；0 相等；任一侧不可解析时 null。
 */
function compareVersions(left, right) {
  const parse = (value) => {
    if (typeof value !== 'string' || value.length === 0) return null
    // 去掉前缀 v 与预发布段（1.2.3-rc.1 → 1.2.3）。
    const core = value.trim().replace(/^[v=\s]+/, '').split('-')[0]
    const parts = core.split('.').map((part) => Number.parseInt(part, 10))
    if (parts.length === 0 || parts.some((part) => !Number.isFinite(part))) return null
    return parts
  }
  const a = parse(left)
  const b = parse(right)
  if (a === null || b === null) return null
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const l = a[index] ?? 0
    const r = b[index] ?? 0
    if (l !== r) return l - r
  }
  return 0
}

/**
 * 读版本更新检测缓存。
 * @param {string} root 共享树根。
 * @returns {{scheme: string, scannedAt: string|null, durationMs: number|null, entries: Record<string, object>, error: string|null}} 缓存。
 */
function readUpdatesCache(root) {
  const empty = { scheme: 'dsh-shared-tree-updates/1', scannedAt: null, durationMs: null, entries: {}, error: null }
  try {
    const raw = JSON.parse(readFileSync(join(root, UPDATES_FILE), 'utf8'))
    if (raw !== null && typeof raw === 'object' && typeof raw.entries === 'object' && raw.entries !== null) {
      return { ...empty, ...raw, entries: raw.entries }
    }
  } catch {
    // 缺失/损坏按"从未扫描"处理。
  }
  return empty
}

/**
 * 写版本更新检测缓存。
 * @param {string} root 共享树根。
 * @param {object} cache 缓存内容。
 */
function writeUpdatesCache(root, cache) {
  try {
    writeFileSync(join(root, UPDATES_FILE), `${JSON.stringify(cache, null, 2)}\n`, 'utf8')
  } catch {
    // 缓存写不进不致命：界面会退化为"从未扫描"，仍可手动触发一次。
  }
}

/**
 * 扫描一次全部插件包的最新版本，结果写进缓存。
 *
 * 这是**唯一**会打 registry 的地方（每包两次 `pnpm view`，实测 3–7 秒/包）。
 * 由定时器在后台跑，界面只读缓存 —— 刷新页面不再触发任何网络探测。
 * @param {string} root 共享树根。
 * @param {{ buildDir: string, registry?: string, timeoutMs: number }} conf pnpm 设置。
 * @param {{ concurrency?: number }} [options] 并发上限（registry 不宜打爆）。
 * @returns {Promise<object>} 写盘后的缓存内容。
 */
async function scanUpdates(root, conf, options = {}) {
  const started = Date.now()
  const packages = scanTree(root).filter((item) => item.hasBundle === true || item.hasClient === true)
  const entries = {}
  const concurrency = Math.max(1, Math.min(6, options.concurrency ?? 3))
  const queue = [...packages]
  const worker = async () => {
    while (queue.length > 0) {
      const item = queue.shift()
      if (item === undefined) return
      const current = typeof item.version === 'string' ? item.version : null
      try {
        const latest = await pnpmView(item.name, conf)
        const version = typeof latest === 'string' ? latest : latest?.version
        if (typeof version !== 'string' || version.length === 0) {
          entries[item.name] = { current, latest: null, available: false, error: 'registry-unreachable' }
          continue
        }
        const manifest = await pnpmView(`${item.name}@${version}`, conf)
        if (manifest === undefined) {
          entries[item.name] = { current, latest: version, available: false, error: 'metadata-unavailable' }
          continue
        }
        const checks = buildDependencyChecks(item.name, version, manifest, root)
        // 只有 latest **大于** current 才算可升级；小于 = 当前装的是别的来源（如 git commit），
        // 那是降级方向，不能提供升级按钮。版本不可解析时按"不提供"处理（保守）。
        const order = compareVersions(version, current)
        entries[item.name] = {
          current,
          latest: version,
          available: true,
          upgradable: order !== null && order > 0,
          downgrade: order !== null && order < 0,
          checks: checks.checks,
          ok: checks.ok,
          error: null,
        }
      } catch (failure) {
        entries[item.name] = {
          current, latest: null, available: false,
          error: failure instanceof Error ? failure.message : String(failure),
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, packages.length) }, () => worker()))
  const cache = {
    scheme: 'dsh-shared-tree-updates/1',
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    entries,
    error: null,
  }
  writeUpdatesCache(root, cache)
  return cache
}

/**
 * 从缓存里挑出可升级的包（判据与客户端 upgradeInfo 同源）。
 * @param {object} cache 缓存。
 * @returns {Array<{name: string, current: string|null, latest: string}>} 可升级列表。
 */
function upgradableFrom(cache) {
  return Object.entries(cache?.entries ?? {})
    .filter(([, row]) => row?.available === true && typeof row.latest === 'string'
      // 只认 latest > current（新代码用 upgradable 标记；老缓存回退到版本比较）。
      && (row.upgradable === true || (row.upgradable === undefined && (compareVersions(row.latest, row.current) ?? 0) > 0)))
    .map(([name, row]) => ({ name, current: row.current ?? null, latest: row.latest }))
}

const PROTECTED_SCOPE = '@deepseek-ai'
/**
 * 宿主插件页不展示的 bundle 名单。
 *
 * **与 @deepseek-ai/dsh-client-ui-plugin-manager 的 HIDDEN_BUNDLES 同源，宿主升级需同步**
 * （本包零 @deepseek-ai 依赖，只能复制这份名单，不能 import）。
 * 它是 listed/navigable 判据的第一段：名单里的包宿主详情页永远不渲染，树条目必须明确降级。
 */
const HIDDEN_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
  '@deepseek-ai/dsh-sdk-app',
  '@deepseek-ai/dsh-acp-app',
  '@deepseek-ai/dsh-sdk-minimal',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-experimental-tool-worktree',
])
/** 共享树清单文件名。 */
const MANIFEST_FILE = '.dsh-shared-tree.json'
/** 清单 scheme，用于识别自己写的文件。 */
const MANIFEST_SCHEME = 'dsh-shared-profile-tree/1'
/** 单次哈希计算的体积上限，防止误扫超大目录卡住 Host。 */
const HASH_BUDGET_BYTES = 64 * 1024 * 1024

/** 已知需要额外提示的包（基于实测，不是猜测）。 */
const SAFETY_NOTES = {
  'dsh-mnemon': 'dsh-mnemon 默认 storageScope=global，会落到 ~/.mnemon 与该机器上其他 profile 共用记忆库。启用前请先在该 profile 的 cordis.patch.yml 写 `- id: mnemon` + `storageScope: custom` + 独立 dataDir。',
}
/** 允许被本工具安装的包名形态（防止把 shell 元字符塞进 pnpm 参数）。 */
const SAFE_SPEC = /^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(@[\w.^~<>=*+-]+)?$/i
/** Sidebar/面板 与 Host 之间的 HTTP 路由前缀（与 dsh-taskboard 同法，不走被 fence 的 /api）。 */
const ROUTE_PREFIX = '/dsh-shared-tree'
/** 单次请求体上限：本机 OOM 防护，不是信任边界。 */
const MAX_BODY_BYTES = 256 * 1024
/** 升级历史文件名（与清单同目录）。 */
const HISTORY_FILE = '.dsh-shared-tree-history.json'
/** 版本更新检测缓存：定时扫描的结果落盘，界面直接读它（不再每次刷新都打 registry）。 */
const UPDATES_FILE = '.dsh-shared-tree-updates.json'
/** 覆盖升级前旧版本目录的归档根：<DSH_HOME>/cache/shared-tree-backup。 */
const BACKUP_SUBPATH = ['cache', 'shared-tree-backup']
/** 合法版本号形态（用于 rollback 入参校验）。 */
const SAFE_VERSION = /^[\w.+-]+$/
/** 每个阶段的人类可读名（路由与界面共用同一套顺序）。 */
const INSTALL_STAGES = ['prepare', 'build', 'merge', 'verify']

/**
 * DSH 用户主目录下的路径。与 dsh 自身语义一致：DSH_HOME 优先，否则 ~/.dsh。
 * @param {...string} segments 相对 home 的路径片段。
 * @returns {string} 绝对路径。
 */
function dshHomePath(...segments) {
  const override = process.env.DSH_HOME
  return join(resolve(override !== undefined && override.length > 0 ? override : join(homedir(), '.dsh')), ...segments)
}

/**
 * 共享树根目录。
 * @returns {string} 绝对路径。
 */
function treeRootOf() {
  return dshHomePath('profiles', 'node_modules')
}

/**
 * 读取目录下的 package.json。
 * @param {string} dir 包目录。
 * @returns {any} 解析后的内容，读不到时为 undefined。
 */
function readManifest(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    return undefined
  }
}

/**
 * 判断目录项是否为真实目录（排除 symlink / junction）。
 * @param {string} full 绝对路径。
 * @returns {{ real: boolean, link: boolean }} 是否为真实目录、是否为链接。
 */
function dirKind(full) {
  try {
    const stat = lstatSync(full)
    const link = stat.isSymbolicLink()
    return { real: stat.isDirectory() && !link, link }
  } catch {
    return { real: false, link: false }
  }
}

/**
 * 把一条目录项归类。
 * @param {any} manifest 该包的 package.json。
 * @returns {'bundle'|'client'|'library'} bundle 可作 profile bundle 加载；client 仅浏览器侧；library 纯依赖。
 */
function kindOf(manifest) {
  if (manifest?.dsh?.bundle !== undefined && manifest.dsh.bundle !== null) return 'bundle'
  if (manifest?.dsh?.client !== undefined && manifest.dsh.client !== null) return 'client'
  return 'library'
}

/**
 * 一个包是否具备插件语义。
 *
 * 判据是它自带 `dsh.*` 清单（`dsh.bundle` / `dsh.client` / 以后可能新增的其它 dsh 键），
 * **不是包名白名单** —— 所以以后 pnpm 再提升进来任何纯依赖库都会自动被过滤，不需要维护名单。
 * 实测本机共享树：194 个顶层包里 20 个有 dsh 清单、174 个没有，且没有"有 dsh 但既非 bundle 也非 client"的灰色地带。
 * @param {any} manifest 包的 package.json。
 * @returns {boolean} 是否具备插件语义。
 */
function hasPluginManifest(manifest) {
  const dsh = manifest?.dsh
  return dsh !== undefined && dsh !== null && typeof dsh === 'object' && Object.keys(dsh).length > 0
}

/**
 * 扫描共享树里的全部顶层包。
 * @param {string} root 共享树根。
 * @returns {Array<object>} 每个顶层包的描述。
 */
function scanTree(root) {
  const found = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return found
  }
  /** 收一个包。 */
  const collect = (full, name, scope) => {
    const manifest = readManifest(full)
    const { real, link } = dirKind(full)
    if (manifest === undefined && !real) return
    found.push({
      name: manifest?.name ?? name,
      entry: name,
      scope: scope ?? null,
      version: manifest?.version ?? null,
      description: typeof manifest?.description === 'string' ? manifest.description : '',
      kind: kindOf(manifest),
      plugin: hasPluginManifest(manifest),
      hasBundle: manifest?.dsh?.bundle !== undefined && manifest.dsh.bundle !== null,
      hasClient: manifest?.dsh?.client !== undefined && manifest.dsh.client !== null,
      real,
      link,
      dependencies: Object.keys(manifest?.dependencies ?? {}).length,
    })
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (entry.name === PROTECTED_SCOPE) continue
    const full = join(root, entry.name)
    if (entry.name.startsWith('@')) {
      let kids
      try {
        kids = readdirSync(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const kid of kids) {
        if (kid.name.startsWith('.')) continue
        collect(join(full, kid.name), `${entry.name}/${kid.name}`, entry.name)
      }
      continue
    }
    collect(full, entry.name)
  }
  return found.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * 校验 @deepseek-ai 下的 junction 是否完好。
 * @param {string} root 共享树根。
 * @returns {{ total: number, junctions: number, names: string[] }} 统计与名字。
 */
function junctionFacts(root) {
  const dir = join(root, PROTECTED_SCOPE)
  if (!existsSync(dir)) return { total: 0, junctions: 0, names: [] }
  const names = []
  let junctions = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    names.push(entry.name)
    if (entry.isSymbolicLink()) junctions += 1
    else {
      try {
        if (lstatSync(join(dir, entry.name)).isSymbolicLink()) junctions += 1
      } catch {
        // 读不到就按非 junction 计，交给调用方用数量差异发现。
      }
    }
  }
  return { total: names.length, junctions, names: names.sort() }
}

/**
 * 计算一个包目录的树哈希：逐文件 sha256 后按相对路径排序再哈希一次。
 * @param {string} dir 包目录。
 * @returns {{ hash: string, files: number, bytes: number, truncated: boolean }} 结果。
 */
function treeHash(dir) {
  const rows = []
  let bytes = 0
  let truncated = false
  /** 递归走文件。 */
  const walk = (current) => {
    if (truncated) return
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      try {
        const size = statSync(full).size
        bytes += size
        if (bytes > HASH_BUDGET_BYTES) {
          truncated = true
          return
        }
        const digest = createHash('sha256').update(readFileSync(full)).digest('hex')
        rows.push(`${full.slice(dir.length).split(sep).join('/')}  ${digest}`)
      } catch {
        // 单个文件读不到不致命，跳过。
      }
    }
  }
  walk(dir)
  rows.sort()
  return {
    hash: createHash('sha256').update(rows.join('\n')).digest('hex'),
    files: rows.length,
    bytes,
    truncated,
  }
}

/**
 * 读共享树清单。
 * @param {string} root 共享树根。
 * @returns {any} 清单对象；不存在时返回空壳。
 */
function readTreeManifest(root) {
  try {
    const raw = JSON.parse(readFileSync(join(root, MANIFEST_FILE), 'utf8'))
    if (raw !== null && typeof raw === 'object') return raw
  } catch {
    // 缺失或损坏都按空清单处理，稍后整体重写。
  }
  return { scheme: MANIFEST_SCHEME, packages: [] }
}

/**
 * 把一次安装结果并入清单。
 * @param {string} root 共享树根。
 * @param {Array<object>} packages 本次新增/更新的包。
 * @param {string} buildDir 构建目录。
 * @returns {number} 清单中的包总数。
 */
function mergeTreeManifest(root, packages, buildDir) {
  const manifest = readTreeManifest(root)
  const byName = new Map()
  for (const item of Array.isArray(manifest.packages) ? manifest.packages : []) {
    if (typeof item?.name === 'string') byName.set(item.name, item)
  }
  for (const item of packages) byName.set(item.name, { ...item, buildDir })
  manifest.scheme = MANIFEST_SCHEME
  manifest.updated = new Date().toISOString()
  manifest.packages = [...byName.values()].sort((left, right) => String(left.name).localeCompare(String(right.name)))
  writeFileSync(join(root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest.packages.length
}

/**
 * 从树清单里摘除一批包（uninstall 用）。幂等：不存在的名字安静跳过。
 * @param {string} root 共享树根。
 * @param {string[]} names 包名。
 * @returns {number} 清单剩余包数。
 */
function removeTreeManifestEntries(root, names) {
  const manifest = readTreeManifest(root)
  const drop = new Set(names)
  const before = Array.isArray(manifest.packages) ? manifest.packages : []
  manifest.packages = before.filter((item) => typeof item?.name === 'string' && !drop.has(item.name))
  manifest.scheme = MANIFEST_SCHEME
  manifest.updated = new Date().toISOString()
  writeFileSync(join(root, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  return manifest.packages.length
}

/**
 * 计算依赖闭包。共享树只复制顶层包目录，所以被依赖的顶层包必须一起进树。
 * @param {string} buildDir 构建出的 node_modules。
 * @param {string[]} roots 直接请求的包名。
 * @returns {{ closure: string[], skippedProtected: string[], missing: string[] }} 闭包与诊断。
 */
function dependencyClosure(buildDir, roots) {
  const closure = new Set()
  const skippedProtected = new Set()
  const missing = new Set()
  const queue = [...roots]
  while (queue.length > 0) {
    const current = queue.shift()
    if (closure.has(current)) continue
    const manifest = readManifest(join(buildDir, current))
    if (manifest === undefined) {
      if (!existsSync(join(buildDir, current))) missing.add(current)
      continue
    }
    closure.add(current)
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      // @deepseek-ai/* 由 profiles/node_modules 下的 junction 提供，绝不复制进树。
      if (dependency === PROTECTED_SCOPE || dependency.startsWith(`${PROTECTED_SCOPE}/`)) {
        skippedProtected.add(dependency)
        continue
      }
      if (!closure.has(dependency)) queue.push(dependency)
    }
  }
  return { closure: [...closure], skippedProtected: [...skippedProtected], missing: [...missing] }
}

/**
 * 在给定目录跑 pnpm。
 * @param {string[]} args pnpm 参数。
 * @param {string} cwd 工作目录。
 * @param {number} timeoutMs 超时。
 * @param {string|undefined} registry 首选 registry。
 * @returns {Promise<{ code: number, output: string }>} 退出码与合并输出。
 */
function runPnpm(args, cwd, timeoutMs, registry) {
  return new Promise((settle) => {
    const env = { ...process.env, NODE_USE_ENV_PROXY: '0', CI: '1' }
    // 进程环境可能带坏代理（内网 HTTP 代理），实测会让 pnpm 全部 ECONNRESET。
    delete env.HTTP_PROXY
    delete env.HTTPS_PROXY
    delete env.http_proxy
    delete env.https_proxy
    const argv = [...args]
    if (registry !== undefined && registry.length > 0) argv.push('--registry', registry)
    let child
    try {
      child = spawn(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', argv, {
        cwd, env, shell: process.platform === 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      settle({ code: -1, output: `无法启动 pnpm：${error instanceof Error ? error.message : String(error)}` })
      return
    }
    let output = ''
    const absorb = (chunk) => {
      output += String(chunk)
      if (output.length > 40000) output = output.slice(-40000)
    }
    child.stdout?.on('data', absorb)
    child.stderr?.on('data', absorb)
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // 进程可能已退出。
      }
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      settle({ code: -1, output: `${output}\n无法启动 pnpm：${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      settle({ code: code ?? -1, output })
    })
  })
}

/**
 * 把构建目录里的包合并进共享树。
 * @param {string} buildRoot 构建出的 node_modules。
 * @param {string} root 共享树根。
 * @param {string[]} packages 要复制的包名。
 * @param {boolean} replace 已存在时是否覆盖。
 * @returns {{ copied: string[], skipped: string[], replaced: string[] }} 结果。
 */
function mergeIntoTree(buildRoot, root, packages, replace) {
  const copied = []
  const skipped = []
  const replaced = []
  mkdirSync(root, { recursive: true })
  for (const packageName of packages) {
    if (packageName === PROTECTED_SCOPE || packageName.startsWith(`${PROTECTED_SCOPE}/`)) {
      skipped.push(`${packageName}（受保护的安装目录 scope）`)
      continue
    }
    if (!SAFE_SPEC.test(packageName)) {
      skipped.push(`${packageName}（包名不合法）`)
      continue
    }
    const from = join(buildRoot, packageName)
    const to = join(root, packageName)
    if (!existsSync(from)) {
      skipped.push(`${packageName}（构建目录里没有）`)
      continue
    }
    const exists = existsSync(to)
    if (exists && !replace) {
      skipped.push(`${packageName}（已存在，未覆盖）`)
      continue
    }
    if (exists) {
      rmSync(to, { recursive: true, force: true })
      replaced.push(packageName)
    }
    mkdirSync(dirname(to), { recursive: true })
    cpSync(from, to, { recursive: true, force: true, dereference: false })
    copied.push(packageName)
  }
  return { copied, skipped, replaced }
}

/**
 * 查当前 profile 的 bundle 清单（来自 pluginManager）。
 * @param {any} ctx cordis 上下文。
 * @returns {Promise<any[]|undefined>} 清单；服务不可用时 undefined。
 */
async function profileBundles(ctx) {
  const manager = ctx.get('pluginManager')
  if (manager === undefined || typeof manager.listBundles !== 'function') return undefined
  try {
    return await manager.listBundles()
  } catch {
    return undefined
  }
}

/**
 * 当前正在运行的 profile 名（目录名）。
 *
 * 优先 `profileContext`（app-boot 注入的 profile 描述），退回 pluginManager 自己的 profile 字段；
 * 都拿不到返回 undefined —— 调用方据此报"无法确定当前 profile"，绝不去猜别的 profile。
 * @param {any} ctx cordis 上下文。
 * @returns {string|undefined} profile 目录名。
 */
function currentProfileName(ctx) {
  try {
    const direct = ctx.get('profileContext')
    if (typeof direct?.dir === 'string' && direct.dir.length > 0) return basename(direct.dir)
  } catch {
    // 忽略：退回 pluginManager。
  }
  try {
    const manager = ctx.get('pluginManager')
    const dir = manager?.profile?.dir
    if (typeof dir === 'string' && dir.length > 0) return basename(dir)
  } catch {
    // 忽略：拿不到就是 undefined。
  }
  return undefined
}

/**
 * 把共享树里的包与当前 profile 的启用状态对齐。
 * @param {any[]} treePackages 共享树里的包。
 * @param {any[]|undefined} bundles 当前 profile 的 bundle 清单。
 * @returns {any[]} 附带 enabled / availability 的视图。
 */
function withProfileState(treePackages, bundles) {
  const index = new Map()
  for (const bundle of bundles ?? []) index.set(bundle.name, bundle)
  return treePackages.map((item) => {
    const row = index.get(item.name)
    return {
      ...item,
      enabled: row?.enabled === true,
      availability: row?.availability ?? null,
      profileVersion: row?.version ?? null,
      rows: Array.isArray(row?.rows) ? row.rows.length : 0,
    }
  })
}

/**
 * 过滤搜索结果。
 * @param {any[]} items 候选。
 * @param {{ query?: string, kind?: string, onlyEnabled?: boolean }} options 条件。
 * @returns {any[]} 命中项。
 */
function filterItems(items, options) {
  const needle = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
  const kind = typeof options.kind === 'string' ? options.kind : undefined
  return items.filter((item) => {
    if (kind !== undefined && kind !== 'all' && item.kind !== kind) return false
    if (options.onlyEnabled === true && item.enabled !== true) return false
    if (needle.length === 0) return true
    const haystack = `${item.name} ${item.version ?? ''} ${item.description ?? ''}`.toLowerCase()
    return haystack.includes(needle)
  })
}

/**
 * 渲染一行包信息。
 * @param {any} item 包。
 * @returns {string} 单行描述。
 */
function formatItem(item) {
  const flags = [item.kind]
  if (item.enabled === true) flags.push('已启用')
  if (item.real === false) flags.push('非真实目录')
  if (item.link === true) flags.push('链接')
  const version = item.version === null ? '?' : String(item.version)
  const description = typeof item.description === 'string' && item.description.length > 0
    ? ` — ${item.description.slice(0, 110)}`
    : ''
  return `- ${item.name}@${version} [${flags.join('·')}]${description}`
}

/**
 * 极简的 tool 定义：把 author-facing 参数规格编译成 JSON Schema 并做前置校验。
 * 与 dsh-tools 的 defineTool 结构兼容（不引入 @deepseek-ai 依赖，避免遮蔽 CLI 内置 build）。
 * @param {{ name: string, description: string, parameters: Record<string, any>, output: any, execute: Function }} options 定义。
 * @returns {any} 工具对象。
 */
function defineTool(options) {
  const properties = {}
  const required = []
  for (const [key, spec] of Object.entries(options.parameters)) {
    const { required: isRequired, ...value } = spec
    properties[key] = compileValue(value)
    if (isRequired === true) required.push(key)
  }
  const parameters = { type: 'object', properties }
  if (required.length > 0) parameters.required = required
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: {},
      render: (args, value) => options.output.render(args, value),
    },
    async execute(args, exec) {
      const violations = []
      for (const key of required) if (!(key in args)) violations.push(`${key} is required`)
      for (const [key, schema] of Object.entries(properties)) {
        if (!(key in args)) continue
        const value = args[key]
        if (schema.type === 'string' && typeof value !== 'string') violations.push(`${key} must be a string`)
        if (schema.type === 'boolean' && typeof value !== 'boolean') violations.push(`${key} must be a boolean`)
        if (schema.type === 'number' && typeof value !== 'number') violations.push(`${key} must be a number`)
        if (schema.type === 'array' && !Array.isArray(value)) violations.push(`${key} must be an array`)
        if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
          violations.push(`${key} must be one of ${schema.enum.join(', ')}`)
        }
      }
      if (violations.length > 0) throw new Error(`Error: invalid arguments: ${violations.join('; ')}`)
      return options.execute(args, exec)
    },
  }
}

/**
 * 把一个值规格编译成 JSON Schema 子集。
 * @param {any} spec 规格。
 * @returns {any} schema 节点。
 */
function compileValue(spec) {
  const node = {}
  if (typeof spec.description === 'string' && spec.description.length > 0) node.description = spec.description
  if (spec.type === undefined) return node
  if (spec.type === 'array') {
    node.type = 'array'
    if (spec.items !== undefined) node.items = compileValue(spec.items)
    return node
  }
  node.type = spec.type
  if (spec.enum !== undefined) node.enum = [...spec.enum]
  return node
}

/**
 * 计算 verify 的结构化结果。**工具与 HTTP 路由共用这一份**，两处结论因此不可能分叉。
 * @param {string} root 共享树根。
 * @returns {{ rows: Array<{tone: string, text: string}>, same: number, drifted: number, unrecorded: number, missing: string[], junction: any, healthy: boolean }} 结果。
 */
function computeVerify(root) {
  const manifest = readTreeManifest(root)
  const recorded = new Map()
  for (const item of Array.isArray(manifest.packages) ? manifest.packages : []) {
    if (typeof item?.name === 'string') recorded.set(item.name, item)
  }
  const onDisk = scanTree(root)
  const rows = []
  let same = 0
  let drifted = 0
  let unrecorded = 0
  for (const item of onDisk) {
    const record = recorded.get(item.name)
    if (record === undefined) {
      unrecorded += 1
      rows.push({ tone: 'unknown', text: `  ? ${item.name}@${item.version ?? '?'} 未登记（清单里没有）` })
      continue
    }
    if (record.version !== undefined && record.version !== item.version) {
      drifted += 1
      rows.push({ tone: 'drift', text: `  ✗ ${item.name} 版本漂移：清单 ${record.version} → 磁盘 ${item.version ?? '?'}` })
      continue
    }
    if (typeof record.sha256 !== 'string') {
      same += 1
      continue
    }
    const hashed = treeHash(join(root, item.name))
    if (hashed.truncated) {
      rows.push({ tone: 'partial', text: `  ~ ${item.name} 体积超过哈希预算，只比了版本` })
      same += 1
      continue
    }
    if (hashed.hash === record.sha256) same += 1
    else {
      drifted += 1
      rows.push({ tone: 'drift', text: `  ✗ ${item.name} 内容变化：${String(record.sha256).slice(0, 12)} → ${hashed.hash.slice(0, 12)}` })
    }
  }
  const missing = [...recorded.keys()].filter((item) => !onDisk.some((entry) => entry.name === item))
  for (const item of missing) rows.push({ tone: 'missing', text: `  - ${item} 清单有、磁盘没有` })
  const junction = junctionFacts(root)
  return {
    rows,
    same,
    drifted,
    unrecorded,
    missing,
    junction,
    healthy: drifted === 0 && missing.length === 0 && junction.junctions === junction.total,
  }
}

/**
 * 读一个包自带 bundle 补丁里插入的 entry id。
 *
 * 用途：有些包**不是独立可启用的 bundle**，而是另一个包（如 dsh-mnemon）已经插入过的组件。
 * 把这种包装成 profile bundle 启用，会让同一个 entry id 被两层插入 —— 正是 dsh-mnemon 补丁
 * 开头的警告：duplicates entry IDs and prevents Settings from saving (issue #470)。
 *
 * 解析用行级正则，读不到就返回空集合（fail-open：宁可漏拦，也不误拦合法启用）。
 * @param {string} packageDir 包目录。
 * @returns {Set<string>} 该包插入的 entry id 集合。
 */
function bundleEntryIds(packageDir) {
  const ids = new Set()
  const manifest = readManifest(packageDir)
  const declared = manifest?.dsh?.bundle
  if (declared === undefined || declared === null) return ids
  const relatives = []
  if (typeof declared === 'string') relatives.push(declared)
  else if (typeof declared.patch === 'string') relatives.push(declared.patch)
  for (const relative of relatives) {
    let text
    try {
      text = readFileSync(resolve(packageDir, relative), 'utf8')
    } catch {
      continue
    }
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*#/.test(line)) continue
      const match = /^\s*-\s+id:\s*([A-Za-z0-9@/._-]+)\s*$/.exec(line)
      if (match !== null) ids.add(match[1])
    }
  }
  return ids
}

/**
 * 当前 profile 已启用的 bundle 各自插入了哪些 entry id。
 * @param {string} root 共享树根。
 * @param {any[]|undefined} bundles pluginManager 的 bundle 清单。
 * @returns {Map<string, string>} entry id → 提供它的 bundle 包名。
 */
function enabledEntryIdIndex(root, bundles) {
  const index = new Map()
  for (const bundle of bundles ?? []) {
    if (bundle?.enabled !== true || typeof bundle.name !== 'string') continue
    const dir = join(root, bundle.name)
    if (!existsSync(dir)) continue
    for (const id of bundleEntryIds(dir)) {
      if (!index.has(id)) index.set(id, bundle.name)
    }
  }
  return index
}

/**
 * 判断一个包能否作为独立 profile bundle 启用。
 * 若它插入的 entry id 已由**另一个**已启用的 bundle 提供，则不能。
 * @param {string} name 包名。
 * @param {string} root 共享树根。
 * @param {Map<string, string>} enabledIndex 已启用 bundle 的 id 索引。
 * @returns {{conflictId: string, owner: string}|undefined} 冲突信息。
 */
function standaloneConflictOf(name, root, enabledIndex) {
  const dir = join(root, name)
  if (!existsSync(dir)) return undefined
  for (const id of bundleEntryIds(dir)) {
    const owner = enabledIndex.get(id)
    if (owner !== undefined && owner !== name) return { conflictId: id, owner }
  }
  return undefined
}

/**
 * 组装侧边栏要的树状态。
 *
 * 只输出**具备插件语义**的包：pnpm hoisted 提升进来的纯依赖库（d3 / mermaid / codemirror …）
 * 没有 dsh 清单、没有 enable 语义，不进列表也不计数，只报一个被过滤的条数。
 * 其中 entry id 已被别的**已启用** bundle 提供的那几个包（dsh-mnemon 的 strategy 组件）
 * 收进 `components`，挂在归属包之下，不再作为独立行出现。
 *
 * @param {string} root 共享树根。
 * @param {any[]|undefined} bundles 当前 profile 的 bundle 清单。
 * @param {string|undefined} [profileName] 当前 profile 目录名；可解析时每个包附带
 *   installed/listed/listedByDefault/navigable 安装与可导航状态（来源见 profileBundleState）。
 * @returns {object} 状态快照。
 */
function buildStatusData(root, bundles, profileName) {
  // D5：scanTree 只跑一次，结果同时喂 withProfileState 与 scanProfileLinks，
  // 避免对 profiles/node_modules 反复 readdir。
  const treeItems = scanTree(root)
  const enabledIndex = enabledEntryIdIndex(root, bundles)
  const all = withProfileState(treeItems, bundles)
  const plugins = all.filter((item) => item.plugin === true)
  const libraries = all.length - plugins.length

  // 安装 / 可导航状态（真实数据）：profile 的 dependencies ∩ dsh.profile.bundles ∩
  // 包清单 dsh.bundle.listedByDefault ∩ 宿主 HIDDEN_BUNDLES 名单（详见 profileBundleState）。
  // profile 解析不到（headless）时如实置 false / null，不估算。
  const stateByName = new Map()
  if (typeof profileName === 'string' && profileName.length > 0) {
    const state = profileBundleState(root, profileName)
    for (const row of state.rows ?? []) stateByName.set(row.name, row)
  }
  const annotated = plugins.map((item) => {
    const next = { ...item }
    if (SAFETY_NOTES[item.name] !== undefined) next.safetyNote = SAFETY_NOTES[item.name]
    const declaredListedByDefault = readManifest(join(root, item.name))?.dsh?.bundle?.listedByDefault
    next.listedByDefault = typeof declaredListedByDefault === 'boolean' ? declaredListedByDefault : null
    const state = stateByName.get(item.name)
    next.installed = state?.installed === true
    // resolvable = 启停门禁（按名解析得到）。status 的每一行本来就来自 scanTree(root)，
    // 所以缺 profile 状态（state 缺失）时默认 true——树内包沿祖先链恒可解析；
    // profileBundleState 只在依赖 link: 断链且树内/本地 nm 都没有时才会给 false。
    next.resolvable = state === undefined ? true : state.resolvable === true
    // listed 是权威字段；navigable 是别名（同值）。组件/client-only/纯库/HIDDEN/未 installed → false。
    next.listed = state?.listed === true
    next.navigable = next.listed
    if (state?.component != null) next.component = state.component
    if (item.hasBundle === true && item.enabled !== true) {
      const conflict = standaloneConflictOf(item.name, root, enabledIndex)
      if (conflict !== undefined) {
        next.standaloneConflict = conflict
        next.safetyNote = `这不是独立可启用的插件：它的 entry id「${conflict.conflictId}」已由已启用的 ${conflict.owner} 提供。` +
          '再作为 profile bundle 启用会让同一个 id 被两层插入，导致设置无法保存（issue #470）。它的开关在它所属插件的设置页里。'
      }
    }
    return next
  })

  const pluginNames = new Set(annotated.map((item) => item.name))
  const componentsByOwner = new Map()
  const topLevel = []
  for (const item of annotated) {
    const owner = item.standaloneConflict === undefined ? undefined : item.standaloneConflict.owner
    if (owner !== undefined && owner !== item.name && pluginNames.has(owner)) {
      const list = componentsByOwner.get(owner) ?? []
      list.push({
        name: item.name,
        version: item.version,
        kind: item.kind,
        description: item.description,
        conflictId: item.standaloneConflict.conflictId,
      })
      componentsByOwner.set(owner, list)
      continue
    }
    topLevel.push(item)
  }
  const packages = topLevel.map((item) => {
    const components = componentsByOwner.get(item.name)
    return components === undefined ? item : { ...item, components }
  })

  const junction = junctionFacts(root)
  const manifest = readTreeManifest(root)
  const each = packages

  // 只读旁路分区：**不**并入 packages，也**不**进上面四个计数。
  // 来源是 pluginManager.listBundles() 里 source 以 `link:` 开头的条目 —— 这些包物理上不在共享树里
  // （profile 本地 symlink 会遮蔽树内副本），所以不能算作共享树成员，只做只读标记。
  // 与 packages 重名的条目剔除，避免同一插件出现两次。
  const treeNames = new Set(packages.map((item) => item.name))
  const linked = (bundles ?? [])
    .filter((bundle) => typeof bundle?.source === 'string' && bundle.source.startsWith('link:'))
    .filter((bundle) => typeof bundle.name === 'string' && !treeNames.has(bundle.name))
    .map((bundle) => ({
      name: bundle.name,
      version: bundle.version ?? null,
      description: typeof bundle.description === 'string' ? bundle.description : '',
      enabled: bundle.enabled === true,
      availability: bundle.availability ?? null,
      source: bundle.source,
    }))
    .sort((left, right) => left.name.localeCompare(right.name))

  // 跨 profile 的 link: 自建插件汇总（只读分区数据）：来源 profile、启用态、同名冲突、遮蔽。
  const linkScan = scanProfileLinks(root, treeItems)
  const profileLinks = linkScan.rows.map((row) => ({
    name: row.name,
    profile: row.profile,
    target: row.target,
    kind: row.kind,
    version: row.version,
    description: row.description,
    enabled: row.enabled,
    shadowsTree: row.shadowsTree,
    conflict: linkScan.conflictNames.includes(row.name),
  }))

  return {
    root,
    exists: existsSync(root),
    packages,
    counts: {
      // total 是**列表里实际的行数**（组件已收进归属包），与界面顶部显示的数字同步。
      total: each.length,
      plugins: plugins.length,
      components: plugins.length - each.length,
      bundle: each.filter((item) => item.hasBundle === true).length,
      clientOnly: each.filter((item) => item.hasBundle !== true && item.hasClient === true).length,
      enabled: each.filter((item) => item.enabled === true).length,
      libraries,
      // 只读分区的条数，单独一个键，不影响上面任何口径。
      linked: linked.length,
      profileLinks: profileLinks.length,
    },
    linked,
    profileLinks,
    junction: { total: junction.total, junctions: junction.junctions, healthy: junction.total > 0 && junction.junctions === junction.total },
    manifest: { entries: Array.isArray(manifest.packages) ? manifest.packages.length : 0, updated: manifest.updated ?? null },
    profileBundlesAvailable: bundles !== undefined,
  }
}

/**
 * 写一个 JSON 响应。
 * @param {any} res node ServerResponse。
 * @param {number} status HTTP 状态码。
 * @param {any} payload 可序列化内容。
 */
function sendJson(res, status, payload) {
  const body = `${JSON.stringify(payload)}\n`
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/**
 * 读一个有上限的 JSON 请求体。
 * @param {any} req node IncomingMessage。
 * @returns {Promise<any>} 解析结果；空体返回 {}。
 */
function readJsonBody(req) {
  return new Promise((settle, fail) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        fail(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', fail)
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        settle({})
        return
      }
      try {
        settle(JSON.parse(text))
      } catch {
        fail(new Error('request body is not valid JSON'))
      }
    })
  })
}

// ── 升级 UI 支撑：影响面 / 依赖检查 / 历史 / 归档 / 任务化安装 ─────────────────

/**
 * profiles 根目录：默认布局下是共享树根的上一级（<home>/profiles）。
 * @param {string} root 共享树根。
 * @returns {string} profiles 目录绝对路径。
 */
function profilesDirOf(root) {
  return dirname(root)
}

/**
 * 列出所有 profile（profiles/ 下带 package.json 的目录，跳过 node_modules 与隐藏目录）。
 * @param {string} root 共享树根。
 * @returns {Array<{name: string, dir: string, manifest: any}>} profile 列表。
 */
function listProfiles(root) {
  const dir = profilesDirOf(root)
  const found = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const full = join(dir, entry.name)
    const manifest = readManifest(full)
    if (manifest === undefined) continue
    found.push({ name: entry.name, dir: full, manifest })
  }
  return found.sort((left, right) => left.name.localeCompare(right.name))
}

/**
 * 计算一个包的引用影响面：哪些 profile 在 dsh.profile.bundles 里引用了它、
 * 各自解析到的版本（本地 node_modules 优先，否则走共享树）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {string|null} treeVersion 共享树里当前的版本。
 * @returns {{ profiles: Array<object>, treeVersion: string|null }} 影响面。
 */
function profileImpact(root, packageName, treeVersion) {
  const profiles = []
  for (const profile of listProfiles(root)) {
    const declared = profile.manifest?.dsh?.profile?.bundles
    const entries = Array.isArray(declared)
      ? declared.filter((item) => typeof item === 'string')
      : []
    const hit = entries.find((entry) => entry === packageName || entry.startsWith(`${packageName}/`))
    let localVersion = null
    try {
      localVersion = readManifest(join(profile.dir, 'node_modules', packageName))?.version ?? null
    } catch {
      localVersion = null
    }
    profiles.push({
      profile: profile.name,
      bundleEntry: hit ?? null,
      referenced: hit !== undefined,
      enabled: hit !== undefined,
      version: localVersion ?? (hit !== undefined ? treeVersion : null),
      via: localVersion !== null ? 'local' : hit !== undefined ? 'shared-tree' : null,
    })
  }
  return { profiles, treeVersion }
}

/**
 * 扫描所有 profile 里以 `link:` 本地路径安装的插件（用户自建插件的发现通道）。
 *
 * 只收带 `dsh.bundle` / `dsh.client` 清单的包（纯 link: 依赖库跳过）；
 * link 目标支持绝对路径与相对 profile 目录的路径。
 * @param {string} root 共享树根。
 * @param {Array<object>} [treeItems] 可选：调用方已扫过的 scanTree(root) 结果，传入即复用，
 *   避免同一请求里对 profiles/node_modules 反复 readdir（D5 修复）。
 * @returns {{ rows: Array<object>, conflictNames: string[] }} rows 为平铺清单（每条带来源 profile），
 *   conflictNames 是「同名但 link 目标不同」的插件名列表（跨 profile 实现冲突，需人工消解）。
 */
function scanProfileLinks(root, treeItems) {
  // 树内插件的**真实路径**：判「遮蔽」必须比实体，不能只比名字——
  // 有的 profile 直接把 link: 指向共享树里那个目录本身（自指链接，同一实体，不是另一份实现）。
  const treePluginReal = new Map()
  const treeItemsResolved = Array.isArray(treeItems) ? treeItems : scanTree(root)
  for (const item of treeItemsResolved) {
    if (item.kind !== 'bundle' && item.kind !== 'client') continue
    try {
      treePluginReal.set(item.name, realpathSync(join(root, item.name)))
    } catch {
      // 树内目录读不到真实路径就不参与遮蔽判定（宁可漏标，不误标）。
    }
  }
  const rows = []
  const targetsByName = new Map()
  for (const profile of listProfiles(root)) {
    const deps = profile.manifest?.dependencies
    if (deps === undefined || deps === null || typeof deps !== 'object') continue
    const declared = Array.isArray(profile.manifest?.dsh?.profile?.bundles)
      ? profile.manifest.dsh.profile.bundles.filter((item) => typeof item === 'string')
      : []
    for (const [entryName, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string' || !spec.startsWith('link:')) continue
      const rawTarget = spec.slice('link:'.length)
      if (rawTarget.length === 0) continue
      const target = resolve(profile.dir, rawTarget)
      const manifest = readManifest(target)
      if (manifest === undefined) continue
      const kind = kindOf(manifest)
      if (kind === 'library') continue
      // 遮蔽 = 同名 **且** 指向不同实体；link 直指树内同一目录时不算遮蔽。
      let shadowsTree = false
      const treeReal = treePluginReal.get(entryName)
      if (treeReal !== undefined) {
        try {
          shadowsTree = realpathSync(target) !== treeReal
        } catch {
          shadowsTree = false
        }
      }
      rows.push({
        name: manifest.name ?? entryName,
        profile: profile.name,
        target,
        kind,
        version: manifest.version ?? null,
        description: typeof manifest.description === 'string' ? manifest.description : '',
        enabled: declared.some((item) => item === entryName || item.startsWith(`${entryName}/`)),
        shadowsTree,
      })
    }
  }
  for (const row of rows) {
    const seen = targetsByName.get(row.name)
    if (seen === undefined) targetsByName.set(row.name, new Set([row.target]))
    else seen.add(row.target)
  }
  const conflictNames = [...targetsByName.entries()]
    .filter(([, targets]) => targets.size > 1)
    .map(([name]) => name)
    .sort((left, right) => left.localeCompare(right))
  rows.sort((left, right) => left.name.localeCompare(right.name) || left.profile.localeCompare(right.profile))
  return { rows, conflictNames }
}

/**
 * 跨 profile 启用/停用的 pre-flight：目标可发现性 + entry id 冲突检查（issue #470）。
 *
 * 与当前 profile 路径的差异：目标可以是该 profile 的 link: 自建插件（不必在共享树里）；
 * 冲突索引除了该 profile 已启用的**树内** bundle，还包含它已启用的 **link: 插件**
 * （`standaloneConflictOf` 只看 `join(root, name)`，对 link 插件会漏检）。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string[]} packageNames 目标包名列表。
 * @param {boolean} enable true=启用（做 bundle 类型检查 + 冲突检查），false=停用（只查可发现性）。
 * @param {{treeItems?: Array<object>, profileDir?: string}} [options]
 *   treeItems：scanTree(root) 结果，传入即复用，避免重复扫描（D5）；
 *   profileDir：目标 profile 目录，缺省用 listProfiles 解析出的 profile.dir。
 * @returns {{ ok: false, error: string } | { ok: true, problems: string[], warnings: string[], linkRows: Array<object>, linkTargets: Map<string, Set<string>>, linkConflicts: Set<string> }} 结果。
 *   problems 阻断执行；warnings 只提示不阻断（如目标 profile 里按名解析不到，宿主可能加载失败）。
 */
function crossProfilePreflight(root, profileName, packageNames, enable, options = {}) {
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) {
    const known = listProfiles(root).map((item) => item.name).join('、')
    return { ok: false, error: `profile「${profileName}」不存在（现有：${known || '无'}）` }
  }
  const treeItems = Array.isArray(options.treeItems) ? options.treeItems : scanTree(root)
  const treeNames = new Set(treeItems.map((item) => item.name))
  const allLinkRows = scanProfileLinks(root, treeItems).rows
  const linkRows = allLinkRows.filter((row) => row.profile === profileName)
  // 跨 profile 目标表：要启用的插件可能只在别的 profile 里以 link: 声明（本 profile 还没有它）。
  const { targets: linkTargets, conflictNames: linkConflicts } = linkTargetsByName(allLinkRows)
  const linkNames = new Set(linkTargets.keys())
  // 该 profile 已启用 bundle 的 entry id 索引：声明清单 ∩ 树内 bundle + 已启用的 link: 插件。
  const declaredBundles = Array.isArray(profile.manifest?.dsh?.profile?.bundles)
    ? profile.manifest.dsh.profile.bundles.filter((item) => typeof item === 'string')
    : []
  const enabledIndex = new Map()
  for (const declaredName of declaredBundles) {
    if (!treeNames.has(declaredName)) continue
    for (const id of bundleEntryIds(join(root, declaredName))) if (!enabledIndex.has(id)) enabledIndex.set(id, declaredName)
  }
  for (const row of linkRows) {
    if (row.enabled !== true) continue
    for (const id of bundleEntryIds(row.target)) if (!enabledIndex.has(id)) enabledIndex.set(id, row.name)
  }
  /** standaloneConflictOf 的 link 感知版：树内包查树内目录，link 插件查（跨 profile 解析出的）link 目标。 */
  const conflictOf = (packageName) => {
    const resolved = resolvePanelTarget(root, packageName, linkTargets, linkConflicts)
    const dir = resolved.dir
    if (dir === undefined || !existsSync(dir)) return undefined
    for (const id of bundleEntryIds(dir)) {
      const owner = enabledIndex.get(id)
      if (owner !== undefined && owner !== packageName) return { conflictId: id, owner }
    }
    return undefined
  }
  const problems = []
  const warnings = []
  // 目标 profile 目录（按名解析告警用）：允许调用方显式传，缺省用 listProfiles 的结果。
  const profileDir = typeof options.profileDir === 'string' && options.profileDir.length > 0 ? options.profileDir : profile.dir
  // 显式传 profileDir 时（如调用方已有更准的目录），dependencies 也按该目录的 package.json 读，
  // 保证三条解析通道与传入目录自洽；缺省时直接用 listProfiles 已解析的清单，不多读一次盘。
  const resolveManifest = profileDir === profile.dir
    ? profile.manifest
    : (() => {
      try { return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')) } catch { return undefined }
    })()
  const resolveDeps = resolveManifest?.dependencies
  if (enable) {
    for (const packageName of packageNames) {
      // D1：目标必须有 dsh.bundle 清单才能作为 profile bundle 启用——纯库 / 仅 client 包
      // 即使能被面板列出，宿主也不会按插件加载它，直接拦截并说明。
      const resolved = resolvePanelTarget(root, packageName, linkTargets, linkConflicts)
      if (resolved.dir !== undefined && existsSync(resolved.dir)) {
        const manifestOfPackage = readManifest(resolved.dir)
        if (manifestOfPackage?.dsh?.bundle === undefined || manifestOfPackage?.dsh?.bundle === null) {
          problems.push(`${packageName}：不是 bundle（没有 dsh.bundle 清单），不能作为 profile bundle 启用`)
        }
      }
      const conflict = conflictOf(packageName)
      if (conflict !== undefined) {
        problems.push(`${packageName}：它的 entry id「${conflict.conflictId}」已由 ${profileName} 已启用的 ${conflict.owner} 提供，` +
          '再启用会重复插入 entry id（issue #470）。请改用该插件自己的设置页切换。')
      }
      // 可解析性告警（不阻断）：目标 profile 里按名解析不到它——三个解析通道全不成立时，
      // 宿主重启该 profile 后 readBundles() 找不到这个包，启用形同虚设。提示先建 link。
      const depSpec = resolveDeps?.[packageName]
      const resolvableInProfile =
        existsSync(join(root, packageName)) ||
        existsSync(join(profileDir, 'node_modules', packageName)) ||
        (typeof depSpec === 'string' &&
          depSpec.startsWith('link:') &&
          existsSync(resolve(profileDir, depSpec.slice('link:'.length))))
      if (!resolvableInProfile) {
        warnings.push(`${packageName}：目标 profile 里按名解析不到它（无 node_modules 链接），启用后宿主可能加载失败；先跑 pwsh -File scripts\\link-plugin.ps1 -Profile ${profileName}`)
      }
    }
  }
  for (const packageName of packageNames) {
    if (!treeNames.has(packageName) && !linkNames.has(packageName)) {
      // D2：停用时，目标只要已出现在该 profile 的 dsh.profile.bundles 里（精确或 `name/<sub>`）
      // 就允许停用——清单里可能有 npm 依赖名或历史条目，本机已不可发现不该挡住"把它清出去"。
      // 仅当既不在声明清单里也无可发现来源时才报错。
      if (!enable && declaredBundles.some((entry) => entry === packageName || entry.startsWith(`${packageName}/`))) continue
      problems.push(`${packageName}：既不在共享树里，也不是任何 profile 的 link: 自建插件`)
    } else if (!treeNames.has(packageName) && linkConflicts.has(packageName)) {
      problems.push(`${packageName}：同名多实现（多个 profile link 到不同目标），请先人工消解冲突`)
    }
  }
  return { ok: true, problems, warnings, linkRows, linkTargets, linkConflicts }
}

/**
 * 读升级历史。
 * @param {string} root 共享树根。
 * @returns {{ scheme: string, packages: Array<object> }} 历史。
 */
function readHistory(root) {
  try {
    const raw = JSON.parse(readFileSync(join(root, HISTORY_FILE), 'utf8'))
    if (raw !== null && typeof raw === 'object' && Array.isArray(raw.packages)) return raw
  } catch {
    // 缺失或损坏按空历史处理。
  }
  return { scheme: 'dsh-shared-tree-history/1', packages: [] }
}

/**
 * 追加一条升级历史。
 * @param {string} root 共享树根。
 * @param {{name: string, from: string|null, to: string|null, kind: string, archivedPath: string|null}} entry 条目。
 * @returns {number} 历史条目总数。
 */
function appendHistory(root, entry) {
  const history = readHistory(root)
  history.scheme = 'dsh-shared-tree-history/1'
  history.updated = new Date().toISOString()
  history.packages = [{ ...entry, at: history.updated }, ...(Array.isArray(history.packages) ? history.packages : [])].slice(0, 200)
  writeFileSync(join(root, HISTORY_FILE), `${JSON.stringify(history, null, 2)}\n`, 'utf8')
  return history.packages.length
}

/**
 * 查某个包的历史版本（有 archivedPath 归档的排前面，可作回滚目标）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @returns {Array<{version: string, at: string, kind: string, archivedPath: string|null}>} 版本列表（新→旧）。
 */
function historyOf(root, packageName) {
  const rows = []
  for (const item of readHistory(root).packages) {
    if (item?.name !== packageName) continue
    if (typeof item.to !== 'string' || item.to.length === 0) continue
    rows.push({ version: item.to, at: item.at ?? '', kind: item.kind ?? 'upgrade', archivedPath: typeof item.archivedPath === 'string' ? item.archivedPath : null })
  }
  return rows
}

/**
 * 覆盖前把旧版本目录归档到 <home>/cache/shared-tree-backup/<pkg>@<ver>。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @returns {{ path: string, version: string }|null} 归档结果；没有旧版本时 null。
 */
function archiveOldVersion(root, packageName) {
  const from = join(root, packageName)
  if (!existsSync(from)) return null
  const oldManifest = readManifest(from)
  const rawVersion = typeof oldManifest?.version === 'string' && oldManifest.version.length > 0 ? oldManifest.version : 'unknown'
  // 审查 F2：包清单里的 version 来自树上文件，可能被篡改成 `x/../../../profiles/p1`。
  // 不做校验就 join 进备份根再 rmSync，会删掉任意目录——所以只接受安全版本号形态。
  const version = SAFE_VERSION.test(rawVersion) ? rawVersion : 'unknown'
  const backupRoot = dshHomePath(...BACKUP_SUBPATH)
  const to = join(backupRoot, `${packageName}@${version}`)
  // 名称里也可能带 `..`（packageName 已过 SAFE_SPEC，但这里再兜一层）：
  // 归档目标必须严格落在备份根内，否则宁可不归档（调用方会当作归档失败处理）。
  if (!isStrictlyInside(backupRoot, to)) return null
  try {
    mkdirSync(dirname(to), { recursive: true })
    if (existsSync(to)) rmSync(to, { recursive: true, force: true })
    cpSync(from, to, { recursive: true, force: true, dereference: false })
    return { path: to, version }
  } catch {
    return null
  }
}

/** lstat 探测存在性（不吃悬空链接：existsSync 会跟随链接，对 dangling junction 误报不存在）。 */
function lstatSyncSafe(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * 名字是否落在受保护的安装目录 scope（**不区分大小写**）。
 *
 * Windows 路径不区分大小写：`@DeepSeek-ai/dsh-base` 与 `@deepseek-ai/dsh-base` 是同一个目录，
 * 但旧的 `name === PROTECTED_SCOPE` 精确比较放它过去，随后 existsSync 命中 → 归档后把
 * dsh 安装目录的 junction 删掉（审查 F1）。这里统一按小写比较。
 * @param {string} name 包名。
 * @returns {boolean} 是否受保护。
 */
function isProtectedScope(name) {
  const lowered = String(name).toLowerCase()
  const scope = PROTECTED_SCOPE.toLowerCase()
  return lowered === scope || lowered.startsWith(`${scope}/`)
}

/**
 * 一个绝对路径是否严格落在某根目录内（两边都 realpath；相等也算在外，因为要的是「子路径」）。
 * @param {string} root 根目录。
 * @param {string} target 目标路径。
 * @returns {boolean} 是否在根内。
 */
function isStrictlyInside(root, target) {
  if (typeof target !== 'string' || target.length === 0) return false
  let rootReal
  let targetReal
  try {
    rootReal = realpathSync(root)
  } catch {
    rootReal = resolve(root)
  }
  try {
    targetReal = realpathSync(target)
  } catch {
    targetReal = resolve(target)
  }
  return targetReal.startsWith(rootReal + sep)
}

/**
 * 卸载前的树内路径安全校验（审查 F1）：确认 `root/<name>` 真的是**共享树里那个目录本身**。
 *
 * 三道都要过：
 *   ① 名字是 `scanTree(root)` 里的精确条目（挡住 `Demo-App`、`demo-app.` 这类大小写/尾点别名——
 *      Windows 文件系统会把它们解析到同一目录，但 bundles/清单/updates 全按精确串匹配，会漏摘）；
 *   ② lstat 是**真实目录**（不是 junction/symlink：否则 rmSync 递归会删到链接目标里的真实文件）；
 *   ③ realpath 严格落在树根内（挡住符号链接指到树外）。
 * @param {string} root 共享树根。
 * @param {string} name 包名。
 * @param {Array<object>} treeItems scanTree(root) 结果。
 * @returns {{ ok: true, dir: string } | { ok: false, reason: string }} 校验结果。
 */
function assertTreeEntrySafe(root, name, treeItems) {
  const entry = (Array.isArray(treeItems) ? treeItems : []).find((item) => item.entry === name || item.name === name)
  if (entry === undefined) {
    return { ok: false, reason: '不是共享树清单里的精确条目（可能大小写/尾点别名，宿主解析到同一目录但引用清单按精确串匹配，拒绝执行）' }
  }
  const dir = join(root, name)
  const stat = lstatSyncSafe(dir)
  if (stat === null) return { ok: false, reason: '树内目录不存在' }
  if (stat.isSymbolicLink()) {
    return { ok: false, reason: '树内这一项本身是链接（junction/symlink），递归删除会删到链接目标里的真实文件，拒绝执行' }
  }
  if (!stat.isDirectory()) return { ok: false, reason: '树内这一项不是目录' }
  if (!isStrictlyInside(root, dir)) {
    return { ok: false, reason: '真实路径落在共享树根之外（符号链接指向树外），拒绝执行' }
  }
  return { ok: true, dir }
}


/**
 * 扫一个 profile 的 `cordis.patch.yml`，找出以该包为 **patch 条目 id** 的配置覆盖。
 *
 * 为什么卸载必须看这一层：插件的启动配置常常不写在 package.json 里，而是以
 * `- id: <pkg>\n  config: {...}` 的形式覆盖在 profile 的 patch 文件里（例如把 dataDir
 * 指向 DSH_HOME 之外）。删掉插件目录后这些条目会变成指向不存在插件的孤儿配置；
 * 若其中的配置指向用户数据（登录态、账本），更不能由卸载去动那些数据。
 * 这里只**定位并如实报告行号**，绝不改写 YAML（文件里有大量人工注释，机械删块极易破坏结构）。
 * @param {string} profileDir profile 目录。
 * @param {string} packageName 包名。
 * @returns {{ file: string, lines: number[] }} 命中的行号（1 基）；未命中时 lines 为空。
 */
function patchRefsOf(profileDir, packageName) {
  const file = join(profileDir, 'cordis.patch.yml')
  const lines = []
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { file, lines }
  }
  const wanted = new RegExp(`^\\s*-\\s+id:\\s*['"]?${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?\\s*$`)
  const rows = text.split(/\r?\n/)
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    // 注释行一律不认：很多 profile 会把"为何加这条""怎么回滚"写成注释，那不是活的配置。
    if (/^\s*#/.test(row)) continue
    if (wanted.test(row)) lines.push(index + 1)
  }
  return { file, lines }
}

/**
 * 卸载一个共享树插件（可选联动清理多个 profile 的残留引用）。**默认 dry-run**，confirm=true 才落盘。
 *
 * 四层清理（安全护栏见各层注释）：
 *   ① 启用层：目标 profile 的 dsh.profile.bundles 摘名（setProfileBundle false，persistent）；
 *   ② 登记层：dependencies 里「本插件写的那条 link:」撤销（setPanelVisibility expose=false，
 *      面板台账逐字比对）——用户手写的 / registry 依赖一律不动，报 manual；
 *   ③ 链接层：profile node_modules/<pkg> 只删 realpath 落在共享树内的 junction/symlink；
 *      真实目录副本（宿主 pnpm 实体安装）与指向树外的链接绝不删，报 manual；
 *   ④ 树层：先 archiveOldVersion 归档到 cache/shared-tree-backup/<pkg>@<ver>，再删树内目录，
 *      同步摘树清单与 updates 缓存条目，appendHistory（to=null，kind='uninstall'）。
 *
 * persistent=true：卸载是用户的持久意图，操作不进生命周期 restore 台账
 * （否则本插件 dispose/重启会把这次卸载回滚）。回滚通道 = 归档包 + 各 profile 的
 * package.json.bak-shared-tree + 返回值 rollback.commands 里的还原命令。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {{ profiles?: string[], confirm?: boolean }} [options] profiles 缺省 = 全部 profile。
 * @returns {{ ok: false, error: string } | { ok: true, name: string, dryRun: boolean,
 *   tree: object, profiles: Array<object>, manual: Array<object>, warnings: string[], rollback: object }} 结果。
 */
function uninstallPackage(root, packageName, options = {}) {
  const fail = (error) => ({ ok: false, error, name: packageName, dryRun: options.confirm !== true, profiles: [], manual: [], warnings: [], rollback: { archivedPath: null, commands: [] } })
  if (isProtectedScope(packageName)) return fail('受保护的安装目录 scope，绝不卸载')
  if (!SAFE_SPEC.test(packageName)) return fail('包名不合法')
  const dryRun = options.confirm !== true
  const treeDir = join(root, packageName)
  const inTree = existsSync(treeDir)
  const warnings = []
  const treeItems = scanTree(root)

  // 审查 F1：树层动手前先做路径安全校验（精确条目 / 真实目录 / 树内 realpath）。
  // 校验失败就把「树层」降级为不动，只清 profile 层——绝不因为别名或链接删到别的东西。
  let treeSafe = null
  if (inTree) {
    treeSafe = assertTreeEntrySafe(root, packageName, treeItems)
    if (treeSafe.ok !== true) return fail(`树内路径校验未通过：${treeSafe.reason}`)
  }

  const allProfiles = listProfiles(root)
  const profileNames = Array.isArray(options.profiles) && options.profiles.length > 0
    ? options.profiles
    : allProfiles.map((item) => item.name)
  const unknown = profileNames.filter((name) => !allProfiles.some((item) => item.name === name))
  if (unknown.length > 0) return fail(`profile 不存在：${unknown.join('、')}`)

  // 同名多实现：树内副本 + 某 profile link 到另一份实现时，① 会摘掉那个 profile 自己那份的
  // 启用项（审查 F4）。两种情况都先拦下来，要求人工消解。
  const linkRows = scanProfileLinks(root, treeItems).rows
  const { conflictNames } = linkTargetsByName(linkRows)
  if (conflictNames.has(packageName)) {
    return fail('同名多实现（多个 profile link 到不同目标），请先人工消解冲突再卸载')
  }
  if (inTree) {
    const shadows = linkRows.filter((row) => row.name === packageName && row.shadowsTree === true)
    if (shadows.length > 0) {
      return fail(`有 profile 在 link: 里使用同名但不同实体的实现（${shadows.map((row) => row.profile).join('、')}），卸载树内副本会摘掉它们自己的启用项，请先人工消解`)
    }
  }

  // 非树内名字（link: 自建插件）：至少要有一个 profile 引用它。
  if (!inTree && !linkRows.some((row) => row.name === packageName)) {
    return fail('它不在共享树里，也没有任何 profile 以 link: 引用它——没有可卸载的东西')
  }

  // 审查 F3：profiles= 只限定 profile 层，树目录照样删。范围外 profile 的残留必须如实告警。
  if (inTree) {
    const inScope = new Set(profileNames)
    for (const profile of allProfiles) {
      if (inScope.has(profile.name)) continue
      const declared = Array.isArray(profile.manifest?.dsh?.profile?.bundles)
        ? profile.manifest.dsh.profile.bundles.filter((item) => typeof item === 'string')
        : []
      const outEnabled = declared.some((entry) => entry === packageName || entry.startsWith(`${packageName}/`))
      const outDep = profile.manifest?.dependencies?.[packageName]
      const outNm = lstatSyncSafe(join(profile.dir, 'node_modules', packageName)) !== null
      if (outEnabled || outDep !== undefined || outNm) {
        warnings.push(`${profile.name} 不在本次清理范围（profiles=），但它仍有残留：`
          + `${outEnabled ? '已启用；' : ''}${outDep !== undefined ? `dependencies=${outDep}；` : ''}${outNm ? 'node_modules 有链接；' : ''}`
          + '树目录删除后该 profile 可能需要重启并手工处理')
      }
    }
  }

  // 反向依赖预警：树内其他包声明依赖它时，卸载会破坏它们的运行时解析（只提示不拦）。
  for (const item of treeItems) {
    if (item.name === packageName) continue
    try {
      const deps = readManifest(join(root, item.name))?.dependencies ?? {}
      if (Object.hasOwn(deps, packageName)) warnings.push(`树内 ${item.name} 声明依赖 ${packageName}，卸载后它的运行时解析可能失败`)
    } catch {
      // 读不到清单的包不参与预警。
    }
  }

  // 审查 F5：①② 会连续改同一个 profile 的 package.json，而两者的 .bak 是同一路径
  // （package.json.bak-shared-tree）→ 第二次覆盖第一次，回滚契约不成立。
  // 卸载入口先存一份专用原文备份，并写进 rollback.commands。
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-')
  const preBackups = {}
  if (!dryRun) {
    for (const profileName of profileNames) {
      const profile = allProfiles.find((item) => item.name === profileName)
      if (profile === undefined) continue
      const file = join(profile.dir, 'package.json')
      const target = `${file}.bak-uninstall-${stamp}`
      try {
        copyFileSync(file, target)
        preBackups[profileName] = target
      } catch {
        // 备份失败不阻断，但下面会告警。
      }
    }
    if (Object.keys(preBackups).length > 0) {
      warnings.push(`已为 ${Object.keys(preBackups).length} 个 profile 存专用备份（package.json.bak-uninstall-${stamp}），用于回滚启用状态`)
    }
  }

  const ledger = readPanelLedger(root)
  const profiles = []
  const manual = []
  let archive = null

  for (const profileName of profileNames) {
    const profile = allProfiles.find((item) => item.name === profileName)
    if (profile === undefined) continue
    const declared = Array.isArray(profile.manifest?.dsh?.profile?.bundles)
      ? profile.manifest.dsh.profile.bundles.filter((item) => typeof item === 'string')
      : []
    const enabled = declared.some((entry) => entry === packageName || entry.startsWith(`${packageName}/`))
    const depSpec = profile.manifest?.dependencies?.[packageName]
    const depKind = depSpec === undefined ? 'none' : String(depSpec).startsWith('link:') ? 'link' : 'registry'
    // nm 链接层：lstat 判形态（真实目录 / 树内链接 / 树外链接 / 普通文件 / 不存在）。
    const nmPath = join(profile.dir, 'node_modules', packageName)
    let nmKind = 'none'
    let nmReal = null
    const nmStat = lstatSyncSafe(nmPath)
    if (nmStat !== null) {
      if (nmStat.isSymbolicLink()) {
        try {
          nmReal = realpathSync(nmPath)
        } catch {
          nmReal = null
        }
        nmKind = nmReal !== null && isInsideTree(root, nmReal) ? 'tree-link' : 'external-link'
      } else if (nmStat.isDirectory()) nmKind = 'real-dir'
      else nmKind = 'file'
    }

    const row = {
      profile: profileName,
      bundle: { enabled, action: 'none', reason: null },
      deps: { kind: depKind, spec: depSpec ?? null, action: 'none', reason: null },
      nm: { kind: nmKind, action: 'none', reason: null },
      // 配置覆盖层（cordis.patch.yml）：命中时填 file/lines，否则 hit=false。
      patch: { hit: false, file: join(profile.dir, 'cordis.patch.yml'), lines: [], action: 'none' },
    }

    // ① 启用层：摘 bundles（persistent：卸载不随插件 dispose 回滚）。
    if (enabled) {
      row.bundle.action = dryRun ? 'planned-disable' : 'disabled'
      if (!dryRun) {
        const outcome = setProfileBundle(root, profileName, packageName, false, { persistent: true })
        if (outcome.ok !== true) {
          row.bundle.action = 'failed'
          row.bundle.reason = outcome.error ?? 'failed'
        }
      }
    }
    // ② 登记层：只有本插件写的那条 link: 才走撤销；registry / 用户手写 → manual。
    if (depKind === 'link') {
      const writtenByUs = ledger.profiles?.[profileName]?.[packageName] !== undefined
      if (writtenByUs) {
        row.deps.action = dryRun ? 'planned-revoke' : 'revoking'
        if (!dryRun) {
          const outcome = setPanelVisibility(root, profileName, [packageName], false, { persistent: true })
          if (outcome.ok === true && (outcome.changed ?? []).includes(packageName)) row.deps.action = 'revoked'
          else {
            row.deps.action = 'manual'
            row.deps.reason = outcome.skipped?.find((item) => item.name === packageName)?.reason ?? '撤销失败'
            manual.push({ profile: profileName, layer: 'dependencies', detail: row.deps.reason })
          }
        }
      } else {
        row.deps.action = 'manual'
        row.deps.reason = 'link: 条目不是本插件写的（面板台账没有它），不自动删'
        manual.push({ profile: profileName, layer: 'dependencies', detail: `link: 条目（${depSpec}）不是本插件写的；要摘请手工编辑该 profile 的 package.json` })
      }
    } else if (depKind === 'registry') {
      row.deps.action = 'manual'
      row.deps.reason = 'registry 依赖（宿主 pnpm 实体安装），需 pnpm remove 才能连带清 node_modules 与 lockfile'
      manual.push({ profile: profileName, layer: 'dependencies', detail: `registry 依赖（${depSpec}）：跑 dsh plugin --profile ${profileName} remove ${packageName}（或手工 pnpm remove）` })
    }
    // ③ 链接层：只删「树内实体」的链接；真实目录/树外链接/普通文件报 manual。
    if (nmKind === 'tree-link') {
      row.nm.action = dryRun ? 'planned-remove' : 'removing'
      if (!dryRun) {
        try {
          rmSync(nmPath, { force: true })
          row.nm.action = lstatSyncSafe(nmPath) === null ? 'removed' : 'failed'
        } catch (error) {
          row.nm.action = 'failed'
          row.nm.reason = String(error?.message ?? error)
        }
      }
    } else if (nmKind === 'real-dir') {
      row.nm.action = 'manual'
      manual.push({ profile: profileName, layer: 'node_modules', detail: '真实目录副本（实体安装）：绝不自动删；它会遮蔽共享树，树内副本删掉后插件仍会从这里加载' })
    } else if (nmKind === 'external-link') {
      row.nm.action = 'manual'
      manual.push({ profile: profileName, layer: 'node_modules', detail: `链接指向树外（${nmReal ?? '?'}）：属于另一份实现（可能是 link: 自建插件），不自动删` })
    } else if (nmKind === 'file') {
      row.nm.action = 'manual'
      manual.push({ profile: profileName, layer: 'node_modules', detail: '同名普通文件，不自动删' })
    }
    // ④' 配置覆盖层：profile 的 cordis.patch.yml 里以本包为 id 的条目。
    // 只在「该 profile 与该包有关」时报告（否则 12 个 profile 会刷出 12 条同样的话）。
    if (enabled || depKind !== 'none' || nmKind !== 'none' || inTree) {
      const patch = patchRefsOf(profile.dir, packageName)
      if (patch.lines.length > 0) {
        row.patch = { hit: true, file: patch.file, lines: patch.lines, action: 'manual' }
        manual.push({
          profile: profileName,
          layer: 'cordis.patch.yml',
          detail: `第 ${patch.lines.join('、')} 行有该插件的配置覆盖（- id: ${packageName}）。删插件后会变成孤儿配置；`
            + '其中的配置（如 dataDir）往往指向用户数据（登录态/账本），卸载不会删除那些数据。'
            + '要清干净请手工删掉该条目并重启该 profile',
        })
      }
    }
    profiles.push(row)
  }

  // ④ 树层：归档 → 删目录 → 摘清单/updates 缓存 → 记历史。
  //   审查 F6：归档失败就**中止**树层（宁可留着目录佯装失败，也不做不可回滚的删除）；
  //   目录没删成功也同样不摘清单——否则清单与实际不一致，verify 会报 missing。
  const tree = { inTree, archivedPath: null, version: null, dirAction: 'none', manifestAction: 'none', updatesAction: 'none' }
  if (inTree) {
    if (dryRun) {
      tree.version = readManifest(treeDir)?.version ?? null
      tree.dirAction = 'planned-remove'
      tree.manifestAction = 'planned-remove'
      tree.updatesAction = 'planned-remove'
    } else {
      archive = archiveOldVersion(root, packageName)
      if (archive === null) {
        tree.dirAction = 'aborted'
        tree.manifestAction = 'skipped'
        tree.updatesAction = 'skipped'
        warnings.push('归档失败：已中止树层删除（不做不可回滚的操作）。请检查 cache/shared-tree-backup 的写权限后重试，或手工备份后再跑。')
        return { ok: false, error: '归档失败，已中止（树目录未删除）', name: packageName, dryRun, tree, profiles, manual, warnings, rollback: { archivedPath: null, commands: [] } }
      }
      tree.archivedPath = archive.path
      tree.version = archive.version
      try {
        rmSync(treeDir, { recursive: true, force: true })
        tree.dirAction = existsSync(treeDir) ? 'failed' : 'removed'
      } catch (error) {
        tree.dirAction = 'failed'
        warnings.push(`树目录删除失败：${String(error?.message ?? error)}`)
      }
      if (tree.dirAction !== 'removed') {
        // 目录还在就不动清单，保持清单与磁盘一致。
        tree.manifestAction = 'skipped'
        tree.updatesAction = 'skipped'
        return { ok: false, error: '树目录删除失败，已跳过清单/缓存摘除（保持清单与磁盘一致）', name: packageName, dryRun, tree, profiles, manual, warnings, rollback: { archivedPath: tree.archivedPath, commands: [] } }
      }
      try {
        rmSync(treeDir, { recursive: true, force: true })
        tree.dirAction = existsSync(treeDir) ? 'failed' : 'removed'
      } catch (error) {
        tree.dirAction = 'failed'
        warnings.push(`树目录删除失败：${String(error?.message ?? error)}`)
      }
      if (tree.dirAction !== 'removed') {
        // 审查 F6：目录还在就不动清单，保持清单与磁盘一致（否则 verify 会报 missing）。
        tree.manifestAction = 'skipped'
        tree.updatesAction = 'skipped'
        return { ok: false, error: '树目录删除失败，已跳过清单/缓存摘除（保持清单与磁盘一致）', name: packageName, dryRun, tree, profiles, manual, warnings, rollback: { archivedPath: tree.archivedPath, commands: [], backups: preBackups } }
      }
      try {
        removeTreeManifestEntries(root, [packageName])
        tree.manifestAction = 'removed'
      } catch {
        tree.manifestAction = 'failed'
      }
      try {
        const cache = readUpdatesCache(root)
        if (cache?.entries !== undefined && Object.hasOwn(cache.entries, packageName)) {
          delete cache.entries[packageName]
          writeUpdatesCache(root, cache)
          tree.updatesAction = 'removed'
        }
      } catch {
        tree.updatesAction = 'failed'
      }
      try {
        appendHistory(root, { name: packageName, from: tree.version, to: null, kind: 'uninstall', archivedPath: tree.archivedPath })
      } catch {
        // 历史写不进不致命。
      }
    }
  }

  const rollback = { archivedPath: dryRun ? null : tree.archivedPath, commands: [], backups: dryRun ? {} : preBackups }
  if (!dryRun && tree.archivedPath !== null) {
    rollback.commands.push(`Copy-Item -Recurse -Force '${tree.archivedPath}' '${treeDir}'   # 还原树内包`)
  }
  for (const [profileName, backupPath] of Object.entries(rollback.backups)) {
    rollback.commands.push(`Copy-Item -Force '${backupPath}' '${join(dirname(backupPath), 'package.json')}'   # 还原 ${profileName} 的启用/登记状态`)
  }
  return { ok: true, name: packageName, dryRun, tree, profiles, manual, warnings, rollback }
}

/**
 * 极简 semver 范围判断：支持 `||` 并联、`^x.y.z` / `~x.y.z` / `>=x.y.z` / 精确版本 / `*`。
 * 只用于 engines / peer 检查的展示结论，不是完整 semver 实现（x-range、连字符区间等按不满足处理）。
 * @param {string} version 实际版本。
 * @param {string} range 范围表达式。
 * @returns {boolean|null} 是否满足；表达式不认识时 null。
 */
function satisfiesRange(version, range) {
  const text = String(range).trim()
  if (text === '' || text === '*' || text === 'latest' || text === 'x') return true
  // `||` 并联：任一分支满足即可（如 `^22.19 || >=24`）。全部分支都不可判定时才回 null。
  if (text.includes('||')) {
    const branches = text.split('||').map((part) => part.trim()).filter((part) => part.length > 0)
    let sawUnknown = false
    for (const branch of branches) {
      const outcome = satisfiesRange(version, branch)
      if (outcome === true) return true
      if (outcome === null) sawUnknown = true
    }
    return sawUnknown ? null : false
  }
  const parse = (value) => {
    // 去掉 `-prerelease`/`+build`：本实现只比较数值段（与既有行为一致），
    // 但必须先把后缀切掉，否则 `0.3.0-0` 这类写法会被 parseInt 当成 0.3.0 或 NaN。
    const core = String(value).replace(/^[v=\s]+/, '').split(/[-+]/)[0]
    const parts = core.split('.')
    const numbers = parts.map((part) => Number.parseInt(part, 10))
    if (numbers.some((part) => !Number.isFinite(part))) return null
    return numbers
  }
  const actual = parse(version)
  if (actual === null || actual.length < 2) return null
  const compare = (left, right) => {
    for (let index = 0; index < 3; index += 1) {
      const a = left[index] ?? 0
      const b = right[index] ?? 0
      if (a !== b) return a - b
    }
    return 0
  }
  // 空格分隔的**多比较符区间**（如 `>=0.2.3-0 <0.3.0-0`）：逐段求交，任一段不满足即 false。
  // 早期实现只看第一个比较符，导致上界被整段忽略（`>=0.2.3-0 <0.3.0-0` 会把 0.3.0 判成满足）。
  const conjuncts = text.split(/\s+/).map((part) => part.trim()).filter((part) => part.length > 0)
  if (conjuncts.length > 1) {
    let sawUnknown = false
    for (const part of conjuncts) {
      const outcome = satisfiesRange(version, part)
      if (outcome === false) return false
      if (outcome === null) sawUnknown = true
    }
    return sawUnknown ? null : true
  }
  const operatorMatch = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(text)
  if (operatorMatch === null) return null
  const operator = operatorMatch[1] ?? ''
  const bound = parse(operatorMatch[2])
  if (bound === null || bound.length < 1) return null
  const order = compare(actual, bound)
  switch (operator) {
    case '=': return order === 0
    case '>=': return order >= 0
    case '>': return order > 0
    case '<=': return order <= 0
    case '<': return order < 0
    case '^': {
      // ^x.y.z：同主版本（主版本为 0 时同次版本）。
      if (actual[0] !== bound[0]) return false
      if (bound[0] === 0) {
        if ((actual[1] ?? 0) !== (bound[1] ?? 0)) return false
        return compare(actual, bound) >= 0
      }
      return order >= 0
    }
    case '~': {
      if (actual[0] !== bound[0] || (actual[1] ?? 0) !== (bound[1] ?? 0)) return false
      return order >= 0
    }
    default: return actual[0] === bound[0] && (actual[1] ?? 0) === (bound[1] ?? 0)
  }
}

/**
 * 判断一个 peer 是否由 DSH 宿主自带（打进 app.asar），磁盘上查不到。
 *
 * 依据：`@deepseek-ai/*` 与 `react` / `react-dom` 都由宿主安装包提供，
 * 不会出现在 `profiles/node_modules` 里。把它们判成"未安装"是误判，
 * 会让几乎每个插件的依赖检查变成 ok=false，从而把升级按钮全部置灰。
 * @param {string} name peer 包名。
 * @returns {boolean} 是否宿主自带。
 */
function isHostProvidedPeer(name) {
  return name === 'react' || name === 'react-dom' || name.startsWith(`${PROTECTED_SCOPE}/`)
}

/**
 * 当前 DSH 版本（尽力而为）：环境变量优先，读不到就 null（界面按"未知"展示，不拦截）。
 * @returns {string|null} 版本号。
 */
function currentDshVersion() {
  const fromEnv = process.env.DSH_VERSION
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  return null
}

/**
 * 组装一个候选版本的依赖检查（engines.node / engines.dsh / peerDependencies）。
 * 纯本地计算：manifest 由调用方给（来自 registry 元数据）。
 * @param {string} packageName 包名。
 * @param {string} targetVersion 候选版本。
 * @param {any} manifest registry 返回的 manifest（peerDependencies/engines）。
 * @param {string} root 共享树根（peer 是否已在树里）。
 * @returns {{ available: boolean, checks: Array<object>, ok: boolean }} 检查清单。
 */
function buildDependencyChecks(packageName, targetVersion, manifest, root) {
  const checks = []
  const engines = manifest?.engines ?? {}
  if (typeof engines.node === 'string' && engines.node.length > 0) {
    const installed = process.versions?.node ?? null
    const ok = installed !== null ? satisfiesRange(installed, engines.node) : null
    checks.push({ kind: 'node', name: 'node', required: engines.node, installed, ok })
  }
  if (typeof engines.dsh === 'string' && engines.dsh.length > 0) {
    const installed = currentDshVersion()
    const ok = installed !== null ? satisfiesRange(installed, engines.dsh) : null
    checks.push({ kind: 'dsh', name: 'dsh', required: engines.dsh, installed, ok })
  }
  const peers = manifest?.peerDependencies ?? {}
  for (const [peer, range] of Object.entries(peers)) {
    const localManifest = readManifest(join(root, peer))
    const installed = typeof localManifest?.version === 'string' ? localManifest.version : null
    if (installed === null && isHostProvidedPeer(peer)) {
      // 宿主自带（打进 app.asar）的 peer：磁盘上查不到版本，**不能判成"未安装"** ——
      // 那是"本机没有"的误判，会让依赖检查整体 ok=false、把升级按钮白白置灰。
      checks.push({ kind: 'peer', name: peer, required: String(range), installed: null, ok: null, hostProvided: true })
      continue
    }
    const ok = installed !== null ? satisfiesRange(installed, String(range)) : false
    checks.push({ kind: 'peer', name: peer, required: String(range), installed, ok })
  }
  // 只有**明确不满足**（ok === false）才拦；不可判定（null）放行，界面按"未知"展示。
  return { available: true, checks, ok: checks.every((item) => item.ok !== false) }
}

/**
 * 从 pnpm 的混合输出里切出 JSON 主体。
 *
 * **不能用 `lastIndexOf`**：`pnpm view --json` 的对象体里嵌套着 `versions`（对象）、
 * `time`（对象）、还有 `dist`/`exports` 里的数组，最后一个 `{` 落在对象**中间**，
 * 切出来的片段不是合法 JSON —— 实测 `pnpm view dsh-taskboard --json` 的最后一个 `{`
 * 位于 `time` 字段内，解析必然失败（这正是"所有包都报 registry 不可达"的根因）。
 *
 * 做法：从**第一个** `{` 或 `[`（取较早者）开始，再按括号平衡找到它的真实闭合位置，
 * 并正确跳过字符串与转义，避免把 JSON 内部的花括号/方括号当成边界。
 * @param {string} text 原始输出。
 * @returns {string|undefined} JSON 文本；找不到可解析区间时 undefined。
 */
function sliceJsonBody(text) {
  const source = String(text ?? '')
  const obj = source.indexOf('{')
  const arr = source.indexOf('[')
  let start
  if (obj < 0 && arr < 0) return undefined
  if (obj < 0) start = arr
  else if (arr < 0) start = obj
  else start = Math.min(obj, arr)
  const open = source[start]
  const close = open === '{' ? '}' : ']'
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < source.length; index += 1) {
    const char = source[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; continue }
    if (char === open) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * 用 pnpm view 查 registry：name 的最新版本，或 name@version 的 manifest。
 * @param {string} spec 查询规格。
 * @param {{ buildDir: string, registry?: string, timeoutMs: number }} settings 安装设置。
 * @returns {Promise<any>} 解析后的 JSON；失败时 undefined。
 */
async function pnpmView(spec, settings) {
  const outcome = await runPnpm(['view', spec, '--json'], settings.buildDir, Math.min(settings.timeoutMs, 60_000), settings.registry)
  if (outcome.code !== 0) return undefined
  const body = sliceJsonBody(outcome.output)
  if (body === undefined) return undefined
  try {
    return JSON.parse(body)
  } catch {
    return undefined
  }
}

/**
 * 任务化的安装流程（UI 的 升级/回滚 共用）：prepare → build → merge → verify。
 * 与工具的 install 分支同源（同一批底层函数），但带阶段回调并总是覆盖、归档、记历史。
 * @param {{ specs: string[], replace: boolean, kind: string, root: string, buildDir: string, registry?: string, timeoutMs: number, currentProfile?: string }} options 参数。
 * @param {(stage: string, detail: string) => void} onStage 阶段回调。
 * @returns {Promise<object>} 结构化结果。
 */
async function performInstall(options, onStage) {
  const { specs, replace, kind, root, buildDir, registry, timeoutMs } = options
  const invalid = specs.filter((item) => !SAFE_SPEC.test(item))
  if (invalid.length > 0) {
    return { ok: false, stage: 'prepare', error: `包名不合法：${invalid.join(', ')}` }
  }
  onStage('prepare', specs.join('、'))
  const dependencies = {}
  for (const spec of specs) {
    const at = spec.lastIndexOf('@')
    if (at > 0) dependencies[spec.slice(0, at)] = spec.slice(at + 1)
    else dependencies[spec] = 'latest'
  }
  mkdirSync(buildDir, { recursive: true })
  writeFileSync(join(buildDir, 'package.json'), `${JSON.stringify({
    name: 'dsh-shared-tree-build', private: true, version: '0.0.0', dependencies,
  }, null, 2)}\n`, 'utf8')
  writeFileSync(join(buildDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n', 'utf8')

  onStage('build', Object.keys(dependencies).join('、'))
  const installed = await runPnpm(['install', '--no-frozen-lockfile'], buildDir, timeoutMs, registry)
  if (installed.code !== 0) {
    return { ok: false, stage: 'build', error: `pnpm install 失败（exit ${installed.code}）`, output: installed.output.slice(-2500) }
  }
  const buildRoot = join(buildDir, 'node_modules')
  const closure = dependencyClosure(buildRoot, Object.keys(dependencies))
  if (closure.closure.length === 0) {
    return { ok: false, stage: 'build', error: '构建产物里找不到请求的包', output: installed.output.slice(-1500) }
  }

  onStage('merge', `${closure.closure.length} 个包`)
  const archives = {}
  const previousVersions = {}
  if (replace) {
    for (const packageName of closure.closure) {
      if (existsSync(join(root, packageName))) {
        const archived = archiveOldVersion(root, packageName)
        if (archived !== null) {
          archives[packageName] = archived.path
          previousVersions[packageName] = archived.version
        }
      }
    }
  }
  const merged = mergeIntoTree(buildRoot, root, closure.closure, replace)
  const registered = merged.copied.concat(merged.replaced).map((packageName) => {
    const manifest = readManifest(join(root, packageName))
    const hashed = treeHash(join(root, packageName))
    return {
      name: manifest?.name ?? packageName,
      version: manifest?.version ?? null,
      kind: kindOf(manifest),
      sha256: hashed.hash,
      files: hashed.files,
      bytes: hashed.bytes,
      truncated: hashed.truncated,
    }
  })
  if (registered.length > 0) mergeTreeManifest(root, registered, buildDir)
  for (const item of registered) {
    appendHistory(root, {
      name: item.name,
      from: previousVersions[item.name] ?? null,
      to: item.version,
      kind,
      archivedPath: archives[item.name] ?? null,
    })
  }

  onStage('verify', '')
  const verification = computeVerify(root)
  // 装完立刻可见（可见性与启用解耦）：把新包登记为当前 profile 的 link: 依赖——
  // 宿主 readBundles 的候选集合来自 profile 清单，不登记的话面板/树列表看不到刚装的包。
  // persistent=true：安装是显式持久意图，不随 dispose 回滚。profile 解析不到（headless）时
  // autoPinOne 返回 false，只如实记录，不抛错。
  const activated = []
  let activationNote
  if (merged.copied.length > 0) {
    if (typeof options.currentProfile !== 'string' || options.currentProfile.length === 0) {
      activationNote = '当前 profile 解析不到（headless），跳过安装后自动登记；重启带 profile 的宿主后可用 shared_tree action=expose 补登记。'
    } else {
      for (const item of registered) {
        let pinned = false
        try {
          pinned = autoPinOne(root, options.currentProfile, item.name, { persistent: true })
        } catch {
          pinned = false
        }
        activated.push({ name: item.name, pinned })
      }
    }
  }
  return {
    ok: merged.copied.length > 0,
    stage: 'verify',
    specs,
    closure,
    merged,
    registered,
    activated,
    ...(activationNote !== undefined ? { note: activationNote } : {}),
    verify: { same: verification.same, drifted: verification.drifted, unrecorded: verification.unrecorded, missing: verification.missing, healthy: verification.healthy },
    error: merged.copied.length === 0 ? '没有包被写入共享树' : null,
  }
}

// ── 逐插件详情/调试：entry 清单 + profile 覆盖层开关 ─────────────────────────

/**
 * 解析一个 cordis.patch.yml 文本里的 loader 条目（行级，容错优先）。
 * 支持两种形态：块式 `- id: X` + 缩进子键，行内 `- { id: X, disabled: true }`。
 * 只统计**顶层**条目（`-` 在第 0 列）；嵌套在 insert: 下的条目是「插件提供功能」的声明，
 * 也一并收集（flag declared=true），顶层条目是「用户覆盖」的声明（declared=false）。
 * @param {string} text patch 文件文本。
 * @returns {Array<{id: string, name: string|null, disabled: boolean, configKeys: string[], inline: boolean, topLevel: boolean}>} 条目。
 */
function parsePatchEntries(text) {
  const entries = []
  if (typeof text !== 'string') return entries
  const lines = text.split(/\r?\n/)
  /** 当前块式条目与它 `-` 的列位置、config 子块深度。 */
  let current = null
  let dashCol = -1
  let configDepth = -1
  const strip = (value) => String(value).trim().replace(/^['"]|['"]$/g, '')
  /** 行内 map：抓 id / name / disabled 与其余键名。 */
  const collectInline = (raw, topLevel) => {
    const fields = {}
    for (const match of raw.matchAll(/([\w.-]+)\s*:\s*([^,}]+)/g)) fields[match[1]] = strip(match[2])
    if (fields.id === undefined) return
    entries.push({
      id: fields.id,
      name: fields.name ?? null,
      disabled: fields.disabled === 'true',
      configKeys: Object.keys(fields).filter((key) => !['id', 'name', 'disabled', 'insert'].includes(key)),
      inline: true,
      topLevel,
    })
  }
  for (const line of lines) {
    if (/^\s*#/.test(line) || line.trim().length === 0) {
      continue
    }
    const inline = /^(\s*)-\s*\{(.+)\}\s*$/.exec(line)
    if (inline !== null) {
      collectInline(inline[2], inline[1].length === 0)
      current = null
      configDepth = -1
      continue
    }
    const item = /^(\s*)-\s+(.+)$/.exec(line)
    if (item !== null) {
      const col = item[1].length
      const kv = /^([\w.-]+)\s*:\s*(.*)$/.exec(item[2])
      if (kv !== null && kv[1] === 'id') {
        current = { id: strip(kv[2]), name: null, disabled: false, configKeys: [], inline: false, topLevel: col === 0 }
        entries.push(current)
        dashCol = col
        configDepth = -1
      } else {
        current = null
        configDepth = -1
      }
      continue
    }
    const key = /^(\s+)([\w.-]+)\s*:\s*(.*)$/.exec(line)
    if (key === null || current === null || current.inline) continue
    const col = key[1].length
    if (col <= dashCol) continue
    if (configDepth >= 0) {
      if (col > configDepth) { current.configKeys.push(key[2]); continue }
      configDepth = -1
    }
    if (key[2] === 'name') current.name = strip(key[3])
    else if (key[2] === 'disabled') current.disabled = key[3].trim() === 'true'
    else if (key[2] === 'config') configDepth = col
    else current.configKeys.push(key[2])
  }
  return entries
}

/**
 * 读共享树里某个包的补丁文本与解析出的功能项（insert 条目 = 该插件提供的功能）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @returns {{ found: boolean, version: string|null, patchText: string, entries: Array<object>, error?: string }} 结果。
 */
function packageEntries(root, packageName) {
  const dir = join(root, packageName)
  const manifest = readManifest(dir)
  const declared = manifest?.dsh?.bundle
  const relatives = []
  if (typeof declared === 'string') relatives.push(declared)
  else if (typeof declared?.patch === 'string') relatives.push(declared.patch)
  let patchText = ''
  let error
  if (relatives.length === 0) {
    error = '该包没有声明 dsh.bundle.patch，没有可列的功能项'
  } else {
    try {
      patchText = readFileSync(resolve(dir, relatives[0]), 'utf8')
    } catch (failure) {
      error = `补丁文件读不到：${failure instanceof Error ? failure.message : String(failure)}`
    }
  }
  const entries = parsePatchEntries(patchText).filter((entry) => entry.topLevel === false)
  return {
    found: existsSync(dir),
    version: manifest?.version ?? null,
    patchText,
    entries,
    ...(error !== undefined ? { error } : {}),
  }
}

/**
 * 把「某 profile 对某 entry 的覆盖」写进该 profile 自己的 cordis.patch.yml。
 * 规则：禁用/改参数 = 重建该 entry 的**顶层覆盖块**（幂等，不依赖旧块形态）；
 * 启用（disabled=false 且无 config）= 删除覆盖块（让 bundle 自己的补丁生效）。
 * 改前备份为 cordis.patch.yml.bak-shared-tree（覆盖式）。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string} entryId entry id。
 * @param {{ disabled?: boolean, config?: object }} patch 覆盖内容。
 * @returns {{ ok: boolean, error?: string, backupPath?: string, note?: string }} 结果。
 */
function setProfileEntryOverride(root, profileName, entryId, patch) {
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return { ok: false, error: `profile「${profileName}」不存在` }
  if (!/^[\w@/.:-]+$/.test(entryId)) return { ok: false, error: 'entry id 不合法' }
  const disable = patch?.disabled === true
  const config = patch?.config
  if (config !== undefined && (config === null || typeof config !== 'object' || Array.isArray(config))) {
    return { ok: false, error: 'config 必须是对象' }
  }
  const file = join(profile.dir, 'cordis.patch.yml')
  const backupPath = `${file}.bak-shared-tree`
  const patchExists = existsSync(file)
  let text = ''
  let beforeText = null
  try {
    if (patchExists) {
      text = readFileSync(file, 'utf8')
      beforeText = text
      copyFileSync(file, backupPath)
    }
  } catch (failure) {
    return { ok: false, error: `读/备份失败：${failure instanceof Error ? failure.message : String(failure)}` }
  }
  const lines = text.split(/\r?\n/)
  /** 找到该 entryId 的顶层覆盖块：`- id: X`（第 0 列）或行内 `- { id: X, ... }`。 */
  let startIndex = -1
  let inlineBlock = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (/^\s*#/.test(line)) continue
    const inline = /^-\s*\{(.+)\}\s*$/.exec(line)
    if (inline !== null && /(^|[\s{])id\s*:\s*['"]?[\w@/.:-]*/.test(inline[1])) {
      const idMatch = /(?:^|[{,\s])id\s*:\s*['"]?([\w@/.:-]+)/.exec(inline[1])
      if (idMatch !== null && idMatch[1] === entryId) {
        startIndex = index
        inlineBlock = true
        break
      }
    }
    const block = /^-\s+id\s*:\s*['"]?([\w@/.:-]+)['"]?\s*$/.exec(line)
    if (block !== null && block[1] === entryId) {
      startIndex = index
      break
    }
  }
  const renderBlock = () => {
    const block = [`- id: ${entryId}`]
    if (disable) block.push('  disabled: true')
    if (config !== undefined) block.push(`  config: ${JSON.stringify(config)}`)
    return block
  }
  let next
  if (startIndex >= 0) {
    // 启用（无任何覆盖）= 整块删除；否则整块重建。
    if (!disable && config === undefined) {
      next = lines.slice(0, startIndex)
      let endIndex = lines.length
      for (let index = startIndex + 1; index < lines.length; index += 1) {
        if (/^-\s/.test(lines[index])) { endIndex = index; break }
      }
      next = next.concat(lines.slice(endIndex))
    } else {
      let endIndex = lines.length
      if (!inlineBlock) {
        for (let index = startIndex + 1; index < lines.length; index += 1) {
          if (/^-\s/.test(lines[index])) { endIndex = index; break }
        }
      } else {
        endIndex = startIndex + 1
      }
      next = lines.slice(0, startIndex).concat(renderBlock(), lines.slice(endIndex))
    }
  } else {
    if (!disable && config === undefined) {
      return { ok: true, backupPath, note: '该 entry 本来就没有覆盖，已处于启用状态' }
    }
    const header = text.trim().length === 0
      ? ['# 由 dsh-shared-tree 追加的覆盖条目（也可手工编辑/删除）']
      : []
    next = lines.concat(header, renderBlock())
  }
  const out = `${next.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '')}\n`
  try {
    writeFileSync(file, out, 'utf8')
  } catch (failure) {
    return { ok: false, error: `写入失败：${failure instanceof Error ? failure.message : String(failure)}`, backupPath }
  }
  try {
    recordChange(root, { kind: 'patch-file', profile: profileName, file: 'cordis.patch.yml', before: beforeText, after: existsSync(file) ? readFileSync(file, 'utf8') : null })
  } catch {
    // 台账写不进不致命（还原兜底还有 .bak 文件与独立脚本）。
  }
  return { ok: true, backupPath, note: '已写入该 profile 的 cordis.patch.yml 覆盖层，需重启 DSH 生效' }
}

// ── 原版插件详情复刻：描述文档 + 行级功能开关（与 Plugins 页同一套数据与写入链路）──

/**
 * 读一个插件包的描述文档：优先宿主的 readBundleDetail（原版 Plugins 页同源），
 * 服务不可用或读不到时退回包内 README（zh 优先）。
 * @param {any} manager pluginManager 服务（可能为 undefined）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {string} language 语言（zh/en）。
 * @returns {Promise<{ markdown: string, path: string|null, source: 'host'|'readme', found: boolean, error?: string }>} 描述文档。
 */
async function bundleDetailDocument(manager, root, packageName, language) {
  if (manager !== undefined && typeof manager.readBundleDetail === 'function') {
    try {
      const detail = await manager.readBundleDetail(packageName, language)
      if (detail !== undefined && detail !== null && typeof detail === 'object') {
        if (detail.status === 'found' && typeof detail.markdown === 'string' && detail.markdown.length > 0) {
          return { markdown: detail.markdown, path: typeof detail.path === 'string' ? detail.path : null, source: 'host', found: true }
        }
        if (detail.status === 'missing') {
          return { markdown: '', path: null, source: 'host', found: false }
        }
      }
    } catch {
      // 服务抛错时落到 README 兜底。
    }
  }
  const dir = join(root, packageName)
  for (const candidate of ['README.zh.md', 'README.zh-CN.md', 'README.md']) {
    const full = join(dir, candidate)
    if (!existsSync(full)) continue
    try {
      return { markdown: readFileSync(full, 'utf8'), path: candidate, source: 'readme', found: true }
    } catch {
      continue
    }
  }
  return { markdown: '', path: null, source: 'readme', found: false, error: '该包没有描述文档' }
}

/**
 * 解析原版 LocalizedText（string | {en, [locale]}）为单一语言文本。
 * @param {any} value 字段值。
 * @param {string} lang 目标语言（zh/en）。
 * @returns {string|null} 解析结果；无值为 null。
 */
function resolveLocalized(value, lang) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value.length > 0 ? value : null
  if (typeof value === 'object') {
    const preferred = typeof value[lang] === 'string' && value[lang].length > 0 ? value[lang] : null
    if (preferred !== null) return preferred
    if (typeof value.en === 'string' && value.en.length > 0) return value.en
    const first = Object.values(value).find((item) => typeof item === 'string' && item.length > 0)
    return first ?? null
  }
  return null
}

/**
 * 列一个插件包的功能开关行：优先宿主 listPlugins()（原版同源，含 enabled/phase/readOnlyReason），
 * 按 moduleName 归属过滤；并从 listBundles() 的 BundleRowInfo.meta（PluginLocalizedMeta）join 出
 * 原版面板显示的行级 title/description——**同一数据源，不自造元数据**。
 * 服务不可用时回退为补丁解析结果（只读展示，无 title/description）。
 * @param {any} manager pluginManager 服务（可能为 undefined）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {string} lang 展示语言（zh/en）。
 * @returns {Promise<{ rows: Array<object>, manageable: boolean, source: 'host'|'patch' }>} 行清单。
 */
async function bundleRows(manager, root, packageName, lang = 'zh') {
  if (manager !== undefined && typeof manager.listPlugins === 'function') {
    try {
      const plugins = await manager.listPlugins()
      const base = (Array.isArray(plugins) ? plugins : [])
        .filter((item) => item !== null && typeof item === 'object' && (item.moduleName === packageName || item.patchId === packageName))
        .map((item) => ({
          entryId: typeof item.entryId === 'string' ? item.entryId : null,
          rowId: typeof item.rowId === 'string' ? item.rowId : typeof item.id === 'string' ? item.id : null,
          moduleName: typeof item.moduleName === 'string' ? item.moduleName : null,
          enabled: item.enabled === true,
          phase: typeof item.phase === 'string' ? item.phase : null,
          readOnlyReason: typeof item.readOnlyReason === 'string' ? item.readOnlyReason : null,
        }))
      if (base.length > 0) {
        // 行级 title/description 来自 listBundles 的 BundleRowInfo.meta（原版面板同一字段）。
        let rows = base
        try {
          const bundles = typeof manager.listBundles === 'function' ? await manager.listBundles() : []
          const bundle = (Array.isArray(bundles) ? bundles : []).find((item) => item?.name === packageName)
          const metaByModule = new Map()
          for (const row of Array.isArray(bundle?.rows) ? bundle.rows : []) {
            if (typeof row?.moduleName !== 'string') continue
            if (!metaByModule.has(row.moduleName)) {
              metaByModule.set(row.moduleName, {
                title: resolveLocalized(row.meta?.title, lang),
                description: resolveLocalized(row.meta?.description, lang),
              })
            }
          }
          rows = base.map((row) => {
            const meta = metaByModule.get(row.moduleName ?? '') ?? {}
            return { ...row, title: meta.title ?? null, description: meta.description ?? null }
          })
        } catch {
          // meta 拿不到不致命：行仍有开关与状态，只是没有展示文案。
        }
        return { rows, manageable: true, source: 'host' }
      }
    } catch {
      // 服务抛错时落到补丁解析兜底。
    }
  }
  const parsed = packageEntries(root, packageName)
  return {
    rows: parsed.entries.map((entry) => ({
      entryId: entry.id,
      rowId: entry.id,
      moduleName: packageName,
      enabled: entry.disabled !== true,
      phase: null,
      readOnlyReason: 'pluginManager 不可用，开关只读（可改用 shared_tree 工具或重启后重试）',
    })),
    manageable: false,
    source: 'patch',
  }
}

/**
 * 解析描述文档图片的磁盘路径（原版 serveDetailFile 的复刻）。
 * rel 先按文档所在目录解析，再按包目录解析；两者都必须落在包目录内（防穿越）。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {string} rel 图片引用（相对路径）。
 * @param {string|null} docPath 文档路径（相对包目录或绝对）。
 * @returns {string|null} 存在的图片绝对路径；找不到为 null。
 */
function detailImagePath(root, packageName, rel, docPath) {
  if (typeof rel !== 'string' || rel.length === 0 || /^[\w-]+:\/\//.test(rel)) return null
  const packageDir = resolve(join(root, packageName))
  const docDir = typeof docPath === 'string' && docPath.length > 0 ? dirname(resolve(join(root, packageName), docPath)) : packageDir
  const candidates = [resolve(docDir, rel), resolve(packageDir, rel)]
  let packageReal = null
  try {
    packageReal = realpathSync(packageDir)
  } catch {
    return null
  }
  for (const candidate of candidates) {
    // 字面路径必须落在包目录内（防 ../、绝对路径、doc 参数操纵）。
    if (!candidate.startsWith(packageDir + sep) && candidate !== packageDir) continue
    if (!existsSync(candidate)) continue
    let stat
    try {
      stat = statSync(candidate)
    } catch {
      continue
    }
    // 符号链接/junction 一律拒绝（防指向包外的越界读取——共享树里 junction 是常态）。
    if (stat.isSymbolicLink() || lstatSync(candidate).isSymbolicLink()) continue
    if (!stat.isFile()) continue
    // realpath 之后再比一次前缀：中间目录若也是链接，字面前缀会骗过上面的检查。
    let candidateReal = null
    try {
      candidateReal = realpathSync(candidate)
    } catch {
      continue
    }
    if (candidateReal === packageReal || candidateReal.startsWith(packageReal + sep)) return candidate
  }
  return null
}

/** 图片扩展名 → content-type。 */
const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.webp': 'image/webp', '.bmp': 'image/bmp', '.avif': 'image/avif',
}

/**
 * 汇总一个包的调试信息：加载状态、清单一致性、引用面、功能项。 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @param {any[]|undefined} bundles 当前 profile 的 bundle 清单。
 * @returns {object} 调试快照。
 */
function buildDebugInfo(root, packageName, bundles) {
  const manifest = readManifest(join(root, packageName))
  const recorded = readTreeManifest(root).packages.find((item) => item?.name === packageName)
  let hashOk = null
  if (recorded !== undefined && typeof recorded.sha256 === 'string' && existsSync(join(root, packageName))) {
    const hashed = treeHash(join(root, packageName))
    hashOk = hashed.truncated ? null : hashed.hash === recorded.sha256
  }
  const row = (bundles ?? []).find((item) => item?.name === packageName)
  const entries = packageEntries(root, packageName)
  return {
    name: packageName,
    version: manifest?.version ?? null,
    kind: kindOf(manifest),
    dshKeys: manifest?.dsh === undefined || manifest?.dsh === null ? [] : Object.keys(manifest.dsh),
    inCurrentProfile: row === undefined
      ? { known: false }
      : { known: true, enabled: row.enabled === true, availability: row.availability ?? null, rows: Array.isArray(row?.rows) ? row.rows.length : 0, source: typeof row?.source === 'string' ? row.source : null },
    hashOk,
    entriesCount: entries.entries.length,
    entriesError: entries.error ?? null,
    referenced: profileImpact(root, packageName, manifest?.version ?? null).profiles.filter((item) => item.referenced).map((item) => item.profile),
  }
}

/**
 * 升级后逐 profile 验证：引用该包的每个 profile 解析到哪个版本、是否启用。
 * @param {string} root 共享树根。
 * @param {string} packageName 包名。
 * @returns {{ name: string, treeVersion: string|null, rows: Array<object> }} 结果。
 */
function checkProfilesAfterUpgrade(root, packageName) {
  const treeVersion = readManifest(join(root, packageName))?.version ?? null
  const { profiles } = profileImpact(root, packageName, treeVersion)
  return {
    name: packageName,
    treeVersion,
    rows: profiles
      .filter((row) => row.referenced)
      .map((row) => ({
        profile: row.profile,
        version: row.version,
        via: row.via,
        matchesTree: row.version === null ? null : row.version === treeVersion,
        enabled: row.enabled,
      })),
  }
}

/**
 * 把共享树里的一个 bundle 加进 / 移出某个 profile 的 dsh.profile.bundles。
 * 改前把该 profile 的 package.json 备份为 package.json.bak-shared-tree（覆盖式）。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string} packageName 包名。
 * @param {boolean} enabled true=加入，false=移除。
 * @param {{persistent?: boolean}} [options] persistent=true：**不记生命周期 restore 台账**，
 *   插件停用/DSH 重启时不回滚这条改动（仍留 .bak 备份可手工恢复）。用于用户显式的跨 profile
 *   启用/停用——那是持久配置意图，不该被本插件的 dispose 抹掉（与 setPanelVisibility 同语义）。
 *   缺省 false：保持既有语义（随停用还原）。
 * @returns {{ ok: boolean, error?: string, backupPath?: string, note?: string, changed?: boolean }} 结果。
 *   changed=false 表示清单已是目标状态（幂等命中），没有写文件、也没有生成 .bak。
 */
function setProfileBundle(root, profileName, packageName, enabled, options = {}) {
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return { ok: false, error: `profile「${profileName}」不存在` }
  if (!SAFE_SPEC.test(packageName)) return { ok: false, error: '包名不合法' }
  const declared = profile.manifest?.dsh?.profile?.bundles
  const entries = Array.isArray(declared) ? declared.filter((item) => typeof item === 'string') : []
  // 幂等（D4 修复前置检查）：清单已表达目标状态就立即返回，不写文件、不做 .bak 备份。
  // disabled 的"已是目标状态"要同时排除精确条目与 `name/<sub>` 子条目（停用必须连子条目一起清）。
  const hasSelfOrSub = entries.some((entry) => entry === packageName || entry.startsWith(`${packageName}/`))
  if (enabled ? entries.includes(packageName) : !hasSelfOrSub) {
    return { ok: true, changed: false, backupPath: undefined, note: '已是目标状态，未改写文件' }
  }
  const file = join(profile.dir, 'package.json')
  const backupPath = `${file}.bak-shared-tree`
  let beforeText = null
  try {
    beforeText = existsSync(file) ? readFileSync(file, 'utf8') : null
  } catch {
    beforeText = null
  }
  try {
    copyFileSync(file, backupPath)
  } catch (error) {
    return { ok: false, error: `备份失败：${error instanceof Error ? error.message : String(error)}` }
  }
  // 启用（D4 修复）：**只追加**到末尾，不先 filter 掉同名条目——旧实现会把已有条目挪到
  // 数组末尾，改变其他条目的相对顺序（对用户手排的清单是意外改写）。
  // 停用：按原顺序移除 packageName 与 `packageName/<sub>` 子条目。
  const next = enabled ? [...entries, packageName] : entries.filter((entry) => entry !== packageName && !entry.startsWith(`${packageName}/`))
  profile.manifest.dsh = profile.manifest.dsh ?? {}
  profile.manifest.dsh.profile = profile.manifest.dsh.profile ?? {}
  profile.manifest.dsh.profile.bundles = next
  try {
    writeFileSync(file, `${JSON.stringify(profile.manifest, null, 2)}\n`, 'utf8')
  } catch (error) {
    return { ok: false, error: `写入失败：${error instanceof Error ? error.message : String(error)}`, backupPath }
  }
  // persistent=true 刻意不进 restore 台账：否则本插件 dispose（DSH 重启/停用）会把用户
  // 显式的跨 profile 启用/停用一并回滚。缺省仍记台账（既有语义不变）。
  if (options.persistent !== true) {
    try {
      recordChange(root, { kind: 'profile-bundles', profile: profileName, file: 'package.json', before: beforeText, after: readFileSync(file, 'utf8') })
    } catch {
      // 台账写不进不致命（还原兜底还有 .bak 文件与独立脚本）。
    }
  }
  return { ok: true, changed: true, backupPath, note: enabled ? '已加入该 profile 的 dsh.profile.bundles，需重启该 profile 生效' : '已移出该 profile 的 dsh.profile.bundles，需重启该 profile 生效' }
}

/** 面板可见性登记台账：记录本插件写进各 profile `dependencies` 的 `link:` 引用（用于精确撤销）。 */
const PANEL_LEDGER_FILE = '.dsh-shared-tree-panel.json'

/**
 * 读面板可见性台账。
 * @param {string} root 共享树根。
 * @returns {{scheme: string, profiles: Record<string, Record<string, {spec: string, at: string, hadDependencies: boolean}>>}} 台账。
 */
function readPanelLedger(root) {
  try {
    const raw = JSON.parse(readFileSync(join(root, PANEL_LEDGER_FILE), 'utf8'))
    if (raw !== null && typeof raw === 'object' && typeof raw.profiles === 'object' && raw.profiles !== null) return raw
  } catch {
    // 缺失/损坏按空台账处理，写入时整体重写。
  }
  return { scheme: 'dsh-shared-tree-panel/1', profiles: {} }
}

/**
 * 写面板可见性台账。
 * @param {string} root 共享树根。
 * @param {object} ledger 台账。
 */
function writePanelLedger(root, ledger) {
  ledger.scheme = 'dsh-shared-tree-panel/1'
  ledger.updated = new Date().toISOString()
  writeFileSync(join(root, PANEL_LEDGER_FILE), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8')
}

/**
 * 面板可见性报告：树里的 bundle 有哪些当前 profile 能看到 / 看不到。
 *
 * 「可见」必须用**宿主插件页自己的判据**（2026-12-11 修正）：
 * 页内 `available` 要求 `(installed || official || error !== undefined)`，而树内包既非
 * 官方、也没有宿主 error 可言，所以真正决定它出不出现的是 **installed**——该 profile
 * `package.json` 的 `dependencies` 里有没有入口。只在 `dsh.profile.bundles` 里启用、
 * 却没有 `dependencies` 入口的包**不会**出现在面板里（实测 writing profile 因此被误报 8 个）。
 * 旧实现把 `dsh.profile.bundles ∪ dependencies` 都算「可见」，正是「以为已登记、点进去
 * 详情页没有内容」的来源。判据复用 `profileBundleState().listed`，不另写一套。
 *
 * 额外标出 `components`：entry id 已被**另一个树内 bundle** 声明的包（如 dsh-mnemon 的 strategy 组件）。
 * 这类包即便登记成 link: 依赖也不该在面板里当成独立插件启用——会重复插入 entry id（issue #470）。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @returns {{ok: boolean, error?: string, profile?: string, visible?: string[], hidden?: string[], treeBundles?: string[], components?: Array<{name: string, owner: string, entryId: string}>, linkPlugins?: Array<object>}} 报告。
 */
function panelReport(root, profileName) {
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return { ok: false, error: `profile「${profileName}」不存在` }
  const deps = profile.manifest?.dependencies ?? {}
  // D5：scanTree 只跑一次，完整结果同时喂 bundle 过滤与 scanProfileLinks。
  const treeItems = scanTree(root)
  const bundles = treeItems.filter((item) => item.hasBundle === true)
  // entry id 所有者表：与"是否已启用"无关，纯看树内声明，所以未启用的组件也能识别出来。
  const owners = new Map()
  const idsByName = new Map()
  for (const item of bundles) {
    const ids = bundleEntryIds(join(root, item.name))
    idsByName.set(item.name, ids)
    for (const id of ids) if (!owners.has(id)) owners.set(id, item.name)
  }
  const components = []
  for (const item of bundles) {
    for (const id of idsByName.get(item.name) ?? []) {
      const owner = owners.get(id)
      if (owner !== undefined && owner !== item.name) {
        components.push({ name: item.name, owner, entryId: id })
        break
      }
    }
  }
  const treeBundles = bundles.map((item) => item.name)
  // 与宿主 available 同源的「真的能在面板里打开」判定（installed + bundle + !HIDDEN + listedByDefault）。
  const state = profileBundleState(root, profileName)
  const listedNames = new Set((state.rows ?? []).filter((row) => row.listed === true).map((row) => row.name))
  // link: 自建插件的面板可见性（additive）：宿主 available 同样要求 installed
  // （该 profile 的 dependencies 里有入口）。跨 profile 汇总，标出来源 profile 与
  // 是否已在本 profile 登记（visible）。
  const treeNameSet = new Set(treeBundles)
  const linkPlugins = scanProfileLinks(root, treeItems).rows
    .filter((row) => row.kind === 'bundle' && !treeNameSet.has(row.name))
    .map((row) => ({
      name: row.name,
      profile: row.profile,
      target: row.target,
      version: row.version,
      enabledInSource: row.enabled,
      visible: typeof deps[row.name] === 'string',
    }))
  return {
    ok: true,
    profile: profileName,
    treeBundles,
    // 判据：与官方插件页 available 的 installed 段同源（见上）。
    visibleBasis: 'installed',
    visible: treeBundles.filter((name) => listedNames.has(name)),
    hidden: treeBundles.filter((name) => !listedNames.has(name)),
    components,
    linkPlugins,
  }
}

/**
 * 一个 profile 对一批包的「安装 / 启停 / 可导航」状态（只读，不写任何文件）。
 *
 * 数据来源（全部真实数据，不估算）：
 *   - installed：该 profile package.json 的 **dependencies 里有没有这个名字**（任意 spec 形态：
 *     `link:`、registry 版本号都算）——与宿主 readBundles 的 installed 口径
 *     （`dependencies.includes(name)`）逐字一致。旧实现只认「link: 且目标可解析」，导致
 *     用 registry 依赖装的树内插件被误判 installed=false；
 *   - resolvable：**按名真的解析得到**（三条任一成立：共享树 `<root>/<name>` 存在 /
 *     profile `node_modules/<name>` 存在 / dependencies 是 `link:` 且目标存在）。
 *     这是「能不能启用」的门禁判据——共享树在 `<profiles>/node_modules`，沿 Node 祖先链
 *     对所有 profile 按名可见，所以树内包恒 resolvable：可见性/登记与可用性解耦，
 *     「没登记 dependencies」不构成「不能启用」（2026-12-07 定案）；
 *   - treeInstalled：resolvable 且解析到的实体目录在共享树内（realpath 比对）；
 *   - enabled：该 profile 的 **dsh.profile.bundles** 清单（含 `name/<sub>` 子条目）；
 *   - listedByDefault：包清单的 **dsh.bundle.listedByDefault**（未声明为 null）；
 *   - listed / navigable：宿主插件页 available 判据三段全部成立——
 *     ① 不在宿主 **HIDDEN_BUNDLES** 名单；② `listedByDefault !== false || enabled || installed`
 *     （rowsRunning 插件侧不可判，不估算、不计入）；③ installed（树内包非 official，
 *     宿主 error 字段插件侧不可判）。另要求 resolveBundlePage 判定为真 bundle
 *     （client-only / 组件 / 纯库明确降级为不可导航，navigable 是 listed 的别名，
 *     权威字段是 listed）。
 *   - 组件（entry id 已被另一个树内 bundle 声明）如实带回 component 字段，不吞掉。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string[]} [packageNames] 要查的名字；省略 = 树内全部插件语义的包。
 * @returns {{ ok: boolean, error?: string, profile: string, rows: Array<object> }} 状态行。
 */
function profileBundleState(root, profileName, packageNames) {
  const fail = (error) => ({ ok: false, error, profile: profileName, rows: [] })
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return fail(`profile「${profileName}」不存在`)
  const treeItems = scanTree(root)
  const declaredBundles = Array.isArray(profile.manifest?.dsh?.profile?.bundles)
    ? profile.manifest.dsh.profile.bundles.filter((item) => typeof item === 'string')
    : []
  const deps = profile.manifest?.dependencies ?? {}
  const owners = treeEntryOwners(root, treeItems)
  const want = Array.isArray(packageNames) && packageNames.length > 0
    ? packageNames
    : treeItems.filter((item) => item.plugin === true).map((item) => item.name)
  const rows = []
  for (const name of want) {
    const enabled = declaredBundles.some((entry) => entry === name || entry.startsWith(`${name}/`))
    const depSpec = typeof deps[name] === 'string' && deps[name].length > 0 ? deps[name] : undefined
    // installed = dependencies 里有名字（任意 spec）——宿主 readBundles 同口径。
    const installed = depSpec !== undefined
    // 解析实体：link: 目标优先（尊重用户写的等价 link:），否则树内、再否则 profile node_modules。
    const linkReal = linkRealDir(profile.dir, depSpec)
    let resolvedDir = linkReal
    if (resolvedDir === null) {
      for (const candidate of [join(root, name), join(profile.dir, 'node_modules', name)]) {
        if (existsSync(candidate)) {
          try {
            resolvedDir = realpathSync(candidate)
          } catch {
            resolvedDir = candidate
          }
          break
        }
      }
    }
    const resolvable = resolvedDir !== null
    const treeInstalled = resolvable && isInsideTree(root, resolvedDir)
    const page = resolveBundlePage(root, name, { treeItems })
    const dir = page.kind === 'missing' ? null : page.dir
    const manifestOfPackage = dir === null ? undefined : readManifest(dir)
    const declared = manifestOfPackage?.dsh?.bundle
    const listedByDefault = typeof declared?.listedByDefault === 'boolean' ? declared.listedByDefault : null
    const hidden = HIDDEN_BUNDLES.has(name)
    let component = null
    if (dir !== null) {
      for (const id of bundleEntryIds(dir)) {
        const owner = owners.get(id)
        if (owner !== undefined && owner !== name) { component = { owner, entryId: id }; break }
      }
    }
    const isBundle = page.kind === 'bundle'
    const listed = isBundle
      && !hidden
      && (listedByDefault !== false || enabled || installed)
      && installed
    rows.push({
      name,
      enabled,
      installed,
      // resolvable = 启停门禁（按名解析得到）；树内包沿祖先链恒 true。
      resolvable,
      treeInstalled,
      listed,
      // navigable 与 listed 同值（别名）；权威字段是 listed。
      navigable: listed,
      listedByDefault,
      kind: page.kind === 'missing' ? 'missing' : kindOf(manifestOfPackage),
      hidden,
      component,
    })
  }
  return { ok: true, profile: profileName, rows }
}

/**
 * 按名字收集**所有 profile** 的 link: 自建插件目标（去重），并给出同名多实现的冲突名单。
 *
 * 跨 profile 登记/启用时，目标插件可能只在别的 profile 里以 link: 声明（如 dsh-mcp-dkl-panel
 * 只在 desktop），本 profile 的 dependencies 里没有它——所以解析不能只看本 profile 的行。
 * @param {Array<object>} rows scanProfileLinks 的全部行。
 * @returns {{ targets: Map<string, Set<string>>, conflictNames: Set<string> }} 名字→目标集合、冲突名集合。
 */
function linkTargetsByName(rows) {
  const targets = new Map()
  for (const row of rows) {
    if (!targets.has(row.name)) targets.set(row.name, new Set())
    targets.get(row.name).add(row.target)
  }
  const conflictNames = new Set()
  for (const [name, set] of targets) if (set.size > 1) conflictNames.add(name)
  return { targets, conflictNames }
}

/**
 * 解析一个目标名的**真实包目录**与可登记性（跨 profile）。
 *
 * 两种来源：① 共享树内的包（`<root>/<name>`，优先）；② 任一 profile 以 `link:` 安装的
 * 自建插件（目录在树外）。第二种是「自建插件在别的 profile 里看不到」的根因修复：
 * 旧实现只认树内目录，link: 插件一律以「不在共享树里」被 skip。
 * 同名多实现（conflictNames）不自动挑选，要求人工消解。
 * @param {string} root 共享树根。
 * @param {string} name 包名。
 * @param {Map<string, Set<string>>} targets linkTargetsByName 的目标表。
 * @param {Set<string>} conflictNames 同名多实现冲突名集合。
 * @returns {{ dir: string, from: 'tree'|'link' } | { reason: string }} 目录与来源，或跳过原因。
 */
function resolvePanelTarget(root, name, targets, conflictNames) {
  const treeDir = join(root, name)
  if (existsSync(treeDir)) return { dir: treeDir, from: 'tree' }
  if (conflictNames.has(name)) {
    return { reason: '同名多实现（多个 profile link 到不同目标），请先人工消解冲突再登记' }
  }
  const set = targets.get(name)
  if (set === undefined || set.size === 0) {
    return { reason: '不在共享树里，也不是任何 profile 的 link: 自建插件' }
  }
  const target = [...set][0]
  if (!existsSync(target)) return { reason: `link: 目标目录不存在（${target}）` }
  return { dir: target, from: 'link' }
}

/**
 * 读 link: 依赖 spec 指向的真实目录（存在才返回；realpath 优先，读不到回退字面路径）。
 * @param {string} baseDir spec 的解析基准目录（profile 目录）。
 * @param {string|undefined} spec 依赖值。
 * @returns {string|null} 真实目录绝对路径；不是 link: 或目录不存在时 null。
 */
function linkRealDir(baseDir, spec) {
  if (typeof spec !== 'string' || !spec.startsWith('link:')) return null
  const raw = spec.slice('link:'.length)
  if (raw.length === 0) return null
  const target = resolve(baseDir, raw)
  if (!existsSync(target)) return null
  try {
    return realpathSync(target)
  } catch {
    return target
  }
}

/**
 * 一个真实目录是否落在共享树内（两边都经 realpath，链接中间目录不会骗过前缀比较）。
 * @param {string} root 共享树根。
 * @param {string|null} realDir 真实目录。
 * @returns {boolean} 是否树内。
 */
function isInsideTree(root, realDir) {
  if (typeof realDir !== 'string') return false
  let treeReal
  try {
    treeReal = realpathSync(root)
  } catch {
    treeReal = root
  }
  return realDir === treeReal || realDir.startsWith(treeReal + sep)
}

/**
 * 树内 bundle 的 entry id 所有权表：entry id → 首个声明它的树内 bundle 包名。
 * 与启用状态无关（与 setPanelVisibility 的 componentOwners / panelReport 的 owners 同源），
 * 所以未启用的组件也能被识别出来。
 * @param {string} root 共享树根。
 * @param {Array<object>} treeItems scanTree(root) 结果。
 * @returns {Map<string, string>} entry id → owner 包名。
 */
function treeEntryOwners(root, treeItems) {
  const owners = new Map()
  for (const item of Array.isArray(treeItems) ? treeItems : []) {
    if (item?.hasBundle !== true || typeof item.name !== 'string') continue
    for (const id of bundleEntryIds(join(root, item.name))) {
      if (!owners.has(id)) owners.set(id, item.name)
    }
  }
  return owners
}

/**
 * 解析一个名字的「插件功能页」可导航性：宿主 openBundle(name) 的详情页能否真的渲染出来。
 *
 * 与 setPanelVisibility 的组件判据**完全同源**（treeEntryOwners 的 entry id 所有权，
 * 与启用状态无关），不另写一套。目标可来自树内，也可来自任一 profile 的 link: 自建插件
 * （复用 resolvePanelTarget 解析目录）。
 * @param {string} root 共享树根。
 * @param {string} name 包名。
 * @param {{ treeItems?: Array<object> }} [options] treeItems：scanTree(root) 结果，传入即复用（D5）。
 * @returns {{ ok: true, kind: 'bundle', dir: string, from: 'tree'|'link' }
 *   | { ok: false, kind: 'client-only', dir: string }
 *   | { ok: false, kind: 'component', dir: string, owner: string, entryId: string }
 *   | { ok: false, kind: 'library', dir: string }
 *   | { ok: false, kind: 'missing', reason: string }} 可导航性判定。
 */
function resolveBundlePage(root, name, options = {}) {
  const treeItems = Array.isArray(options.treeItems) ? options.treeItems : scanTree(root)
  const allLinkRows = scanProfileLinks(root, treeItems).rows
  const { targets, conflictNames } = linkTargetsByName(allLinkRows)
  const resolved = resolvePanelTarget(root, name, targets, conflictNames)
  if (resolved.reason !== undefined) {
    return { ok: false, kind: 'missing', reason: resolved.reason }
  }
  const dir = resolved.dir
  const manifest = readManifest(dir)
  const hasBundle = manifest?.dsh?.bundle !== undefined && manifest.dsh.bundle !== null
  const hasClient = manifest?.dsh?.client !== undefined && manifest.dsh.client !== null
  if (!hasBundle) {
    // 有 dsh.client 无 dsh.bundle = 仅浏览器侧，宿主不会为它开插件功能页；连 dsh 清单都没有 = 纯库。
    return hasClient ? { ok: false, kind: 'client-only', dir } : { ok: false, kind: 'library', dir }
  }
  // 组件：entry id 已被**另一个树内 bundle** 声明（所有权判定，与启用无关）。
  const owners = treeEntryOwners(root, treeItems)
  for (const id of bundleEntryIds(dir)) {
    const owner = owners.get(id)
    if (owner !== undefined && owner !== name) {
      return { ok: false, kind: 'component', dir, owner, entryId: id }
    }
  }
  return { ok: true, kind: 'bundle', dir, from: resolved.from }
}

/**
 * 让共享树里的包 / 该 profile 的 link: 自建插件出现在官方 Plugins 面板。
 *
 * 做法：把包登记为当前 profile 的 `dependencies[name] = "link:<绝对路径>"`：
 * - 宿主 `pluginManager.readBundles()` 的候选集合来自 profile 清单，因此面板能看到它
 *   （`installed: true / enabled: false`），可打开配置页、可在面板里自行启用；
 * - **不写 `dsh.profile.bundles`**：登记不等于加载，启用状态仍由 bundles 清单决定。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string[]|string} packageNames 包名（或逗号分隔的多个）。
 * @param {boolean} exposed true=登记为可见；false=撤销本插件写过的登记。
 * @param {{ persistent?: boolean }} [options] persistent=true：**不记生命周期 restore 台账**，
 *   插件停用/DSH 重启时不回滚这条登记（仍留 .bak 备份与面板台账，可用 expose=false 精确撤销）。
 *   用于用户显式要求的跨 profile 登记——那是持久配置意图，不该被本插件的 dispose 抹掉。
 *   缺省 false：保持既有语义（当前 profile 的自动登记随停用还原）。
 * @returns {{ok: boolean, error?: string, changed?: string[], kept?: string[], skipped?: Array<{name: string, reason: string}>, note?: string}} 结果。
 */
function setPanelVisibility(root, profileName, packageNames, exposed, options = {}) {
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return { ok: false, error: `profile「${profileName}」不存在` }
  const requested = (Array.isArray(packageNames) ? packageNames : [packageNames])
    .flatMap((item) => String(item ?? '').split(','))
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (requested.length === 0) return { ok: false, error: 'target is required' }

  const file = join(profile.dir, 'package.json')
  let beforeText = null
  try {
    beforeText = existsSync(file) ? readFileSync(file, 'utf8') : null
  } catch {
    beforeText = null
  }
  if (beforeText === null) return { ok: false, error: '读不到该 profile 的 package.json' }

  let manifest
  try {
    manifest = JSON.parse(beforeText)
  } catch (error) {
    return { ok: false, error: `package.json 解析失败：${error instanceof Error ? error.message : String(error)}` }
  }

  const ledger = readPanelLedger(root)
  ledger.profiles[profileName] = ledger.profiles[profileName] ?? {}
  const record = ledger.profiles[profileName]
  const changed = []
  const kept = []
  const skipped = []

  // 跨 profile 的 link: 目标表：目标插件可能只在别的 profile 里声明，解析不能只看本 profile。
  // D5：scanTree 只跑一次，完整结果同时喂 scanProfileLinks 与组件识别的 bundle 过滤。
  const treeItems = scanTree(root)
  const allLinkRows = scanProfileLinks(root, treeItems).rows
  const { targets: linkTargets, conflictNames: linkConflicts } = linkTargetsByName(allLinkRows)

  // 组件识别：entry id 已被**另一个树内 bundle** 声明（与是否启用无关，纯看树内声明，
  // 所以未启用的组件也能识别——与原实现一致，不削弱）。这种包登记成可见只会诱发 issue #470。
  // 判据与 resolveBundlePage / panelReport **同源**（都走 treeEntryOwners），不另写一套：
  // 两处各写一份实现正是组件识别最容易分叉的地方（审查 R1）。
  const componentOwners = new Map()
  if (exposed) {
    const entryOwners = treeEntryOwners(root, treeItems)
    for (const item of treeItems) {
      if (item.hasBundle !== true) continue
      for (const id of bundleEntryIds(join(root, item.name))) {
        const owner = entryOwners.get(id)
        if (owner !== undefined && owner !== item.name) {
          componentOwners.set(item.name, { owner, entryId: id })
          break
        }
      }
    }
  }

  for (const name of requested) {
    if (name === PROTECTED_SCOPE || name.startsWith(`${PROTECTED_SCOPE}/`)) {
      skipped.push({ name, reason: '受保护的安装目录 scope，不登记' })
      continue
    }
    if (!SAFE_SPEC.test(name)) {
      skipped.push({ name, reason: '包名不合法' })
      continue
    }
    const resolved = resolvePanelTarget(root, name, linkTargets, linkConflicts)
    if (resolved.reason !== undefined) {
      skipped.push({ name, reason: resolved.reason })
      continue
    }
    const dir = resolved.dir
    const manifestOfPackage = readManifest(dir)
    if (manifestOfPackage?.dsh?.bundle === undefined || manifestOfPackage.dsh.bundle === null) {
      skipped.push({ name, reason: '不是 bundle（没有 dsh.bundle），官方面板不会按插件列出' })
      continue
    }
    const conflict = componentOwners.get(name)
    if (conflict !== undefined) {
      skipped.push({
        name,
        reason: `它的 entry id「${conflict.entryId}」已由已启用的 ${conflict.owner} 提供（是组件，不是独立插件）；`
          + '登记进面板会诱使别人把它当独立 bundle 启用，导致重复 entry id（issue #470）',
      })
      continue
    }
    const spec = `link:${dir.replace(/\\/g, '/')}`
    const dependencies = manifest.dependencies ?? {}
    const current = typeof dependencies[name] === 'string' ? dependencies[name] : undefined
    if (exposed) {
      // 幂等命中（两条判据，任一成立都不写文件）：
      // ① 依赖值与我们写的 spec 逐字相同；
      // ② 依赖值已是 link: 且 realpath 指向同一目录（相对/绝对/斜杠方向不同的等价写法）——
      //    宿主 readBundles() 看的是「dependencies 里有它」来算 installed，等价写法同样成立。
      if (current === spec || linkRealDir(profile.dir, current) === linkRealDir(profile.dir, spec)) {
        kept.push(name)
        continue
      }
      if (current !== undefined) {
        skipped.push({ name, reason: `该 profile 的 dependencies 里已有同名依赖（${current}），不覆盖` })
        continue
      }
      for (const field of ['devDependencies', 'optionalDependencies']) {
        if (typeof manifest[field]?.[name] === 'string') {
          skipped.push({ name, reason: `该 profile 的 ${field} 里已有同名依赖，不覆盖` })
          continue
        }
      }
      if (skipped.some((item) => item.name === name)) continue
      const hadDependencies = manifest.dependencies !== undefined
      manifest.dependencies = { ...dependencies, [name]: spec }
      record[name] = { spec, at: new Date().toISOString(), hadDependencies }
      // 显式重新登记 → 清掉撤销标记（自动登记恢复对它的覆盖）。
      if (record.revoked?.[name] !== undefined) {
        delete record.revoked[name]
        if (Object.keys(record.revoked).length === 0) delete record.revoked
      }
      changed.push(name)
      continue
    }
    // 撤销：只撤销**本插件登记过的、且当前值仍是它**的依赖，绝不误删用户自己写的。
    const registered = record[name]
    if (registered === undefined) {
      skipped.push({ name, reason: '本插件没有为它登记过（可能不是本插件加的依赖）' })
      continue
    }
    if (current !== registered.spec) {
      skipped.push({ name, reason: `当前 dependencies 值已不是本插件写的那条（${current ?? '已移除'}），不撤销` })
      continue
    }
    delete manifest.dependencies[name]
    if (manifest.dependencies !== undefined && Object.keys(manifest.dependencies).length === 0 && registered.hadDependencies !== true) {
      delete manifest.dependencies
    }
    delete record[name]
    // 记住这次显式撤销：自动登记（启动补扫/启用后登记）不再碰它，直到显式 expose=true。
    record.revoked = record.revoked ?? {}
    record.revoked[name] = new Date().toISOString()
    changed.push(name)
  }

  // 「登记后是否真的能出现在宿主 available 里」的如实判定（按名逐个算）：
  //   installed     —— 该 profile 的 dependencies 里现在有它且是可解析的 link:（宿主 readBundles 据此算 installed=true）；
  //   treeInstalled —— link 目标落在共享树内（目录属树内）；
  //   listed        —— 综合判据：宿主详情页 available 要求 (installed || official || error)，登记只保证 installed，
  //                    所以 listed = installed === true（宿主侧 openBundle 能渲染详情页的判据成立）。
  const details = {}
  for (const name of requested) {
    const real = linkRealDir(profile.dir, manifest.dependencies?.[name])
    const installed = real !== null
    details[name] = {
      installed,
      treeInstalled: installed && isInsideTree(root, real),
      listed: installed,
    }
  }
  // 单名调用（autoPinOne / ensureBundleVisible / /panel 单 target）直接把三态提到顶层，方便上层取用。
  const topDetail = requested.length === 1 ? details[requested[0]] : undefined
  const visibility = topDetail !== undefined
    ? { installed: topDetail.installed, treeInstalled: topDetail.treeInstalled, listed: topDetail.listed, details }
    : { details }

  if (changed.length === 0) {
    return { ok: true, changed, kept, skipped, ...visibility, note: skipped.length > 0 ? '没有可改动的项' : '已是最新状态' }
  }

  try {
    copyFileSync(file, `${file}.bak-shared-tree`)
  } catch (error) {
    return { ok: false, error: `备份失败：${error instanceof Error ? error.message : String(error)}` }
  }
  try {
    writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  } catch (error) {
    return { ok: false, error: `写入失败：${error instanceof Error ? error.message : String(error)}` }
  }
  // persistent=true 的登记刻意不进 restore 台账：否则本插件 dispose（DSH 重启/停用）
  // 会把用户显式要求的跨 profile 登记一并回滚。撤销通道仍在：.bak 备份 + 面板台账 + expose=false。
  if (options.persistent !== true) {
    try {
      recordChange(root, {
        kind: exposed ? 'panel-dependencies' : 'panel-dependencies-restore',
        profile: profileName,
        file: 'package.json',
        before: beforeText,
        after: readFileSync(file, 'utf8'),
      })
    } catch {
      // 台账写不进不致命（还原兜底还有 .bak 文件与独立脚本）。
    }
  }
  try {
    writePanelLedger(root, ledger)
  } catch {
    // 台账写不进不致命（撤销时退化为"跳过并报告"）。
  }
  return {
    ok: true,
    changed,
    kept,
    skipped,
    ...visibility,
    note: exposed
      ? '已登记为当前 profile 的 link: 依赖：官方插件面板能看到它，但不会被加载（启用状态仍由 dsh.profile.bundles 决定）'
      : '已撤销登记：该包回到"仅存在于共享树"的状态',
  }
}

/**
 * 登记单个包为面板可见并如实返回可导航性三态（installed / treeInstalled / listed）。
 *
 * setPanelVisibility 的单名薄封装：不改 bundles（隔离语义不变），复用其全部约束
 * （幂等、不覆盖用户依赖、组件/client-only/受保护 scope 跳过、.bak 备份、面板台账、撤销尊重）。
 * options.ensureInstalled=true（ensureTreeVisible 用）：声明「这次登记就是为了宿主 installed 判据」——
 * 当前实现本就只写 dependencies、不写 bundles，该开关只是显式声明意图，不改变写入内容。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {string} name 包名。
 * @param {{ persistent?: boolean, ensureInstalled?: boolean }} [options] 同 setPanelVisibility。
 * @returns {{ok: boolean, error?: string, installed?: boolean, treeInstalled?: boolean, listed?: boolean, changed?: string[], kept?: string[], skipped?: Array<{name: string, reason: string}>, note?: string}} 结果。
 */
function ensureBundleVisible(root, profileName, name, options = {}) {
  const outcome = setPanelVisibility(root, profileName, [name], true, options)
  return outcome
}

/**
 * 让**所有**树内真插件（hasBundle===true，未被显式撤销）在目标 profile 的 dependencies 里
 * 都有 link: 入口 ——「树 = 插件统一入口」，可见性与启用解耦。
 *
 * 复用 setPanelVisibility 的全部既有约束（幂等、不覆盖用户依赖、受保护 scope 跳过、
 * .bak 备份、面板台账、persistent 语义）；组件（entry id 冲突）与 client-only / 纯库
 * **跳过并记入 skipped**（无独立功能页）。只写 dependencies、绝不写 dsh.profile.bundles。
 * 这是显式动作（工具 action=expose / panel 无 target），不挂到 apply 启动流程自动跑。
 * @param {string} root 共享树根。
 * @param {string} profileName profile 目录名。
 * @param {{ treeItems?: Array<object>, only?: string[], persistent?: boolean }} [options]
 *   treeItems：scanTree 结果复用（D5）；only：只处理这几个名字（工具带 target 时）；
 *   persistent：缺省 true——显式触发的统一入口登记是持久配置意图，不随 dispose 回滚。
 * @returns {{ ok: boolean, changed: string[], kept: string[], skipped: Array<{name: string, reason: string}>, error?: string }} 结果。
 */
function ensureTreeVisible(root, profileName, options = {}) {
  const skipped = []
  const fail = (reason) => ({ ok: false, changed: [], kept: [], skipped: [{ name: profileName, reason }] })
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return fail(`profile「${profileName}」不存在`)
  const treeItems = Array.isArray(options.treeItems) ? options.treeItems : scanTree(root)
  const only = Array.isArray(options.only) && options.only.length > 0 ? new Set(options.only) : null
  // 撤销尊重：expose=false 显式撤销过的包，ensureTreeVisible 也不碰（对该包单独 expose=true 可重新登记）。
  const revoked = readPanelLedger(root).profiles[profileName]?.revoked ?? {}
  const wanted = []
  for (const item of treeItems) {
    if (item === null || typeof item !== 'object' || typeof item.name !== 'string') continue
    const name = item.name
    if (only !== null && !only.has(name)) continue
    // 非真插件也要如实记账进 skipped（契约：client-only / 纯库跳过并写明「无独立功能页」），
    // 调用方才能看清整棵树里每个条目的去向，而不是无声消失。
    if (item.hasBundle !== true) {
      if (item.plugin === true && item.hasClient === true) {
        skipped.push({ name, reason: 'client-only 包（有 dsh.client 无 dsh.bundle），无独立功能页，不登记' })
      } else {
        skipped.push({ name, reason: '纯依赖库（无 dsh 清单），无独立功能页，不登记' })
      }
      continue
    }
    if (name === PROTECTED_SCOPE || name.startsWith(`${PROTECTED_SCOPE}/`)) {
      skipped.push({ name, reason: '受保护的安装目录 scope，不登记' })
      continue
    }
    if (revoked[name] !== undefined) {
      skipped.push({ name, reason: '已被 expose=false 显式撤销，尊重该选择；对该包单独 expose=true 可重新登记' })
      continue
    }
    // 可导航性判定与 setPanelVisibility 的组件判据同源（entry id 所有权，与启用状态无关）。
    const page = resolveBundlePage(root, name, { treeItems })
    if (page.kind === 'component') {
      skipped.push({ name, reason: `组件：entry id「${page.entryId}」由树内 ${page.owner} 声明，无独立功能页（开关在 ${page.owner} 的设置页里）` })
    } else if (page.kind === 'client-only') {
      skipped.push({ name, reason: 'client-only 包（有 dsh.client 无 dsh.bundle），无独立功能页，不登记' })
    } else if (page.kind === 'library') {
      skipped.push({ name, reason: '纯依赖库（无 dsh 清单），无独立功能页，不登记' })
    } else if (page.kind === 'missing') {
      skipped.push({ name, reason: page.reason })
    } else {
      wanted.push(name)
    }
  }
  if (wanted.length === 0) return { ok: true, changed: [], kept: [], skipped }
  const outcome = setPanelVisibility(root, profileName, wanted, true, {
    ensureInstalled: true,
    persistent: options.persistent !== false,
  })
  if (outcome.ok !== true) return { ok: false, changed: [], kept: [], skipped, error: outcome.error }
  return { ok: true, changed: outcome.changed ?? [], kept: outcome.kept ?? [], skipped: [...skipped, ...(outcome.skipped ?? [])] }
}

/**
 * 自动登记单个包（启用/停用成功后调用），尊重 expose=false 的撤销标记。
 * @param {string} root 共享树根。
 * @param {string|undefined} profileName 当前 profile 目录名。
 * @param {string} name 包名。
 * @param {{ persistent?: boolean }} [options] persistent=true 时登记不随插件停用回滚（跨 profile 显式登记用）。
 * @returns {boolean} 是否真的写入了登记（幂等命中/被撤销/被跳过都返回 false）。
 */
function autoPinOne(root, profileName, name, options = {}) {
  if (typeof profileName !== 'string' || profileName.length === 0) return false
  const revoked = readPanelLedger(root).profiles[profileName]?.revoked ?? {}
  if (revoked[name] !== undefined) return false
  const outcome = setPanelVisibility(root, profileName, [name], true, options)
  return outcome.ok === true && (outcome.changed ?? []).includes(name)
}

/**
 * 自动登记（默认行为）：把当前 profile **已启用**、但官方 Plugins 面板还看不到的独立 bundle
 * 登记成 `link:` 依赖。复用 setPanelVisibility 的全部约束（幂等、不覆盖用户依赖、跳过组件/
 * client-only/受保护 scope、只改当前 profile、备份 + 面板台账 + 生命周期台账）。
 *
 * 触发点：① apply 启动补扫（存量）；② /set 与工具 enable/disable 成功后（增量，对称）。
 * 撤销尊重：`expose=false` 撤销过的包记进面板台账的 `revoked`，自动登记不再碰它，
 * 直到用户显式 `expose=true` 重新登记。
 *
 * @param {string} root 共享树根。
 * @param {string|undefined} profileName 当前 profile 目录名；拿不到就什么都不做。
 * @param {any[]|undefined} bundles pluginManager.listBundles() 的结果；不可用就什么都不做。
 * @returns {{ok: boolean, changed: string[], kept: string[], skipped: Array<{name: string, reason: string}>, reason?: string}} 结果。
 */
function autoPanelSync(root, profileName, bundles) {
  const empty = { ok: true, changed: [], kept: [], skipped: [] }
  if (typeof profileName !== 'string' || profileName.length === 0) return { ...empty, reason: 'current-profile-unavailable' }
  if (!Array.isArray(bundles)) return { ...empty, reason: 'bundles-unavailable' }
  const profile = listProfiles(root).find((item) => item.name === profileName)
  if (profile === undefined) return { ...empty, reason: 'profile-not-found' }
  const enabledInTree = new Set(scanTree(root).filter((item) => item.hasBundle === true).map((item) => item.name))
  // 已启用（在 bundles 清单里 enabled=true）且 dependencies 里还没有 link: 入口 → 需要补登记。
  // 注意：不能把"在 dsh.profile.bundles 里"当成面板已可见——宿主清单在启动时读取，
  // 启用后未重启的包正是"已启用但面板不可见"的存量，必须补登记。
  const deps = profile.manifest?.dependencies ?? {}
  const candidates = bundles
    .filter((item) => item?.enabled === true && typeof item.name === 'string' && enabledInTree.has(item.name) && typeof deps[item.name] !== 'string')
    .map((item) => item.name)
  if (candidates.length === 0) return empty
  // 撤销尊重：用户显式 expose=false 撤销过的包，自动登记不再碰。
  const revoked = readPanelLedger(root).profiles[profileName]?.revoked ?? {}
  const wanted = candidates.filter((name) => revoked[name] === undefined)
  const skipped = candidates.filter((name) => revoked[name] !== undefined)
    .map((name) => ({ name, reason: '已被 expose=false 显式撤销，自动登记尊重该选择（显式 expose=true 可重新登记）' }))
  if (wanted.length === 0) return { ...empty, skipped }
  const outcome = setPanelVisibility(root, profileName, wanted, true)
  if (outcome.ok !== true) return { ok: false, changed: [], kept: [], skipped, reason: outcome.error }
  return { ok: true, changed: outcome.changed ?? [], kept: outcome.kept ?? [], skipped: [...skipped, ...(outcome.skipped ?? [])] }
}

/**
 * 把宿主的 connection.admit() 包成 handler 用的准入判定，返回三态。
 *
 * 三态语义（安全方向，勿改）：
 *   - { status, text } —— 宿主明确拒绝，handler 原样回状态码；
 *   - 'allow'          —— 宿主明确放行（admission 不带 rejection）；
 *   - 'unknown'        —— 宿主没有该服务 / 调用抛错 / 返回看不懂。
 *     handler 在 'unknown' 时仍执行**同源 Origin 兜底**。把 'unknown' 与 'allow'
 *     混为一谈是危险的：那等于「探测失败即放行」，旧宿主上会整条丢掉 CSRF 防护。
 *
 * probe 的契约：返回 { status, text } 表示拒绝；返回 undefined 表示放行；
 * 返回 NO_SERVICE 标记表示「宿主没有该服务」，映射为 'unknown'。
 * @param {(request: any) => ({ status: number, text: string }|undefined|typeof NO_SERVICE)} probe 探测函数。
 * @returns {(request: any) => ('allow'|'unknown'|{ status: number, text: string })} handler 用谓词。
 */
function createAdmission(probe) {
  return (request) => {
    let verdict
    try {
      verdict = probe(request)
    } catch {
      return 'unknown'
    }
    if (verdict === NO_SERVICE) return 'unknown'
    if (verdict === undefined) return 'allow'
    const status = Number(verdict?.status)
    if (status >= 400 && status < 600) return { status, text: String(verdict?.text ?? '请求被宿主拒绝') }
    return 'unknown'
  }
}

/** probe 专用标记：宿主没有 connection 服务。 */
const NO_SERVICE = Symbol('dsh-shared-tree:no-connection-service')

/**
 * 把宿主准入的状态码翻成给调用方看的短句。
 * @param {number} status 401 或 403。
 * @returns {string} 描述。
 */
function describeRejection(status) {
  if (status === 401) return '未经认证的请求（宿主准入拒绝：缺少或过期的浏览器凭据）'
  if (status === 403) return '拒绝的请求（宿主准入拒绝：Host/Origin 校验未通过）'
  return `拒绝的请求（宿主准入拒绝：${status}）`
}

/**
 * 构造共享树的 HTTP handler。**只读 + 启用开关 + 升级任务**：
 * install/rollback 走任务化的 performInstall（同源底层函数），豁免授予、目录级回滚、registry 配置留在 CLI。
 *
 * 安全边界（与 agent-model-hub 一致）：所有写操作都是 POST。
 * 鉴权分两层，**宿主准入优先**：
 *   1. `connection.admit()` / `requestRejection()` —— DSH 0.2.3 起的宿主准入通道，
 *      同时覆盖 Host/Origin fence、浏览器 cookie 认证与 API 凭据，是唯一可信判据；
 *   2. 旧宿主（无 connection 服务）退回同源 Origin 比较。
 * 这个 handler 能跑 pnpm 装包、改 profile 的 bundle 清单、清空整棵共享树 ——
 * 若不校验 Origin，任意网页用一条不带预检的简单 POST 就能对 127.0.0.1 上的宿主发起这些动作。
 * 取不到宿主 origin 时按「只放行不带 Origin 头的请求」处理：浏览器发的跨站请求一定带 Origin，
 * 而同源的 GET/POST 与本地 CLI 调用通常不带，所以这条兜底能挡住 CSRF。
 * @param {{ rootOf: () => string, getBundles: () => Promise<any[]|undefined>, getManager: () => any, currentProfile?: () => string|undefined, origin?: string|null, admission?: (req: any) => { status: number, text: string }|undefined }} deps 依赖。
 * @returns {(req: any, res: any) => Promise<void>} handler。
 */
function createRouteHandler(deps) {
  /** 升级/回滚任务的槽：同一时刻只允许一个（共享树是全局变更，排队无意义）。 */
  let installJob = null
  const settings = deps.settings ?? {}
  const expectedOrigin = typeof deps.origin === 'string' && deps.origin.length > 0 ? deps.origin : null
  const installSettings = () => ({
    buildDir: typeof settings.buildDir === 'string' && settings.buildDir.length > 0 ? resolve(settings.buildDir) : dshHomePath('cache', 'shared-tree-build'),
    registry: typeof settings.registry === 'string' && settings.registry.length > 0 ? settings.registry : undefined,
    timeoutMs: typeof settings.timeoutMs === 'number' && settings.timeoutMs > 0 ? settings.timeoutMs : 300_000,
  })
  return async (req, res) => {
    let pathname
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid URL' })
      return
    }
    const method = req.method ?? 'GET'
    try {
      // 鉴权放在所有路由之前：写接口在前面几行就会被命中，不能留任何缺口。
      // 首选宿主准入（connection.admit）：它同时校验 Host/Origin fence、浏览器 cookie
      // 与 API 凭据，并确认请求来自活着的 Peer。只有「宿主说不清」（旧版本/调用失败）
      // 才退回下面的同源 Origin 比较 —— 绝不把 unknown 当放行。
      const admitted = deps.admission?.(req)
      if (admitted !== undefined && admitted !== 'allow' && admitted !== 'unknown') {
        sendJson(res, admitted.status, { ok: false, error: admitted.text })
        return
      }
      // 兜底：宿主没有 connection 服务（旧版本），或准入判定不可用 —— 走同源 Origin 比较。
      // 注意 Origin 有两种「像空值但不是空」的形态，都必须拦：
      //   Origin: null  —— sandboxed iframe / file:// 页面发起的跨站请求
      //   Origin 缺失   —— 非浏览器调用（本地 CLI、curl），放行
      if (deps.admission === undefined || admitted === 'unknown') {
        const reqOrigin = req.headers?.origin
        if (reqOrigin !== undefined && reqOrigin !== null && reqOrigin !== '') {
          if (expectedOrigin === null || reqOrigin !== expectedOrigin) {
            const why = expectedOrigin === null ? '无法确认同源' : '跨站'
            sendJson(res, 403, { ok: false, error: `拒绝跨站请求（${why}：origin=${reqOrigin}）` })
            return
          }
        }
      }
      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/status`) {
        sendJson(res, 200, { ok: true, value: buildStatusData(deps.rootOf(), await deps.getBundles(), deps.currentProfile?.()) })
        return
      }
      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/panel`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const profileName = String(params.get('profile') ?? '').trim() || String(deps.currentProfile?.() ?? '').trim()
        if (profileName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'profile is required' })
          return
        }
        const report = panelReport(deps.rootOf(), profileName)
        sendJson(res, report.ok === true ? 200 : 404, report.ok === true ? { ok: true, value: report } : { ok: false, error: report.error })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/panel`) {
        const body = await readJsonBody(req)
        const exposed = body?.exposed
        if (typeof exposed !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'exposed must be a boolean' })
          return
        }
        const profileName = String(body?.profile ?? '').trim() || String(deps.currentProfile?.() ?? '').trim()
        if (profileName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'profile is required' })
          return
        }
        const requested = Array.isArray(body?.target) ? body.target : [body?.target]
        const names = requested.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
        if (names.length === 0) {
          sendJson(res, 400, { ok: false, error: 'target is required' })
          return
        }
        // C1：显式指定 profile 的登记视为持久配置，不随插件停用回滚（缺省仍作用于当前 profile、语义不变）。
        const explicitProfile = String(body?.profile ?? '').trim().length > 0
        const outcome = setPanelVisibility(deps.rootOf(), profileName, names, exposed, { persistent: explicitProfile })
        if (outcome.ok !== true) {
          sendJson(res, 400, { ok: false, error: outcome.error ?? 'failed' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          value: { ...outcome, report: panelReport(deps.rootOf(), profileName) },
        })
        return
      }

      // ── 卸载（面板上的可视化入口；与工具 action=uninstall 同一实现）──────────────
      // 两段式：confirm 缺省 false = dry-run 预览，**一个文件都不动**；confirm=true 才落盘。
      // 判据（护栏、归档、回滚命令）全部在 uninstallPackage 里，路由只做出参整形：
      // 面板要能先看清「树层会删什么、哪些 profile 有残留、哪些要人工处理」，再决定点不点确认。
      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/uninstall`) {
        const body = await readJsonBody(req)
        const requested = Array.isArray(body?.target) ? body.target : [body?.target]
        const names = requested.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
        if (names.length === 0) {
          sendJson(res, 400, { ok: false, error: 'target is required' })
          return
        }
        // profiles：数组 / 逗号串 / 省略或 "all" = 全部 profile（与工具语义一致）。
        const rawProfiles = body?.profiles
        let profileNames
        if (Array.isArray(rawProfiles)) {
          profileNames = rawProfiles.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
        } else if (typeof rawProfiles === 'string' && rawProfiles.trim().length > 0 && rawProfiles.trim() !== 'all') {
          profileNames = rawProfiles.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        }
        const confirm = body?.confirm === true
        const root = deps.rootOf()
        const results = names.map((name) => uninstallPackage(root, name, { profiles: profileNames, confirm }))
        const failed = results.filter((item) => item.ok !== true)
        // 全部失败才判 400（面板据此直接显示原因）；部分成功仍返回 200，逐项给出结果与原因。
        if (failed.length === results.length) {
          sendJson(res, 400, {
            ok: false,
            error: failed.map((item) => `${item.name}：${item.error}`).join('；'),
            value: { confirm, results },
          })
          return
        }
        sendJson(res, 200, { ok: true, value: { confirm, results } })
        return
      }

      // 只读：安装 / 启停 / 可导航状态查询（profile 缺省取当前 profile；绝不写任何文件）。
      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/bundle-state`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const profileName = String(params.get('profile') ?? '').trim() || String(deps.currentProfile?.() ?? '').trim()
        if (profileName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'profile is required' })
          return
        }
        const targetNames = String(params.get('target') ?? '')
          .split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        const state = profileBundleState(deps.rootOf(), profileName, targetNames.length > 0 ? targetNames : undefined)
        sendJson(res, state.ok === true ? 200 : 404, state.ok === true ? { ok: true, value: state } : { ok: false, error: state.error })
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/verify`) {
        const root = deps.rootOf()
        const result = computeVerify(root)
        sendJson(res, 200, {
          ok: true,
          value: {
            root,
            rows: result.rows,
            same: result.same,
            drifted: result.drifted,
            unrecorded: result.unrecorded,
            missing: result.missing,
            junction: { total: result.junction.total, junctions: result.junction.junctions },
            healthy: result.healthy,
          },
        })
        return
      }
      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/set`) {
        const body = await readJsonBody(req)
        const enabled = body?.enabled
        if (typeof enabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'enabled must be a boolean' })
          return
        }
        const requested = Array.isArray(body?.target) ? body.target : [body?.target]
        const names = requested.map((item) => String(item ?? '').trim()).filter((item) => item.length > 0)
        if (names.length === 0) {
          sendJson(res, 400, { ok: false, error: 'target is required' })
          return
        }
        const manager = deps.getManager()
        if (manager === undefined || typeof manager.setBundleEnabled !== 'function') {
          sendJson(res, 503, { ok: false, error: 'pluginManager is not available in this profile' })
          return
        }
        const root = deps.rootOf()
        // 宿主原生链路写入（setBundleEnabled 改当前 profile 的 package.json）不经我们的备份，
        // 用差异记账补台账：否则这些开关在停用时不会被还原。
        const packagesBefore = captureProfileFiles(root, 'package.json')
        const inTree = new Set(scanTree(root).map((item) => item.name))
        const enabledIndex = enabled ? enabledEntryIdIndex(root, await deps.getBundles()) : new Map()
        const results = []
        for (const name of names) {
          if (!inTree.has(name)) {
            results.push({ name, ok: false, error: 'not in the shared tree' })
            continue
          }
          if (enabled) {
            const conflict = standaloneConflictOf(name, root, enabledIndex)
            if (conflict !== undefined) {
              results.push({
                name, ok: false, application: null,
                error: `entry id「${conflict.conflictId}」already provided by ${conflict.owner}; enabling would duplicate entry IDs and break Settings (issue #470)`,
                safetyNote: `它的开关在 ${conflict.owner} 自己的设置页里，不要作为 profile bundle 启用。`,
              })
              continue
            }
          }
          try {
            const outcome = await manager.setBundleEnabled(name, enabled)
            const application = outcome?.application ?? null
            const failed = outcome?.error !== undefined && outcome?.error !== null
            // 默认登记（启用/停用对称）：启用后让面板能看到它的配置页；停用后让面板仍能
            // 列出/再次启用它。都只写 link: 依赖，不写 bundles、不加载（隔离语义不变）。
            let panelPinned = false
            if (!failed) {
              try {
                panelPinned = autoPinOne(root, deps.currentProfile?.(), name)
              } catch {
                // 登记失败不影响启用/停用本身。
              }
            }
            // 切换后的即时状态（供界面免整页刷新直接更新）：宿主 setBundleEnabled 落盘后
            // 重新读该 profile 清单算三态。profile 解析不到（headless）时如实置 null。
            let bundleState = null
            try {
              const profileNameForState = deps.currentProfile?.()
              if (typeof profileNameForState === 'string' && profileNameForState.length > 0) {
                const stateRow = profileBundleState(root, profileNameForState, [name]).rows[0]
                if (stateRow !== undefined) {
                  bundleState = {
                    enabled: stateRow.enabled,
                    installed: stateRow.installed,
                    resolvable: stateRow.resolvable,
                    navigable: stateRow.navigable,
                  }
                }
              }
            } catch {
              // 状态读不出不影响开关本身。
            }
            results.push({
              name,
              // ok = 调用本身成功（没有 error）。语义上的结果看 application：
              // applied 已生效 / restart-required 待重启 / overridden 被更高优先级层覆盖 /
              // cancelled 已取消并还原。界面按 application 给不同措辞，不能一律报"失败"。
              ok: !failed,
              application,
              nextStep: outcome?.nextStep ?? null,
              error: failed ? (outcome.error.code ?? 'failed') : null,
              restartRequired: application === 'restart-required',
              panelPinned,
              bundleState,
              safetyNote: SAFETY_NOTES[name] ?? null,
            })
          } catch (error) {
            results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        }
        recordProfileFileChanges(root, 'profile-bundles', 'package.json', packagesBefore, captureProfileFiles(root, 'package.json'))
        sendJson(res, 200, { ok: true, value: { enabled, results, status: buildStatusData(root, await deps.getBundles(), deps.currentProfile?.()) } })
        return
      }
      // ── 版本更新检测：定时扫描的结果（界面只读这里，不再自己打 registry）──
      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/updates`) {
        const cache = readUpdatesCache(deps.rootOf())
        sendJson(res, 200, {
          ok: true,
          value: {
            ...cache,
            upgradable: upgradableFrom(cache),
            scanning: deps.isScanning?.() === true,
            nextScanAt: deps.nextScanAt?.() ?? null,
            intervalMs: deps.scanIntervalMs?.() ?? null,
          },
        })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/updates`) {
        // 手动触发一次扫描（按钮用）。同一时刻只允许一个，避免连续点击打爆 registry。
        if (deps.isScanning?.() === true) {
          sendJson(res, 409, { ok: false, error: 'a scan is already running' })
          return
        }
        const cache = await deps.runScan?.()
        if (cache === undefined) {
          sendJson(res, 503, { ok: false, error: 'scan is not available' })
          return
        }
        sendJson(res, 200, {
          ok: true,
          value: { ...cache, upgradable: upgradableFrom(cache), scanning: false, nextScanAt: deps.nextScanAt?.() ?? null, intervalMs: deps.scanIntervalMs?.() ?? null },
        })
        return
      }

      // ── 升级 UI 的新路由 ──────────────────────────────────────────────────

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/impact`) {
        const packageName = String(new URL(req.url ?? '/', 'http://x').searchParams.get('pkg') ?? '').trim()
        if (packageName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        const root = deps.rootOf()
        const treeVersion = readManifest(join(root, packageName))?.version ?? null
        const { profiles } = profileImpact(root, packageName, treeVersion)
        sendJson(res, 200, {
          ok: true,
          value: {
            name: packageName,
            treeVersion,
            profiles,
            referencing: profiles.filter((row) => row.referenced).length,
            history: historyOf(root, packageName),
          },
        })
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/deps`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const packageName = String(params.get('pkg') ?? '').trim()
        const wanted = String(params.get('ver') ?? 'latest').trim() || 'latest'
        if (packageName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        if (!SAFE_SPEC.test(`${packageName}@${wanted === 'latest' ? '1.0.0' : wanted}`)) {
          sendJson(res, 400, { ok: false, error: 'invalid package or version' })
          return
        }
        const root = deps.rootOf()
        const conf = installSettings()
        // latest 先解析成精确版本；这一步需要访问 registry，失败时给可读的降级结果。
        let version = wanted
        if (wanted === 'latest') {
          const latest = await pnpmView(packageName, conf)
          const resolved = typeof latest === 'string' ? latest : latest?.version
          if (typeof resolved !== 'string' || resolved.length === 0) {
            sendJson(res, 200, { ok: true, value: { available: false, error: '无法从 registry 读取最新版本（网络或包名问题），请改用 CLI 核对', checks: [], ok: null, version: null } })
            return
          }
          version = resolved
        }
        const manifest = await pnpmView(`${packageName}@${version}`, conf)
        if (manifest === undefined) {
          sendJson(res, 200, { ok: true, value: { available: false, error: `无法从 registry 读取 ${packageName}@${version} 的元数据`, checks: [], ok: null, version } })
          return
        }
        const checks = buildDependencyChecks(packageName, version, manifest, root)
        sendJson(res, 200, {
          ok: true,
          value: {
            available: true,
            version,
            latest: wanted === 'latest' ? version : null,
            peerDependencies: manifest?.peerDependencies ?? {},
            engines: manifest?.engines ?? {},
            checks: checks.checks,
            ok: checks.ok,
          },
        })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/install`) {
        const body = await readJsonBody(req)
        const specs = Array.isArray(body?.packages) ? body.packages.map((item) => String(item).trim()).filter((item) => item.length > 0) : []
        if (specs.length === 0) {
          sendJson(res, 400, { ok: false, error: 'packages is required' })
          return
        }
        const invalid = specs.filter((item) => !SAFE_SPEC.test(item))
        if (invalid.length > 0) {
          sendJson(res, 400, { ok: false, error: `包名不合法：${invalid.join(', ')}` })
          return
        }
        if (installJob !== null && installJob.state === 'running') {
          sendJson(res, 409, { ok: false, error: '已有安装任务在进行中（共享树是全局变更，同一时刻只允许一个）' })
          return
        }
        const root = deps.rootOf()
        const conf = installSettings()
        installJob = {
          id: `install-${Date.now()}`,
          kind: 'upgrade',
          state: 'running',
          stage: 'prepare',
          stages: INSTALL_STAGES,
          detail: '',
          startedAt: new Date().toISOString(),
          result: null,
        }
        performInstall({ specs, replace: body?.replace !== false, kind: 'upgrade', root, currentProfile: deps.currentProfile?.(), ...conf }, (stage, detail) => {
          if (installJob !== null) {
            installJob.stage = stage
            installJob.detail = detail
          }
        }).then((result) => {
          if (installJob !== null) {
            installJob.state = result.ok ? 'done' : 'failed'
            installJob.stage = result.stage ?? installJob.stage
            installJob.error = result.error ?? null
            installJob.result = result.ok ? result : null
          }
        }).catch((error) => {
          if (installJob !== null) {
            installJob.state = 'failed'
            installJob.error = error instanceof Error ? error.message : String(error)
          }
        })
        sendJson(res, 200, { ok: true, value: { jobId: installJob.id } })
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/install/progress`) {
        sendJson(res, 200, {
          ok: true,
          value: installJob ?? { state: 'idle', stage: null, stages: INSTALL_STAGES },
        })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/rollback`) {
        const body = await readJsonBody(req)
        const packageName = String(body?.name ?? '').trim()
        const version = String(body?.version ?? '').trim()
        if (packageName.length === 0 || version.length === 0) {
          sendJson(res, 400, { ok: false, error: 'name and version are required' })
          return
        }
        if (!SAFE_SPEC.test(packageName) || !SAFE_VERSION.test(version)) {
          sendJson(res, 400, { ok: false, error: 'invalid package name or version' })
          return
        }
        if (installJob !== null && installJob.state === 'running') {
          sendJson(res, 409, { ok: false, error: '已有安装任务在进行中' })
          return
        }
        const root = deps.rootOf()
        const conf = installSettings()
        installJob = {
          id: `rollback-${Date.now()}`,
          kind: 'rollback',
          state: 'running',
          stage: 'prepare',
          stages: INSTALL_STAGES,
          detail: `${packageName}@${version}`,
          startedAt: new Date().toISOString(),
          result: null,
        }
        performInstall({ specs: [`${packageName}@${version}`], replace: true, kind: 'rollback', root, currentProfile: deps.currentProfile?.(), ...conf }, (stage, detail) => {
          if (installJob !== null) {
            installJob.stage = stage
            installJob.detail = detail
          }
        }).then((result) => {
          if (installJob !== null) {
            installJob.state = result.ok ? 'done' : 'failed'
            installJob.stage = result.stage ?? installJob.stage
            installJob.error = result.error ?? null
            installJob.result = result.ok ? result : null
          }
        }).catch((error) => {
          if (installJob !== null) {
            installJob.state = 'failed'
            installJob.error = error instanceof Error ? error.message : String(error)
          }
        })
        sendJson(res, 200, { ok: true, value: { jobId: installJob.id } })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/check-profiles`) {
        const body = await readJsonBody(req)
        const packageName = String(body?.name ?? '').trim()
        if (!SAFE_SPEC.test(packageName)) {
          sendJson(res, 400, { ok: false, error: 'name is required' })
          return
        }
        sendJson(res, 200, { ok: true, value: checkProfilesAfterUpgrade(deps.rootOf(), packageName) })
        return
      }

      // ── 逐插件详情/调试 ──────────────────────────────────────────────────

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/entries`) {
        const packageName = String(new URL(req.url ?? '/', 'http://x').searchParams.get('pkg') ?? '').trim()
        if (!SAFE_SPEC.test(packageName)) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        const result = packageEntries(deps.rootOf(), packageName)
        if (!result.found) {
          sendJson(res, 200, { ok: false, error: '该包不在共享树里' })
          return
        }
        sendJson(res, 200, { ok: true, value: result })
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/debug`) {
        const packageName = String(new URL(req.url ?? '/', 'http://x').searchParams.get('pkg') ?? '').trim()
        if (!SAFE_SPEC.test(packageName)) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        if (!existsSync(join(deps.rootOf(), packageName))) {
          sendJson(res, 200, { ok: false, error: '该包不在共享树里' })
          return
        }
        sendJson(res, 200, { ok: true, value: buildDebugInfo(deps.rootOf(), packageName, await deps.getBundles()) })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/set-entry`) {
        const body = await readJsonBody(req)
        const profileName = String(body?.profile ?? '').trim()
        const entryId = String(body?.entryId ?? '').trim()
        if (profileName.length === 0 || entryId.length === 0) {
          sendJson(res, 400, { ok: false, error: 'profile and entryId are required' })
          return
        }
        const outcome = setProfileEntryOverride(deps.rootOf(), profileName, entryId, {
          ...(body?.disabled === undefined ? {} : { disabled: body.disabled === true }),
          ...(body?.config === undefined ? {} : { config: body.config }),
        })
        if (!outcome.ok) {
          sendJson(res, 200, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, value: outcome })
        return
      }

      // ── 原版插件详情复刻：描述 + 行级功能开关 ────────────────────────────

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/detail`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const packageName = String(params.get('pkg') ?? '').trim()
        const language = String(params.get('lang') ?? 'zh').trim() === 'en' ? 'en' : 'zh'
        if (!SAFE_SPEC.test(packageName)) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        if (!existsSync(join(deps.rootOf(), packageName))) {
          sendJson(res, 200, { ok: false, error: '该包不在共享树里' })
          return
        }
        const manager = deps.getManager()
        const document = await bundleDetailDocument(manager, deps.rootOf(), packageName, language)
        sendJson(res, 200, { ok: true, value: { ...document, docPath: document.path } })
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/detail-image`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const packageName = String(params.get('pkg') ?? '').trim()
        const rel = String(params.get('rel') ?? '').trim()
        const docPath = params.get('doc')
        if (!SAFE_SPEC.test(packageName) || rel.length === 0) {
          sendJson(res, 400, { ok: false, error: 'pkg and rel are required' })
          return
        }
        const root = deps.rootOf()
        const image = detailImagePath(root, packageName, rel, docPath === null ? null : String(docPath))
        if (image === null) {
          sendJson(res, 404, { ok: false, error: 'image not found' })
          return
        }
        const type = IMAGE_TYPES[extname(image).toLowerCase()]
        // 只伺服真正的图片类型；未知扩展名（README.md、package.json、.js…）一律 404，防止把任意文件当下载。
        if (type === undefined) {
          sendJson(res, 404, { ok: false, error: 'not an image file' })
          return
        }
        const size = statSync(image).size
        if (size > 8 * 1024 * 1024) {
          sendJson(res, 404, { ok: false, error: 'image too large' })
          return
        }
        const body = readFileSync(image)
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': body.length })
        res.end(body)
        return
      }

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/rows`) {
        const params = new URL(req.url ?? '/', 'http://x').searchParams
        const packageName = String(params.get('pkg') ?? '').trim()
        const language = String(params.get('lang') ?? 'zh').trim() === 'en' ? 'en' : 'zh'
        if (!SAFE_SPEC.test(packageName)) {
          sendJson(res, 400, { ok: false, error: 'pkg is required' })
          return
        }
        if (!existsSync(join(deps.rootOf(), packageName))) {
          sendJson(res, 200, { ok: false, error: '该包不在共享树里' })
          return
        }
        const manager = deps.getManager()
        const result = await bundleRows(manager, deps.rootOf(), packageName, language)
        sendJson(res, 200, { ok: true, value: result })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/set-row`) {
        const body = await readJsonBody(req)
        const entryId = String(body?.entryId ?? '').trim()
        const enabled = body?.enabled
        if (entryId.length === 0 || typeof enabled !== 'boolean') {
          sendJson(res, 400, { ok: false, error: 'entryId and boolean enabled are required' })
          return
        }
        const manager = deps.getManager()
        // 原版 Plugins 页同一条写入链路：pluginManager.setPluginEnabled（写 profile 用户层并热重载）。
        if (manager !== undefined && typeof manager.setPluginEnabled === 'function') {
          // 宿主自己落盘不经我们的备份 → 差异记账补台账（停用时才还原得了）。
          const patchBefore = captureProfileFiles(deps.rootOf(), 'cordis.patch.yml')
          try {
            const outcome = await manager.setPluginEnabled(entryId, enabled)
            recordProfileFileChanges(deps.rootOf(), 'patch-file', 'cordis.patch.yml', patchBefore, captureProfileFiles(deps.rootOf(), 'cordis.patch.yml'))
            const application = outcome?.application ?? null
            const failed = outcome?.error !== undefined && outcome?.error !== null
            sendJson(res, 200, {
              ok: !failed,
              value: {
                application,
                nextStep: outcome?.nextStep ?? null,
                restartRequired: application === 'restart-required',
                error: failed ? (outcome.error.code ?? 'failed') : null,
              },
            })
            return
          } catch (error) {
            sendJson(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) })
            return
          }
        }
        // 服务不可用时的兜底：写当前会话指定 profile 的覆盖层（与 /set-entry 同一条落盘逻辑）。
        const profileName = String(body?.profile ?? '').trim()
        if (profileName.length === 0) {
          sendJson(res, 503, { ok: false, error: 'pluginManager is not available and no profile given for the patch fallback' })
          return
        }
        const outcome = setProfileEntryOverride(deps.rootOf(), profileName, entryId, { disabled: !enabled })
        if (!outcome.ok) {
          sendJson(res, 200, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, value: { application: 'restart-required', nextStep: outcome.note, restartRequired: true, error: null } })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/set-profile`) {
        const body = await readJsonBody(req)
        const profileName = String(body?.profile ?? '').trim()
        const packageName = String(body?.target ?? '').trim()
        const enabled = body?.enabled
        if (typeof enabled !== 'boolean' || profileName.length === 0 || packageName.length === 0) {
          sendJson(res, 400, { ok: false, error: 'profile, target and boolean enabled are required' })
          return
        }
        const outcome = setProfileBundle(deps.rootOf(), profileName, packageName, enabled)
        if (!outcome.ok) {
          sendJson(res, 200, { ok: false, error: outcome.error })
          return
        }
        sendJson(res, 200, { ok: true, value: outcome })
        return
      }

      // ── 生命周期：状态 / 显式还原 / destroy ──────────────────────────────

      if (method === 'GET' && pathname === `${ROUTE_PREFIX}/lifecycle`) {
        sendJson(res, 200, { ok: true, value: lifecycleStatus(deps.rootOf(), { firstRun: deps.settings?.firstRun === true }) })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/lifecycle-restore`) {
        const body = await readJsonBody(req)
        if (body?.confirm !== true) {
          sendJson(res, 400, { ok: false, error: 'confirm: true is required' })
          return
        }
        sendJson(res, 200, { ok: true, value: restoreFromLedger(deps.rootOf()) })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/lifecycle-baseline-restore`) {
        const body = await readJsonBody(req)
        if (body?.confirm !== true) {
          sendJson(res, 400, { ok: false, error: 'confirm: true is required（基线还原会覆盖启用之后的所有配置变更）' })
          return
        }
        sendJson(res, 200, { ok: true, value: restoreBaseline(deps.rootOf()) })
        return
      }

      if (method === 'POST' && pathname === `${ROUTE_PREFIX}/lifecycle-destroy`) {
        const body = await readJsonBody(req)
        if (body?.confirm !== 'DESTROY') {
          sendJson(res, 400, { ok: false, error: "confirm: 'DESTROY' is required（清空共享树是高危动作）" })
          return
        }
        sendJson(res, 200, { ok: true, value: destroyTree(deps.rootOf()) })
        return
      }

      sendJson(res, 404, { ok: false, error: `no route for ${method} ${pathname}` })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
}

/**
 * 挂载插件。
 * @param {any} ctx cordis 上下文。
 * @param {any} config 行配置。
 */
function apply(ctx, config) {
  const settings = config !== null && typeof config === 'object' ? config : {}
  const configuredRoot = typeof settings.treeRoot === 'string' && settings.treeRoot.length > 0 ? resolve(settings.treeRoot) : undefined
  const buildDir = typeof settings.buildDir === 'string' && settings.buildDir.length > 0
    ? resolve(settings.buildDir)
    : dshHomePath('cache', 'shared-tree-build')
  const registry = typeof settings.registry === 'string' && settings.registry.length > 0 ? settings.registry : undefined
  const timeoutMs = typeof settings.timeoutMs === 'number' && settings.timeoutMs > 0 ? settings.timeoutMs : 300_000

  /** 当前共享树根。 */
  const rootOf = () => configuredRoot ?? treeRootOf()

  // ── 生命周期：启用=建树+各 profile 基线快照；停用（宿主 dispose）=按台账自动还原本插件写过的变更 ──
  let lifecycleFirstRun = false
  try {
    ensureTreeDir(rootOf())
    const snapshot = snapshotBaseline(rootOf())
    lifecycleFirstRun = snapshot.created === true
    if (snapshot.corrupt === true) {
      console.error('[dsh-shared-tree] 生命周期台账损坏：拒绝重建基线快照（防止用当前可能已改过的文件覆盖最初基线）。请检查 .dsh-shared-tree-lifecycle.json，修复或确认删除后重启。')
    } else if (lifecycleFirstRun) {
      console.log(`[dsh-shared-tree] 已初始化共享树并记录各 profile 基线快照（台账：${join(rootOf(), '.dsh-shared-tree-lifecycle.json')}）`)
    }
  } catch (error) {
    console.error('[dsh-shared-tree] 生命周期初始化失败（不影响插件其余功能，可稍后用 shared_tree action=lifecycle 重试）：', error)
  }

  // ── 版本更新检测：后台定时扫描，结果落盘；界面只读缓存，刷新不再打 registry ──
  // 每包两次 `pnpm view`（实测 3–7 秒），一次全量扫描约 20–40 秒，所以绝不能放在刷新路径上。
  const scanIntervalMs = typeof settings.scanIntervalMs === 'number' && settings.scanIntervalMs >= 60_000
    ? settings.scanIntervalMs
    : 6 * 60 * 60 * 1000
  let scanning = false
  let scanTimer = null
  let nextScanAt = null
  const updatesConf = () => ({
    buildDir,
    registry,
    timeoutMs: Math.min(timeoutMs, 120_000),
  })
  /** 跑一次扫描（并发去重）。 */
  const runScan = async () => {
    if (scanning) return undefined
    scanning = true
    try {
      const cache = await scanUpdates(rootOf(), updatesConf())
      const up = upgradableFrom(cache)
      console.log(`[dsh-shared-tree] 版本更新扫描完成：${Object.keys(cache.entries).length} 个包，${up.length} 个可升级，耗时 ${Math.round((cache.durationMs ?? 0) / 1000)}s`)
      return cache
    } catch (error) {
      console.error('[dsh-shared-tree] 版本更新扫描失败（下次定时重试）：', error)
      return undefined
    } finally {
      scanning = false
    }
  }
  /** 排下一次扫描。 */
  const scheduleNextScan = () => {
    nextScanAt = new Date(Date.now() + scanIntervalMs).toISOString()
    scanTimer = setTimeout(() => {
      void runScan().then(() => { scheduleNextScan() })
    }, scanIntervalMs)
    // Node 的 timer 不该拖住进程退出。
    if (typeof scanTimer.unref === 'function') scanTimer.unref()
  }
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      // 启动即扫一次（异步，不阻塞 apply）；磁盘缓存已存在时先留着旧值，扫完覆盖。
      const firstDelay = settings.scanOnStart === false ? scanIntervalMs : 5_000
      nextScanAt = new Date(Date.now() + firstDelay).toISOString()
      scanTimer = setTimeout(() => {
        void runScan().then(() => { scheduleNextScan() })
      }, firstDelay)
      if (typeof scanTimer.unref === 'function') scanTimer.unref()
      return () => {
        if (scanTimer !== null) clearTimeout(scanTimer)
        scanTimer = null
        nextScanAt = null
      }
    }, 'dsh-shared-tree: update scan timer')
  }

  // ── 启动补扫（存量）：当前 profile 已启用、但官方面板还看不到的独立 bundle，默认补登记 ──
  // 异步执行：apply 本身保持同步；pluginManager 未就绪/读不到清单时静默跳过（下次启用动作仍会登记）。
  void (async () => {
    try {
      const bundles = await profileBundles(ctx)
      const outcome = autoPanelSync(rootOf(), currentProfileName(ctx), bundles)
      if (outcome.changed.length > 0) {
        console.log(`[dsh-shared-tree] 启动补扫：已把 ${outcome.changed.length} 个已启用但面板不可见的包默认登记进官方插件面板（${outcome.changed.join('、')}）；重启 DSH 后面板可见。`)
      }
      for (const item of outcome.skipped) {
        console.log(`[dsh-shared-tree] 启动补扫跳过 ${item.name}：${item.reason}`)
      }
    } catch (error) {
      console.error('[dsh-shared-tree] 启动补扫失败（不影响插件其余功能）：', error)
    }
  })()

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => {
      try {
        const report = restoreFromLedger(rootOf())
        console.log(`[dsh-shared-tree] 插件停用：已还原 ${report.reverted.length} 条配置变更、跳过 ${report.skipped.length} 条（明细见 .dsh-shared-tree-restore-report.json）`)
      } catch (error) {
        console.error('[dsh-shared-tree] 停用还原失败（可用 scripts/lifecycle-restore.mjs 手工还原）：', error)
      }
    }, 'dsh-shared-tree: lifecycle restore')
  }

  ctx.tools.register(defineTool({
    name: 'shared_tree',
    description: '管理跨 profile 共享插件树（<DSH_HOME>/profiles/node_modules）。status 查看树的包与 junction 健康；search 搜索树里的包；profiles 汇总所有 profile 里 link: 安装的自建插件（含来源 profile、启用态、同名冲突）；enable/disable 决定某个 profile 启用哪些 bundle（缺省=当前 profile，走 pluginManager；指定 profile=直接改写该 profile 的 dsh.profile.bundles，可启用其 link: 自建插件）；install 把 npm 包装进共享树（临时目录 hoisted 构建，只合并顶层包目录，绝不动 @deepseek-ai 的 junction）；verify 复核每个包的树哈希；panel 查看/手动调整官方 Plugins 面板可见性（写 profile 的 link: 依赖，不加载、不改变启用状态；expose=false 撤销后自动登记不再碰该包）；expose 把树内全部真插件批量登记为 link: 依赖（可见性与启用解耦，树=插件统一入口；组件/client-only/纯库跳过并说明原因）；uninstall 卸载树内插件（默认 dry-run：逐 profile 摘启用项、撤销本插件写的 link: 登记、删指向树内的 node_modules 链接；树目录先归档再删并同步清单；真实目录副本与用户手写依赖只报不删，confirm=true 才落盘）。共享树被所有 profile 复用，改动会影响其他 profile，所以先 search/profiles 再决定。',
    parameters: {
      action: { type: 'string', required: true, enum: ['status', 'search', 'profiles', 'enable', 'disable', 'install', 'verify', 'lifecycle', 'panel', 'expose', 'uninstall'], description: '操作类型。profiles=汇总所有 profile 里 link: 安装的自建插件。expose=批量登记树内真插件为面板可见（link: 依赖）。uninstall=卸载树内插件（默认 dry-run，confirm=true 落盘）。' },
      query: { type: 'string', description: 'search：按包名/描述关键字过滤（不区分大小写）。' },
      kind: { type: 'string', enum: ['all', 'bundle', 'client', 'library'], description: 'search：按类型过滤。bundle 可作 profile bundle 加载，client 仅浏览器侧，library 是依赖库。' },
      onlyEnabled: { type: 'boolean', description: 'search：只看当前 profile 已启用的包。' },
      target: { type: 'string', description: 'enable/disable/panel/expose/uninstall：目标包名，或用逗号分隔多个包名。expose 省略 target=对整个树执行。' },
      profile: { type: 'string', description: 'enable/disable/panel/expose：目标 profile 目录名（缺省=当前 profile）。enable/disable 指定 profile 时改写该 profile 的 dsh.profile.bundles，目标可以是该 profile 的 link: 自建插件，不必在共享树里。' },
      profiles: { type: 'string', description: 'uninstall：要联动清理的 profile 名（逗号分隔）或 all；缺省=全部 profile。' },
      expose: { type: 'boolean', description: 'panel：true（默认）登记为面板可见；false 撤销本插件写过的登记。panel 无 target 永远是只读报告，不写文件；整树批量登记用 action=expose。' },
      packages: { type: 'array', items: { type: 'string' }, description: 'install：要装进共享树的包名或 name@version 列表。' },
      replace: { type: 'boolean', description: 'install：目标包已存在时是否覆盖（默认 false，只跳过）。' },
      limit: { type: 'number', description: 'search：最多返回多少条（默认 40）。' },
      mode: { type: 'string', enum: ['status', 'restore', 'restore-dry-run', 'baseline', 'baseline-dry-run', 'destroy', 'destroy-dry-run'], description: 'lifecycle：子操作。restore/baseline/destroy 需要显式确认。' },
      confirm: { type: 'boolean', description: 'lifecycle：restore/baseline 需 confirm=true；destroy 需 confirm=true 且 mode 为 destroy（dry-run 除外）。uninstall：需 confirm=true 才落盘（缺省 false=dry-run 预览，绝不写文件）。' },
    },
    output: {
      schema: {},
      render: (args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const root = rootOf()
      const bundles = await profileBundles(ctx)
      const manager = ctx.get('pluginManager')

      if (args.action === 'status') {
        const packages = scanTree(root)
        const junction = junctionFacts(root)
        const manifest = readTreeManifest(root)
        const view = withProfileState(packages, bundles)
        const bundlesInTree = view.filter((item) => item.kind === 'bundle')
        const pluginCount = view.filter((item) => item.plugin === true).length
        const clientOnlyCount = view.filter((item) => item.hasBundle !== true && item.hasClient === true).length
        const lines = [
          `共享树：${root}`,
          `存在：${existsSync(root) ? '是' : '否（尚未创建）'}`,
          `顶层包：${packages.length} 个（插件 ${pluginCount}：bundle ${bundlesInTree.length} / 仅 client ${clientOnlyCount}；纯依赖库 ${packages.length - pluginCount}）`,
          `@deepseek-ai junction：${junction.junctions}/${junction.total}${junction.junctions === junction.total && junction.total > 0 ? '（完好）' : '（异常，请检查）'}`,
          `清单：${Array.isArray(manifest.packages) ? manifest.packages.length : 0} 条${manifest.updated === undefined ? '' : `，更新于 ${manifest.updated}`}`,
          `当前 profile 的 bundle 清单：${bundles === undefined ? '不可用（pluginManager 服务未挂载）' : `${bundles.length} 条`}`,
        ]
        const enabledHere = view.filter((item) => item.enabled === true)
        if (enabledHere.length > 0) {
          lines.push('', `本 profile 已启用的共享包（${enabledHere.length}）：`)
          for (const item of enabledHere) lines.push(formatItem(item))
        }
        if (bundlesInTree.length > 0) {
          // 把"已由别的已启用 bundle 提供 entry id"的组件标出来，避免在 CLI 里被当成可独立启用的插件。
          const enabledIndex = enabledEntryIdIndex(root, bundles)
          lines.push('', `树里可启用的 bundle（${bundlesInTree.length}）：`)
          for (const item of bundlesInTree) {
            const conflict = standaloneConflictOf(item.name, root, enabledIndex)
            lines.push(conflict === undefined
              ? formatItem(item)
              : `${formatItem(item)} · 组件（归属 ${conflict.owner}，勿单独启用，否则重复 entry id → issue #470）`)
          }
        }
        return lines.join('\n')
      }

      if (args.action === 'search') {
        const packages = withProfileState(scanTree(root), bundles)
        const limit = Number.isInteger(args.limit) && args.limit > 0 ? Math.min(args.limit, 200) : 40
        const hits = filterItems(packages, args)
        if (hits.length === 0) return `共享树里没有匹配的包（共 ${packages.length} 个）。可用 shared_tree status 查看全部。`
        const lines = [`命中 ${hits.length} 个${hits.length > limit ? `，显示前 ${limit} 个` : ''}：`]
        for (const item of hits.slice(0, limit)) lines.push(formatItem(item))
        const notInProfile = hits.filter((item) => item.kind === 'bundle' && item.enabled !== true)
        if (notInProfile.length > 0) {
          lines.push('', `其中未在本 profile 启用的 bundle（${notInProfile.length}）：${notInProfile.map((item) => item.name).join('、')}`)
          lines.push('用 shared_tree action=enable target=<包名> 启用。')
        }
        return lines.join('\n')
      }

      if (args.action === 'profiles') {
        const { rows, conflictNames } = scanProfileLinks(root)
        if (rows.length === 0) return '所有 profile 里都没有以 link: 本地路径安装的自建插件（有 dsh.bundle/dsh.client 清单的才算插件）。'
        const lines = [`各 profile 的 link: 自建插件（共 ${rows.length} 条记录）：`]
        for (const row of rows) {
          const parts = [
            `- ${row.name}${row.version !== null ? `@${row.version}` : ''} [${row.kind}]`,
            `profile=${row.profile}`,
            row.enabled ? '已启用' : '未启用',
            `link=${row.target}`,
          ]
          if (row.shadowsTree === true) parts.push('⚠ 遮蔽共享树同名包')
          if (conflictNames.includes(row.name)) parts.push('⚠ 同名多实现（跨 profile 冲突，未自动合并）')
          lines.push(parts.join(' · '))
        }
        lines.push('', '逐个启用/停用：shared_tree action=enable|disable target=<包名> profile=<profile 名>（改写该 profile 的 dsh.profile.bundles，需重启该 profile 生效）。')
        if (conflictNames.length > 0) {
          lines.push(`同名冲突（${conflictNames.join('、')}）：不同 profile link 到不同实现，目录不自动合并，请先人工消解。`)
        }
        return lines.join('\n')
      }

      if (args.action === 'enable' || args.action === 'disable') {
        const wanted = String(args.target ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        if (wanted.length === 0) throw new Error('target is required: pass a package name, or several separated by commas')
        // 跨 profile 模式：显式指定 profile 时直接改写该 profile 的 dsh.profile.bundles。
        // 与当前 profile 路径的差异：① 不依赖 pluginManager（那只作用于当前 profile）；
        // ② 目标可以是该 profile 的 link: 自建插件，不必在共享树里；
        // ③ 组件冲突（issue #470）按「该 profile 自己已启用的 bundle」计算。
        const targetProfile = String(args.profile ?? '').trim()
        if (targetProfile.length > 0) {
          const enable = args.action === 'enable'
          // D5：一次 scanTree 同时喂 preflight 与下面的依赖表查表（原先各扫一次）。
          const treeItems = scanTree(root)
          const preflight = crossProfilePreflight(root, targetProfile, wanted, enable, { treeItems })
          if (preflight.ok !== true) return `未执行：${preflight.error}`
          if (preflight.problems.length > 0) return [`未执行任何改动（profile：${targetProfile}）：`, ...preflight.problems.map((item) => `- ${item}`)].join('\n')
          const results = []
          // 可解析性告警只提示不阻断：目标 profile 里没有 node_modules 链接时，先建 link 再重启。
          for (const warning of preflight.warnings ?? []) results.push(`  ⚠ ${warning}`)
          for (const packageName of wanted) {
            // D3：跨 profile 显式启停是用户的持久配置意图，记 persistent 不进 restore 台账，
            // 否则本插件 dispose（DSH 重启）会把这次改动回滚。
            const outcome = setProfileBundle(root, targetProfile, packageName, enable, { persistent: true })
            if (outcome.ok !== true) {
              results.push(`- ${packageName}：失败（${outcome.error}）`)
              continue
            }
            // 幂等命中：清单已是目标状态，明确说没改文件，不再输出"已加入/已移出"。
            const lines = outcome.changed === false
              ? [`- ${packageName}：已是目标状态，未改写文件`]
              : [`- ${packageName}：已${enable ? '加入' : '移出'} ${targetProfile} 的 dsh.profile.bundles`]
            // 跨 profile 登记进官方 Plugins 面板（写 link: 依赖，不加载）：让插件真正可见、可配置。
            // 复用 setPanelVisibility 的全部约束（幂等、不覆盖用户依赖、组件/受保护 scope 跳过、备份+台账）。
            // C1：跨 profile 显式登记是持久配置意图，不随本插件 dispose（DSH 重启）回滚。
            // D2 配套：停用时仅当该 profile 的 dependencies 里已有它的 link: 条目才登记——
            // 为"停用"动作新建一条依赖与动作本意相悖。
            const targetDeps = listProfiles(root).find((item) => item.name === targetProfile)?.manifest?.dependencies
            const hasLinkPin = typeof targetDeps?.[packageName] === 'string' && targetDeps[packageName].startsWith('link:')
            if ((enable || hasLinkPin) && autoPinOne(root, targetProfile, packageName, { persistent: true })) {
              lines.push(enable
                ? '  已登记进官方插件面板（link: 依赖；重启该 profile 后可见、可配置）'
                : '  已在插件面板保留入口（link: 依赖，不会加载该插件）')
            }
            if (enable && SAFETY_NOTES[packageName] !== undefined) lines.push(`  ⚠ ${SAFETY_NOTES[packageName]}`)
            if (outcome.changed !== false && outcome.note !== undefined) lines.push(`  ${outcome.note}`)
            results.push(lines.join('\n'))
          }
          return [`共享树 ${root}`, `动作：${enable ? '启用' : '禁用'}（目标 profile：${targetProfile}）`, ...results].join('\n')
        }
        if (manager === undefined || typeof manager.setBundleEnabled !== 'function') {
          return `pluginManager 服务不可用，无法修改 profile 的 bundle 选择。请手工在该 profile 的 package.json 里编辑 dsh.profile.bundles。`
        }
        const enable = args.action === 'enable'
        const inTree = new Set(scanTree(root).map((item) => item.name))
        const problems = []
        if (enable) {
          // 拦住"把别人的组件当独立 bundle 启用"——会重复插入 entry id（issue #470）。
          const enabledIndex = enabledEntryIdIndex(root, bundles)
          for (const packageName of wanted) {
            const conflict = standaloneConflictOf(packageName, root, enabledIndex)
            if (conflict !== undefined) {
              problems.push(`${packageName}：它的 entry id「${conflict.conflictId}」已由已启用的 ${conflict.owner} 提供，` +
                '再启用会让同一个 id 被两层插入并导致设置无法保存（issue #470）。请改用该插件自己的设置页切换。')
            }
          }
        }
        for (const packageName of wanted) {
          if (!inTree.has(packageName)) problems.push(`${packageName}：共享树里没有这个包（先 install，或检查包名）`)
        }
        if (problems.length > 0) return ['未执行任何改动：', ...problems.map((item) => `- ${item}`)].join('\n')
        const results = []
        const bundlesBefore = captureProfileFiles(root, 'package.json')
        const currentProfile = currentProfileName(ctx)
        for (const packageName of wanted) {
          try {
            const outcome = await manager.setBundleEnabled(packageName, enable)
            const lines = [`- ${packageName}：${describeApplication(outcome.application)}`]
            if (outcome.nextStep !== undefined) lines.push(`  ${outcome.nextStep}`)
            if (outcome.error !== undefined && outcome.error.code !== undefined) lines.push(`  错误：${outcome.error.code}`)
            if (enable && SAFETY_NOTES[packageName] !== undefined) lines.push(`  ⚠ ${SAFETY_NOTES[packageName]}`)
            // 默认登记（启用/停用对称）：启用后面板能看到配置页；停用后面板仍能列出/再次启用。
            if ((outcome.error === undefined || outcome.error === null) && autoPinOne(root, currentProfile, packageName)) {
              lines.push(enable
                ? '  已默认登记进官方插件面板（link: 依赖；重启 DSH 后面板可见）'
                : '  已在插件面板保留入口（link: 依赖，不会加载该插件）')
            }
            results.push(lines.join('\n'))
          } catch (error) {
            results.push(`- ${packageName}：失败（${error instanceof Error ? error.message : String(error)}）`)
          }
        }
        recordProfileFileChanges(root, 'profile-bundles', 'package.json', bundlesBefore, captureProfileFiles(root, 'package.json'))
        return [`共享树 ${root}`, `动作：${enable ? '启用' : '禁用'}`, ...results].join('\n')
      }

      if (args.action === 'install') {
        const specs = Array.isArray(args.packages) ? args.packages.map((item) => String(item).trim()) : []
        if (specs.length === 0) throw new Error('packages is required for install')
        const invalid = specs.filter((item) => !SAFE_SPEC.test(item))
        if (invalid.length > 0) return `包名不合法，未执行：${invalid.join(', ')}。只接受 npm 包名或 name@version。`
        const replace = args.replace === true
        mkdirSync(buildDir, { recursive: true })
        const dependencies = {}
        for (const spec of specs) {
          const at = spec.lastIndexOf('@')
          if (at > 0) dependencies[spec.slice(0, at)] = spec.slice(at + 1)
          else dependencies[spec] = 'latest'
        }
        writeFileSync(join(buildDir, 'package.json'), `${JSON.stringify({
          name: 'dsh-shared-tree-build', private: true, version: '0.0.0', dependencies,
        }, null, 2)}\n`, 'utf8')
        writeFileSync(join(buildDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n', 'utf8')
        const installed = await runPnpm(['install', '--no-frozen-lockfile'], buildDir, timeoutMs, registry)
        if (installed.code !== 0) {
          return [`pnpm install 失败（exit ${installed.code}），共享树未改动。`, '', installed.output.slice(-2500)].join('\n')
        }
        const buildRoot = join(buildDir, 'node_modules')
        const roots = Object.keys(dependencies)
        const closure = dependencyClosure(buildRoot, roots)
        if (closure.closure.length === 0) {
          return ['构建产物里找不到请求的包，共享树未改动。', '', installed.output.slice(-1500)].join('\n')
        }
        const merged = mergeIntoTree(buildRoot, root, closure.closure, replace)
        const registered = merged.copied.concat(merged.replaced).map((packageName) => {
          const manifest = readManifest(join(root, packageName))
          const hashed = treeHash(join(root, packageName))
          return {
            name: manifest?.name ?? packageName,
            version: manifest?.version ?? null,
            kind: kindOf(manifest),
            sha256: hashed.hash,
            files: hashed.files,
            bytes: hashed.bytes,
            truncated: hashed.truncated,
          }
        })
        const total = mergeTreeManifest(root, registered, buildDir)
        // 装完立刻可见（可见性与启用解耦）：把新包登记为当前 profile 的 link: 依赖，
        // 未启用也出现在官方面板/树列表。persistent=true（显式安装是持久意图）。
        const installProfile = currentProfileName(ctx)
        const activated = []
        if (merged.copied.length > 0) {
          if (typeof installProfile !== 'string' || installProfile.length === 0) {
            lines.push('当前 profile 解析不到（headless），跳过安装后自动登记；重启带 profile 的宿主后可用 shared_tree action=expose 补登记。')
          } else {
            for (const item of registered) {
              let pinned = false
              try {
                pinned = autoPinOne(root, installProfile, item.name, { persistent: true })
              } catch {
                pinned = false
              }
              activated.push({ name: item.name, pinned })
            }
            const pinnedNames = activated.filter((row) => row.pinned).map((row) => row.name)
            if (pinnedNames.length > 0) {
              lines.push(`安装后自动登记进官方面板（link: 依赖，未启用也可见）：${pinnedNames.join('、')}；重启该 profile 后面板可见。`)
            }
          }
        }
        const junction = junctionFacts(root)
        const lines = [
          `共享树：${root}`,
          `请求：${specs.join('、')}`,
          `依赖闭包：${closure.closure.length} 个（${closure.closure.join('、')}）`,
        ]
        if (closure.skippedProtected.length > 0) {
          lines.push(`由 @deepseek-ai junction 提供、未复制：${closure.skippedProtected.join('、')}`)
        }
        if (closure.missing.length > 0) lines.push(`构建产物里缺失：${closure.missing.join('、')}`)
        lines.push(`写入：${merged.copied.length} 个${merged.replaced.length > 0 ? `，覆盖：${merged.replaced.join('、')}` : ''}`)
        for (const item of registered) {
          lines.push(`  + ${item.name}@${item.version ?? '?'} [${item.kind}] ${item.files} 文件 ${item.bytes} B sha256=${String(item.sha256).slice(0, 16)}`)
        }
        if (merged.skipped.length > 0) lines.push(`跳过：${merged.skipped.join('；')}`)
        lines.push(`@deepseek-ai junction：${junction.junctions}/${junction.total}${junction.junctions === junction.total ? '（完好）' : '（异常）'}`)
        lines.push(`清单已更新：${total} 条`)
        const bundlesInstalled = registered.filter((item) => item.kind === 'bundle')
        if (bundlesInstalled.length > 0) {
          lines.push('', `下一步：用 shared_tree action=enable target=${bundlesInstalled[0].name} 让本 profile 启用。`)
        }
        return lines.join('\n')
      }

      if (args.action === 'verify') {
        const result = computeVerify(root)
        const lines = [`校验共享树：${root}`, ...result.rows.map((row) => row.text)]
        lines.push('', `一致 ${result.same}，漂移 ${result.drifted}，未登记 ${result.unrecorded}，缺失 ${result.missing.length}`)
        lines.push(`@deepseek-ai junction：${result.junction.junctions}/${result.junction.total}${result.junction.junctions === result.junction.total && result.junction.total > 0 ? '（完好）' : '（异常）'}`)
        if (result.drifted === 0 && result.missing.length === 0 && result.junction.junctions === result.junction.total) lines.push('结论：共享树完好。')
        else lines.push('结论：有差异，见上。升级包后请重跑 install 以刷新清单。')
        return lines.join('\n')
      }

      if (args.action === 'lifecycle') {
        const mode = args.mode ?? 'status'
        if (mode === 'status') {
          const status = lifecycleStatus(root)
          const lines = [
            `生命周期：${status.initialized ? `已初始化（${status.createdAt}）` : '未初始化（尚未记录基线快照）'}`,
            `基线目录：${status.baselineDir ?? '—'}`,
            `快照 profile：${(status.profiles ?? []).map((item) => typeof item === 'string' ? item : item.profile).join('、') || '—'}`,
            `台账变更：${status.changes} 条`,
          ]
          if (args.confirm !== true && (mode === 'restore' || mode === 'destroy')) {
            lines.push('', '该模式需要 confirm=true 才会执行。')
          }
          return lines.join('\n')
        }
        if (mode === 'restore-dry-run' || mode === 'restore') {
          const needConfirm = mode === 'restore' && args.confirm !== true
          if (needConfirm) return '还原会改写 profile 配置文件：请带 confirm=true 执行（可先跑 mode=restore-dry-run 预览）。'
          const outcome = restoreFromLedger(root, { dryRun: mode === 'restore-dry-run' })
          return [
            mode === 'restore-dry-run' ? '还原预览（未落盘）：' : '还原完成：',
            ...outcome.reverted.map((item) => `  ↩ ${item}`),
            ...outcome.skipped.map((item) => `  ⤼ 跳过：${item}`),
            `共 ${outcome.reverted.length} 条可还原，${outcome.skipped.length} 条跳过。`,
          ].join('\n')
        }
        if (mode === 'baseline-dry-run' || mode === 'baseline') {
          const needConfirm = mode === 'baseline' && args.confirm !== true
          if (needConfirm) {
            return ['基线还原会把每个 profile 的 package.json / cordis.patch.yml 恢复成启用时刻的快照原文',
              '（启用之后的所有配置变更——含宿主链路与手工改动——都会被回滚，现状会留 .bak-shared-tree-baseline 备份）。',
              '请带 confirm=true 执行（可先跑 mode=baseline-dry-run 预览）。'].join('\n')
          }
          const outcome = restoreBaseline(root, { dryRun: mode === 'baseline-dry-run' })
          return [
            mode === 'baseline-dry-run' ? '基线还原预览（未落盘）：' : '基线还原完成：',
            ...outcome.reverted.map((item) => `  ↩ ${item}`),
            ...outcome.skipped.map((item) => `  ⤼ ${item}`),
            `共 ${outcome.reverted.length} 个文件恢复基线，${outcome.skipped.length} 条跳过。`,
          ].join('\n')
        }
        if (mode === 'destroy-dry-run' || mode === 'destroy') {
          if (mode === 'destroy' && args.confirm !== true) {
            return 'destroy 会清空共享树里的包目录（保留 @deepseek-ai junction 与台账/基线）：请带 confirm=true 执行（可先跑 destroy-dry-run 预览）。'
          }
          const outcome = destroyTree(root, { dryRun: mode === 'destroy-dry-run' })
          return [
            mode === 'destroy-dry-run' ? 'destroy 预览（未删除）：' : 'destroy 完成：',
            `将删除/已删除 ${outcome.removed.length} 个顶层条目`,
            `保留：${outcome.kept.join('、') || '（无）'}`,
          ].join('\n')
        }
        throw new Error(`unknown lifecycle mode: ${mode}`)
      }

      if (args.action === 'panel') {
        const profileName = String(args.profile ?? '').trim() || String(currentProfileName(ctx) ?? '').trim()
        if (profileName.length === 0) {
          return '无法确定当前 profile（profileContext 与 pluginManager 都不可用）。请用 profile 参数显式指定，或稍后重试。'
        }
        const wanted = String(args.target ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        // 无 target = 永远只读报告（既有语义，不写任何文件）。整树批量登记只走 action=expose。
        if (wanted.length === 0) {
          const report = panelReport(root, profileName)
          if (report.ok !== true) return report.error
          const lines = [
            `profile：${profileName}`,
            `树里的 bundle：${report.treeBundles.length} 个`,
            `官方面板可见（${report.visible.length}）：${report.visible.join('、') || '（无）'}`,
            `官方面板看不见（${report.hidden.length}）：${report.hidden.join('、') || '（无）'}`,
          ]
          if (report.hidden.length > 0) {
            lines.push('', '看不见的原因：官方插件页只渲染 installed 的包（该 profile 的 dependencies 里有入口）或官方/报错的包；只在 dsh.profile.bundles 里启用、没有 dependencies 入口的树内插件会被页内 available 判据过滤掉——点进去也渲染不出详情。')
            lines.push('要让它们出现在面板并能打开详情：shared_tree action=expose（整树）或 action=expose target=<包名,…>（子集）；只写 link: 依赖、不加载、不改变启用状态（重开插件页/重启该 profile 后生效）。')
          }
          return lines.join('\n')
        }
        const expose = args.expose !== false
        // C1：显式带 profile 参数 = 用户指定的持久登记意图，不随本插件 dispose 回滚；
        // 不带 profile（作用于当前 profile）时保持既有语义（随停用还原）。
        const explicitProfile = String(args.profile ?? '').trim().length > 0
        const outcome = setPanelVisibility(root, profileName, wanted, expose, { persistent: explicitProfile })
        if (outcome.ok !== true) return `未执行：${outcome.error}`
        const lines = [
          `profile：${profileName}`,
          `动作：${expose ? '登记为面板可见（link: 依赖）' : '撤销面板登记'}`,
          `已改动（${outcome.changed.length}）：${outcome.changed.join('、') || '（无）'}`,
          `已是最新（${outcome.kept.length}）：${outcome.kept.join('、') || '（无）'}`,
        ]
        if (outcome.skipped.length > 0) {
          lines.push(`跳过（${outcome.skipped.length}）：`)
          for (const item of outcome.skipped) lines.push(`- ${item.name}：${item.reason}`)
        }
        if (outcome.note !== undefined) lines.push('', outcome.note)
        if (outcome.changed.length > 0) lines.push('', '需重启 DSH（或该 profile）后官方面板才会重新拉取清单。')
        return lines.join('\n')
      }

      if (args.action === 'expose') {
        const profileName = String(args.profile ?? '').trim() || String(currentProfileName(ctx) ?? '').trim()
        if (profileName.length === 0) {
          return '无法确定当前 profile（profileContext 与 pluginManager 都不可用）。请用 profile 参数显式指定，或稍后重试。'
        }
        const wanted = String(args.target ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        const outcome = ensureTreeVisible(root, profileName, wanted.length > 0 ? { only: wanted } : {})
        if (outcome.ok !== true) {
          const reason = outcome.error ?? (outcome.skipped.map((item) => `${item.name}：${item.reason}`).join('；') || 'failed')
          return `未执行：${reason}`
        }
        const lines = [
          `profile：${profileName}`,
          `动作：把${wanted.length > 0 ? ` ${wanted.join('、')}` : '整棵树'}登记为插件统一入口（全部真插件 link: 依赖，可见性与启用解耦；不写 dsh.profile.bundles）`,
          `已改动（${outcome.changed.length}）：${outcome.changed.join('、') || '（无）'}`,
          `已是最新（${outcome.kept.length}）：${outcome.kept.join('、') || '（无）'}`,
        ]
        if (outcome.skipped.length > 0) {
          lines.push(`跳过（${outcome.skipped.length}）：`)
          for (const item of outcome.skipped) lines.push(`- ${item.name}：${item.reason}`)
        }
        if (outcome.changed.length > 0) lines.push('', '需重启 DSH（或该 profile）后官方面板才会重新拉取清单。')
        return lines.join('\n')
      }

      if (args.action === 'uninstall') {
        // 审查 F10：`mode` 是 lifecycle 的子操作，`profile` 是单数形式——uninstall 都不认。
        // 显式传入就报错，避免 `mode:'destroy-dry-run', confirm:true` 这类组合把预览当成真执行。
        if (args.mode !== undefined) {
          throw new Error('uninstall 不接受 mode 参数（那是 lifecycle 的子操作）。dry-run 用缺省行为，落盘用 confirm=true')
        }
        if (String(args.profile ?? '').trim().length > 0) {
          throw new Error('uninstall 用 profiles=<名,名|all>（复数）指定联动范围，单数 profile 参数不生效')
        }
        const wanted = String(args.target ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        if (wanted.length === 0) throw new Error('target is required: pass a package name, or several separated by commas')
        const profilesArg = String(args.profiles ?? '').trim()
        const profileNames = profilesArg.length === 0 || profilesArg === 'all'
          ? undefined
          : profilesArg.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
        const confirm = args.confirm === true
        const lines = [`共享树 ${root}`, `动作：卸载（${confirm ? 'confirm=true，已落盘' : 'dry-run 预览，未落盘；确认无误后加 confirm=true 重跑'}）`]
        for (const name of wanted) {
          const outcome = uninstallPackage(root, name, { profiles: profileNames, confirm })
          if (outcome.ok !== true) {
            lines.push('', `【${name}】未执行：${outcome.error}`)
            continue
          }
          lines.push('', `【${name}】`)
          const t = outcome.tree
          if (t.inTree) {
            lines.push(`  树层：目录 ${t.dirAction}${t.version !== null && t.version !== undefined ? `（v${t.version}）` : ''}；清单 ${t.manifestAction}；updates 缓存 ${t.updatesAction}${t.archivedPath !== null ? `；归档 → ${t.archivedPath}` : ''}`)
          } else {
            lines.push('  树层：不在共享树里（只清 profile 残留引用）')
          }
          const withResidue = outcome.profiles.filter((row) => row.bundle.enabled || row.deps.kind !== 'none' || row.nm.kind !== 'none')
          lines.push(`  profile 层（${outcome.profiles.length} 个里 ${withResidue.length} 个有残留）：`)
          for (const row of outcome.profiles) {
            const bits = []
            if (row.bundle.enabled) bits.push(`启用→${row.bundle.action}${row.bundle.reason !== null ? `（${row.bundle.reason}）` : ''}`)
            if (row.deps.kind !== 'none') bits.push(`deps(${row.deps.kind})→${row.deps.action}${row.deps.reason !== null ? `：${row.deps.reason}` : ''}`)
            if (row.nm.kind !== 'none') bits.push(`nm(${row.nm.kind})→${row.nm.action}${row.nm.reason !== null ? `：${row.nm.reason}` : ''}`)
            lines.push(`    - ${row.profile}：${bits.length > 0 ? bits.join('；') : '无残留'}`)
          }
          if (outcome.manual.length > 0) {
            lines.push('  手动处理（绝不自动动）：')
            const seen = new Set()
            for (const item of outcome.manual) {
              const key = `${item.profile}|${item.layer}|${item.detail}`
              if (seen.has(key)) continue
              seen.add(key)
              lines.push(`    - ${item.profile} ${item.layer}：${item.detail}`)
            }
          }
          for (const warning of outcome.warnings) lines.push(`  ⚠ ${warning}`)
          if (!confirm && outcome.rollback.commands.length > 0) {
            lines.push('  执行后的回滚通道：', ...outcome.rollback.commands.map((command) => `    ${command}`))
          }
        }
        return lines.join('\n')
      }

      throw new Error(`unknown action: ${args.action}`)
    },
  }), 'dsh-shared-tree: tool')

  // 侧边栏 / 面板 用的 HTTP 路由。webServer 是可选的：没有它（例如非 Web 形态的宿主）
  // 只跳过界面数据通道，shared_tree 工具照常工作。
  ctx.inject(['webServer'], (webCtx) => {
    // 鉴权首选宿主准入通道 connection.admit()（DSH 0.2.3 起）：它统一做 Host/Origin fence、
    // 浏览器 cookie 校验与 API 凭据校验，并确认请求来自活着的 Peer —— 比自己比 Origin 更严更准。
    // 宿主没有该服务（旧版本）时 probe 返回 NO_SERVICE，映射成 'unknown' → handler 走 Origin 兜底。
    const admission = createAdmission((request) => {
      const connection = webCtx.get('connection')
      if (connection === undefined) return NO_SERVICE
      const headers = request.headers ?? {}
      // 首选 admit()：它在 0.2.2-rc.5 与 0.2.3-alpha 之间的**签名与语义完全一致**
      // （{ peer } 或 { rejection: 401|403 }），是跨版本最稳的锚点。
      // requestRejection() 是 0.2.3 线里被移除的过渡 API，只作为兜底：
      // 反过来把 requestRejection 设为首选，会让插件在 0.2.3+ 上静默丢失宿主准入校验。
      if (typeof connection.admit === 'function') {
        const outcome = connection.admit({ headers })
        if (outcome === undefined || typeof outcome !== 'object') return NO_SERVICE
        if ('rejection' in outcome && outcome.rejection !== undefined && outcome.rejection !== null) {
          return { status: Number(outcome.rejection), text: describeRejection(Number(outcome.rejection)) }
        }
        return undefined
      }
      // 兜底：只有 admit 不存在、但还留着 requestRejection 的宿主才走这条。
      if (typeof connection.requestRejection === 'function') {
        const rejection = connection.requestRejection({ headers })
        if (rejection === undefined || rejection === null) return undefined
        return { status: Number(rejection), text: describeRejection(Number(rejection)) }
      }
      return NO_SERVICE
    })
    // 同源 origin 只在旧宿主（无 connection）时作为兜底判据：写接口能装包、改 profile 清单、
    // 清空整棵共享树，取不到 origin 就退回 null —— 此时只认「无 Origin 头」的请求。
    let origin = null
    try {
      origin = typeof webCtx.webServer?.getOrigin === 'function' ? webCtx.webServer.getOrigin() : null
    } catch {
      origin = null
    }
    const handler = createRouteHandler({
      rootOf,
      getBundles: () => profileBundles(ctx),
      getManager: () => ctx.get('pluginManager'),
      currentProfile: () => currentProfileName(ctx),
      runScan,
      isScanning: () => scanning,
      nextScanAt: () => nextScanAt,
      scanIntervalMs: () => scanIntervalMs,
      origin,
      admission,
      settings: { buildDir, registry, timeoutMs, get firstRun() { return lifecycleFirstRun } },
    })
    return webCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler })
  })
}

/**
 * 把 ChangeResult.application 翻成人话。
 * @param {string|undefined} application 应用结果。
 * @returns {string} 描述。
 */
function describeApplication(application) {
  switch (application) {
    case 'applied': return '已生效'
    case 'cancelled': return '已取消，文件已还原'
    case 'overridden': return '已保存，但被更高优先级层（如 agent preset）覆盖，当前不生效'
    case 'restart-required': return '已保存，需重启 DSH 才生效'
    case 'failed': return '失败'
    default: return `未知结果（${String(application)}）`
  }
}

export { apply, inject, name }
/** 内部纯函数（可升级判据的解析与依赖检查）：仅供自验测试直接钉住，不是公开 API。 */
export const exporter = { sliceJsonBody, satisfiesRange, isHostProvidedPeer, compareVersions }
/** profile link: 自建插件发现与跨 profile 启用（仅供自验测试直接钉住，不是公开 API）。 */
export const internal = { scanProfileLinks, setProfileBundle, crossProfilePreflight, setPanelVisibility, ensureBundleVisible, ensureTreeVisible, resolveBundlePage, profileBundleState, panelReport, autoPinOne, autoPanelSync, buildStatusData, uninstallPackage, removeTreeManifestEntries, patchRefsOf }