/**
 * 同源校验的端到端自验（不依赖测试替身的简化版）。
 *
 * 目的：确认三件事
 *   1. 宿主提供 getOrigin 时，同源请求放行、跨站请求 403；
 *   2. 宿主不提供 getOrigin 时，带 Origin 的请求 403、不带的放行；
 *   3. 被 403 拦下的写请求**没有副作用**（共享树文件不被改动）。
 *
 * 用真实 fs 在临时目录造树，不碰真实共享树。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const base = mkdtempSync(join(tmpdir(), 'csfr-live-'))
const root = join(base, 'profiles', 'node_modules')
const buildDir = join(base, 'build')
mkdirSync(join(root, 'fake-bundle'), { recursive: true })
writeFileSync(join(root, 'fake-bundle', 'package.json'), JSON.stringify({
  name: 'fake-bundle', version: '1.2.3', description: 'fake',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2))
mkdirSync(buildDir, { recursive: true })

const ORIGIN = 'http://127.0.0.1:61234'

const mount = (origin) => {
  const routes = []
  const webServer = { register: (r) => { routes.push(r); return () => {} } }
  if (origin !== null) webServer.getOrigin = () => origin
  const ctx = {
    tools: { register: () => {} },
    get: (k) => (k === 'pluginManager'
      ? { listBundles: async () => [], setBundleEnabled: async () => ({ application: 'applied' }) }
      : (k === 'webServer' ? webServer : undefined)),
    inject: (deps, cb) => (deps.includes('webServer') ? cb({ webServer, get: () => undefined }) : undefined),
  }
  apply(ctx, { treeRoot: root, buildDir })
  return routes.find((r) => r.path === '/dsh-shared-tree')
}

const call = async (route, method, url, body, headers = {}) => {
  const listeners = new Map()
  const req = {
    method, url, headers,
    on: (e, cb) => { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(cb); return req },
    destroy() {},
  }
  let done
  const finished = new Promise((r) => { done = r })
  const res = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; return this }, end(c) { if (c) this.body += String(c); done() } }
  const run = route.handler(req, res)
  await Promise.resolve()
  if (body !== undefined) for (const cb of listeners.get('data') ?? []) cb(Buffer.from(JSON.stringify(body)))
  for (const cb of listeners.get('end') ?? []) cb()
  await Promise.all([run, finished])
  let json
  try { json = JSON.parse(res.body) } catch { json = undefined }
  return { status: res.statusCode, json }
}

let pass = 0, fail = 0
const t = async (name, fn) => {
  try { await fn(); pass += 1; console.log(`  ✓ ${name}`) }
  catch (e) { fail += 1; console.log(`  ✗ ${name}\n      ${e.message}`) }
}

const pkgFile = join(root, 'fake-bundle', 'package.json')
const originalPkg = readFileSync(pkgFile, 'utf8')

// ── 1. 宿主提供 origin ──
const r1 = mount(ORIGIN)
await t('同源 GET 放行', async () => {
  const { status } = await call(r1, 'GET', '/dsh-shared-tree/status', undefined, { origin: ORIGIN })
  assert.equal(status, 200)
})
await t('跨站 GET 403', async () => {
  const { status } = await call(r1, 'GET', '/dsh-shared-tree/status', undefined, { origin: 'http://evil.example' })
  assert.equal(status, 403)
})
await t('跨站 POST /set 403', async () => {
  const { status } = await call(r1, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false }, { origin: 'https://attacker.test' })
  assert.equal(status, 403)
})
await t('跨站 POST /install 403', async () => {
  const { status } = await call(r1, 'POST', '/dsh-shared-tree/install', { packages: ['left-pad'] }, { origin: 'https://attacker.test' })
  assert.equal(status, 403)
})
await t('跨站 POST /lifecycle-destroy 403', async () => {
  const { status } = await call(r1, 'POST', '/dsh-shared-tree/lifecycle-destroy', { confirm: 'DESTROY' }, { origin: 'https://attacker.test' })
  assert.equal(status, 403)
})
await t('被拦后共享树文件没被改动（无副作用）', async () => {
  assert.equal(existsSync(pkgFile), true)
  assert.equal(readFileSync(pkgFile, 'utf8'), originalPkg)
})
await t('不带 Origin 的本地调用放行', async () => {
  const { status } = await call(r1, 'GET', '/dsh-shared-tree/status')
  assert.equal(status, 200)
})

// ── 2. 宿主不提供 getOrigin ──
const r2 = mount(null)
await t('无 getOrigin + 带 Origin → 403（fail-closed）', async () => {
  const { status, json } = await call(r2, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false }, { origin: ORIGIN })
  assert.equal(status, 403)
  assert.match(json.error, /无法确认同源/)
})
await t('无 getOrigin + 不带 Origin → 放行', async () => {
  const { status } = await call(r2, 'GET', '/dsh-shared-tree/status')
  assert.equal(status, 200)
})

rmSync(base, { recursive: true, force: true })
console.log('')
console.log(`${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)