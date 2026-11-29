/**
 * 宿主准入通道（connection.admit / requestRejection）的契约自验。
 *
 * 目标：钉住三态语义，尤其是最容易被改坏的一条 ——
 *   宿主**没有** connection 服务时必须回落到同源 Origin 校验，
 *   绝不能把「探测不到」当成「已放行」（那等于旧宿主上整条丢掉 CSRF 防护）。
 *
 * 用真实 fs 在临时目录造树，不碰真实共享树。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'

const base = mkdtempSync(join(tmpdir(), 'admit-live-'))
const root = join(base, 'profiles', 'node_modules')
const buildDir = join(base, 'build')
mkdirSync(join(root, 'fake-bundle'), { recursive: true })
writeFileSync(join(root, 'fake-bundle', 'package.json'), JSON.stringify({
  name: 'fake-bundle', version: '1.2.3', description: 'fake',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2))
mkdirSync(buildDir, { recursive: true })

const ORIGIN = 'http://127.0.0.1:61234'
const EVIL = 'https://attacker.test'

/**
 * 挂载插件。
 * @param {{ getOrigin?: string|null, connection?: any }} options 宿主形状。
 * @returns {{ handler: any, calls: number }} handler 与 admit 调用计数。
 */
const mount = (options) => {
  const routes = []
  const webServer = { register: (r) => { routes.push(r); return () => {} } }
  if (options.getOrigin !== null && options.getOrigin !== undefined) webServer.getOrigin = () => options.getOrigin
  const state = { calls: 0 }
  const connection = options.connection === undefined
    ? undefined
    : {
        ...(options.connection.requestRejection === undefined ? {} : {
          requestRejection: (req) => {
            state.calls += 1
            return options.connection.requestRejection(req)
          },
        }),
        ...(options.connection.admit === undefined ? {} : {
          admit: (req) => {
            state.calls += 1
            return options.connection.admit(req)
          },
        }),
      }
  const ctx = {
    tools: { register: () => {} },
    get: (k) => {
      if (k === 'pluginManager') return { listBundles: async () => [], setBundleEnabled: async () => ({ application: 'applied' }) }
      if (k === 'webServer') return webServer
      if (k === 'connection') return connection
      return undefined
    },
    inject: (deps, cb) => (deps.includes('webServer') ? cb({ webServer, get: (k) => (k === 'connection' ? connection : undefined) }) : undefined),
  }
  apply(ctx, { treeRoot: root, buildDir })
  return { handler: routes.find((r) => r.path === '/dsh-shared-tree').handler, state }
}

const call = async (handler, method, url, body, headers = {}) => {
  const listeners = new Map()
  const req = {
    method, url, headers,
    on: (e, cb) => { if (!listeners.has(e)) listeners.set(e, []); listeners.get(e).push(cb); return req },
    destroy() {},
  }
  let done
  const finished = new Promise((r) => { done = r })
  const res = { statusCode: 0, body: '', writeHead(s) { this.statusCode = s; return this }, end(c) { if (c) this.body += String(c); done() } }
  const run = handler(req, res)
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

// ── 1. 宿主准入明确放行：即便带跨站 Origin 也放行（由宿主负责判据）──
const allowAll = mount({ getOrigin: ORIGIN, connection: { admit: () => ({ peer: { id: 'p1' } }) } })
await t('宿主放行 → 带跨站 Origin 的 GET 也放行', async () => {
  const { status } = await call(allowAll.handler, 'GET', '/dsh-shared-tree/status', undefined, { origin: EVIL })
  assert.equal(status, 200)
})
await t('宿主放行时确实调用了 admit', async () => {
  assert.ok(allowAll.state.calls > 0)
})

// ── 2. 宿主准入明确拒绝：原样回宿主给的状态码 ──
const reject403 = mount({ getOrigin: ORIGIN, connection: { admit: () => ({ rejection: 403 }) } })
await t('宿主拒绝 403 → 回 403', async () => {
  const { status, json } = await call(reject403.handler, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false })
  assert.equal(status, 403)
  assert.equal(json.ok, false)
})
const reject401 = mount({ getOrigin: ORIGIN, connection: { admit: () => ({ rejection: 401 }) } })
await t('宿主拒绝 401 → 回 401（未被误写成 403）', async () => {
  const { status } = await call(reject401.handler, 'GET', '/dsh-shared-tree/status')
  assert.equal(status, 401)
})

// ── 3. 关键回归：无 connection 服务时，必须退回 Origin 校验（不是放行）──
const noService = mount({ getOrigin: ORIGIN })
await t('无 connection 服务 → 跨站仍 403（Origin 兜底生效）', async () => {
  const { status, json } = await call(noService.handler, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false }, { origin: EVIL })
  assert.equal(status, 403)
  assert.match(json.error, /跨站/)
})
await t('无 connection 服务 → 同源仍放行', async () => {
  const { status } = await call(noService.handler, 'GET', '/dsh-shared-tree/status', undefined, { origin: ORIGIN })
  assert.equal(status, 200)
})

// ── 4. 宿主准入调用抛错：不得当成放行 ──
const throws = mount({ getOrigin: ORIGIN, connection: { admit: () => { throw new Error('boom') } } })
await t('admit 抛错 → 退回 Origin 兜底（跨站 403）', async () => {
  const { status } = await call(throws.handler, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false }, { origin: EVIL })
  assert.equal(status, 403)
})
await t('admit 抛错 → 同源仍放行（不因插件内部错误整体不可用）', async () => {
  const { status } = await call(throws.handler, 'GET', '/dsh-shared-tree/status', undefined, { origin: ORIGIN })
  assert.equal(status, 200)
})

// ── 5. 宿主返回看不懂的形状：同样按 unknown → Origin 兜底 ──
const garbage = mount({ getOrigin: ORIGIN, connection: { admit: () => null } })
await t('admit 返回 null → Origin 兜底（跨站 403）', async () => {
  const { status } = await call(garbage.handler, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false }, { origin: EVIL })
  assert.equal(status, 403)
})

// ── 6. 宿主拒绝优先于 Origin：宿主说不，即便 Origin 看似同源也拒绝 ──
const rejectButSameOrigin = mount({ getOrigin: ORIGIN, connection: { admit: () => ({ rejection: 401 }) } })
await t('宿主拒绝优先于同源 Origin', async () => {
  const { status } = await call(rejectButSameOrigin.handler, 'GET', '/dsh-shared-tree/status', undefined, { origin: ORIGIN })
  assert.equal(status, 401)
})

// ── 7. admit() 是首选锚点（0.2.2-rc.5 与 0.2.3-alpha 签名一致；requestRejection 在 0.2.3 被移除）──
const rrOnly = mount({ getOrigin: ORIGIN, connection: { requestRejection: () => undefined } })
await t('只有 requestRejection 的老宿主：放行生效', async () => {
  const { status } = await call(rrOnly.handler, 'GET', '/dsh-shared-tree/status', undefined, { origin: EVIL })
  assert.equal(status, 200)
})
const rr401 = mount({ getOrigin: ORIGIN, connection: { requestRejection: () => 401 } })
await t('只有 requestRejection 的老宿主：401 透传', async () => {
  const { status, json } = await call(rr401.handler, 'POST', '/dsh-shared-tree/set', { target: 'fake-bundle', enabled: false })
  assert.equal(status, 401)
  assert.match(json.error, /未经认证/)
})

// ── 8. 关键跨版本回归：admit 存在时**不得**改用 requestRejection ──
// 理由：requestRejection 在 0.2.3 线已被移除，若把它当首选，插件在 0.2.3+ 上会静默丢失宿主准入。
const admitWins = mount({
  getOrigin: ORIGIN,
  connection: { admit: () => ({ rejection: 403 }), requestRejection: () => undefined },
})
await t('admit 拒绝时不得被 requestRejection 的放行覆盖', async () => {
  const { status } = await call(admitWins.handler, 'GET', '/dsh-shared-tree/status')
  assert.equal(status, 403)
})
const admitPeer = mount({
  getOrigin: ORIGIN,
  connection: { admit: () => ({ peer: { id: 'p' } }), requestRejection: () => 403 },
})
await t('admit 放行时不得被 requestRejection 的拒绝覆盖', async () => {
  const { status } = await call(admitPeer.handler, 'GET', '/dsh-shared-tree/status')
  assert.equal(status, 200)
})

rmSync(base, { recursive: true, force: true })
console.log('')
console.log(`${pass} 通过，${fail} 失败`)
process.exit(fail === 0 ? 0 : 1)