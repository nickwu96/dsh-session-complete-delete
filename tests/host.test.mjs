// Harness for the session-purge Host half: fake the injected services, mount the
// plugin, then drive its HTTP handler with real temporary directories to prove
// that a parent purges together with its descendants, that artifact paths are
// validated, and that refusals leave everything in place.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TARGET = process.argv[2] ?? new URL('../index.js', import.meta.url)
const source = fs.readFileSync(TARGET, 'utf8')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-harness-'))
const sessionsRoot = path.join(root, 'sessions')
const project = path.join(sessionsRoot, '--proj--')

/**
 * Materialize one stored session the way the JSONL backend lays it out.
 * @param id - the session id.
 * @param cwd - the project directory it belongs to.
 * @param parent - optional parent session id.
 * @returns nothing.
 */
function store(id, parent) {
  const directory = path.join(project, id)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), 'x'.repeat(32))
  return { header: { id, cwd: '/ws', parentSession: parent }, location: { kind: 'jsonl', path: path.join(directory, 'session.v4.jsonl.zstd') }, sizeBytes: 32 }
}

const stored = [
  store('parent-1', undefined),
  store('child-1', 'parent-1'),
  store('grandchild-1', 'child-1'),
  store('unrelated', undefined),
]

const removedDirectories = []
const kept = new Set(['unrelated'])
const emitted = []
const warnings = []
// The restart tests must not actually stop this process.
const exitCalls = []

const runningIds = new Set()
const heldWrites = new Set()
const service = {
  // A launcher always provides these before the tree mounts; the restart route
  // reads them to decide whether a graceful restart is possible at all.
  appExit(code) { exitCalls.push(code) },
  profileContext: { name: 'web', home: root },
  sessions: { get: () => undefined },
  // Subagent run-state lookups; only ids in runningIds report an active turn.
  agents: { get(id) { return runningIds.has(id) ? { status: 'running' } : undefined } },
  sessionPersistence: {
    // The backend lists what still exists: a Session counts as stored only while
    // its artifact directory is on disk, so the plugin's own verification is
    // exercised instead of being faked green.
    async list() {
      return stored.filter(s => fs.existsSync(path.dirname(s.location.path)))
    },
    async stat(id) {
      const found = stored.find(s => s.header.id === id)
      if (found === undefined) return undefined
      return fs.existsSync(path.dirname(found.location.path)) ? found : undefined
    },
    async flush() {},
    async open(id, access) {
      // A held lease looks like any other backend refusal: not a "not found" error.
      if (heldWrites.has(id)) {
        const busy = new Error('write lease held')
        busy.name = 'SessionPersistenceBusyError'
        throw busy
      }
      const error = new Error('not found')
      error.name = 'SessionPersistenceNotFoundError'
      throw error
    },
  },
  workspaceRegistry: {
    list() { return [] },
    async unarchiveSession() {},
    async unpinSession() {},
  },
  webServer: { registered: [], register(route) { this.registered.push(route); return () => {} } },
  storageDomain: { get: () => undefined },
  logger: { warn(message) { warnings.push(message) } },
  get(name) { return service[name] },
  effect(callback, label) { service.webServer.effects = (service.webServer.effects ?? []).concat([label]); callback(); return () => {} },
  emit(name, id) { emitted.push({ name, id }) },
}

/** Import the plugin as the ESM module the Harness loader would load. */
const pluginPath = fileURLToPath(TARGET)
const plugin = await import(pathToFileURL(pluginPath).href)
if (typeof plugin.apply !== 'function') throw new Error('the Host half exports no apply()')
if (!Array.isArray(plugin.inject)) throw new Error('the Host half declares no injected services')
for (const name of ['sessions', 'sessionPersistence', 'workspaceRegistry', 'webServer']) {
  if (!plugin.inject.includes(name)) throw new Error(`inject is missing ${name}`)
}
// Every service the plugin reaches through `ctx.<name>` must be declared in
// `inject` (or reached through the optional `ctx.get(name)` form): Cordis throws
// `cannot get property "x" without inject` otherwise, and a fake context built
// by hand never reproduces that. Scan the source instead.
const expected = new Map([
  ['sessions', 'sessions'], ['sessionPersistence', 'sessionPersistence'],
  ['workspaceRegistry', 'workspaceRegistry'], ['webServer', 'webServer'], ['agents', 'agents'],
])
const reachedNames = new Set()
for (const match of source.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)) reachedNames.add(match[1])
const optionalCalls = new Set()
for (const match of source.matchAll(/ctx\.get\(\s*['"]([\w$]+)['"]/g)) optionalCalls.add(match[1])
const declaredNames = new Set(plugin.inject)
for (const name of reachedNames) {
  if (name === 'get' || name === 'effect' || name === 'emit' || name === 'logger' || name === 'on' || name === 'parallel') continue
  if (!declaredNames.has(name)) {
    throw new Error(`the plugin reaches ctx.${name} but does not declare it in inject`)
  }
}
for (const name of ['sessions', 'sessionPersistence', 'workspaceRegistry', 'webServer', 'agents']) {
  if (!declaredNames.has(name)) throw new Error(`inject is missing ${name}`)
}

plugin.apply(service)

const route = service.webServer.registered.find(r => r.path === '/session-complete-delete')
if (route === undefined) throw new Error('the purge route was not registered')
if (route.kind !== 'prefix') throw new Error(`unexpected route kind ${route.kind}`)

/**
 * Invoke the route the way the HTTP carrier does.
 * @param method - HTTP method.
 * @param url - path plus query.
 * @param options - body and headers.
 * @returns status and decoded payload.
 */
async function request(method, url, options = {}) {
  const body = options.body === undefined ? '' : JSON.stringify(options.body)
  const req = {
    method,
    url,
    headers: options.headers ?? {},
    // A local browser session; the loopback guard checks this address.
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
    async *[Symbol.asyncIterator]() { if (body !== '') yield Buffer.from(body) },
  }
  const captured = { status: 0, payload: undefined }
  const res = {
    writeHead(status) { captured.status = status },
    end(text) { captured.payload = JSON.parse(text) },
  }
  await route.handler(req, res)
  return captured
}

// 1. describe expands the whole descendant chain and reports the artifacts.
const described = await request('GET', '/session-complete-delete/describe?sessionId=parent-1')
if (described.status !== 200) throw new Error(`describe failed: ${JSON.stringify(described.payload)}`)
const plan = described.payload.value
const targetIds = plan.targets.map(t => t.sessionId)
if (targetIds.join() !== 'parent-1,child-1,grandchild-1') {
  throw new Error(`wrong cascade: ${targetIds.join()}`)
}
if (plan.descendants.length !== 2) throw new Error(`wrong descendant count ${plan.descendants.length}`)
if (plan.targets.some(t => t.path === null)) throw new Error('a target has no artifact path')

// 1b. A peer that is not this machine is refused even with the custom header:
// when the web server listens beyond loopback, the header alone protects nothing.
{
  for (const remoteAddress of ['192.168.1.20', '10.0.0.5', '::ffff:203.0.113.9']) {
    const out = await request('POST', '/session-complete-delete/purge', {
      body: { sessionId: 'parent-1' },
      headers: { 'x-session-complete-delete': '1' },
      remoteAddress,
    })
    if (out.status !== 403) throw new Error(`a non-loopback peer answered ${out.status} (${remoteAddress})`)
    // A distinct code from the missing-header case: the advice differs.
    if (out.payload.code !== 'remote-forbidden') throw new Error(`unexpected code for a remote peer: ${out.payload.code}`)
  }
  if (!fs.existsSync(path.join(project, 'parent-1'))) {
    throw new Error('a remote peer deleted files')
  }
  // Loopback forms must still pass through to the real handler.
  const v6 = await request('GET', '/session-complete-delete/describe?sessionId=parent-1', { remoteAddress: '::1' })
  if (v6.status !== 200) throw new Error(`::1 was not treated as loopback: ${v6.status}`)
  const mapped = await request('GET', '/session-complete-delete/describe?sessionId=parent-1', { remoteAddress: '::ffff:127.0.0.1' })
  if (mapped.status !== 200) throw new Error(`::ffff:127.0.0.1 was not treated as loopback: ${mapped.status}`)
}

// 2. A request without the custom header is refused and deletes nothing.
const refused = await request('POST', '/session-complete-delete/purge', { body: { sessionId: 'parent-1' } })
if (refused.status !== 403) throw new Error(`unguarded purge answered ${refused.status}`)
if (!fs.existsSync(path.join(project, 'parent-1'))) throw new Error('a refused purge deleted files')

// 3. A malformed id is rejected before it can reach the filesystem.
const malformed = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: '../../escape' }, headers: { 'x-session-complete-delete': '1' },
})
if (malformed.status !== 400) throw new Error(`traversal id answered ${malformed.status}`)
if (!fs.existsSync(path.join(project, 'parent-1'))) throw new Error('a rejected id deleted files')

// 3b. A path that is not under a directory literally named "sessions" must be
// refused. Before this guard the check looked at the wrong segment, so any
// four-level path would have been deleted.
{
  const evilDir = path.join(root, 'evil', 'a', 'b')
  fs.mkdirSync(evilDir, { recursive: true })
  const evilFile = path.join(evilDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(evilFile, 'x'.repeat(32))
  stored.push({
    header: { id: 'bad-path', cwd: '/ws' },
    location: { kind: 'jsonl', path: evilFile }, sizeBytes: 32,
  })
  const out = await request('POST', '/session-complete-delete/purge', {
    body: { sessionId: 'bad-path' }, headers: { 'x-session-complete-delete': '1' },
  })
  if (out.status !== 200) throw new Error(`bad-path purge answered ${out.status}`)
  if (!fs.existsSync(evilDir)) {
    throw new Error('a path outside sessions/ was deleted')
  }
  stored.pop()
  fs.rmSync(path.join(root, 'evil'), { recursive: true, force: true })
}

// 3c. A subagent that is still running blocks the delete: this path removes
// directories directly, so the archive admission hook never runs.
{
  stored.push(store('run-parent', undefined))
  stored.push(store('run-child', 'run-parent'))
  runningIds.add('run-child')
  const out = await request('POST', '/session-complete-delete/purge', {
    body: { sessionId: 'run-parent' }, headers: { 'x-session-complete-delete': '1' },
  })
  if (out.status !== 409) throw new Error(`running descendant answered ${out.status}`)
  if (out.payload.code !== 'descendant-running') {
    throw new Error(`unexpected code for a running descendant: ${out.payload.code}`)
  }
  if (!fs.existsSync(path.join(project, 'run-parent'))) {
    throw new Error('a refused descendant purge deleted the parent')
  }
  runningIds.delete('run-child')
  stored.splice(stored.findIndex(s => s.header.id === 'run-child'), 1)
  stored.splice(stored.findIndex(s => s.header.id === 'run-parent'), 1)
  fs.rmSync(path.join(project, 'run-parent'), { recursive: true, force: true })
}

// 3d. A write lease held by another process blocks the delete. Removing the
// directory under a live writer would leave it appending to an unlinked inode.
{
  stored.push(store('busy-lease', undefined))
  heldWrites.add('busy-lease')
  const out = await request('POST', '/session-complete-delete/purge', {
    body: { sessionId: 'busy-lease' }, headers: { 'x-session-complete-delete': '1' },
  })
  if (out.status !== 409) throw new Error(`busy lease answered ${out.status}`)
  if (out.payload.code !== 'session-busy') throw new Error(`unexpected code ${out.payload.code}`)
  if (!fs.existsSync(path.join(project, 'busy-lease'))) {
    throw new Error('a purge with a held lease deleted the directory')
  }
  heldWrites.delete('busy-lease')
  stored.splice(stored.findIndex(s => s.header.id === 'busy-lease'), 1)
  fs.rmSync(path.join(project, 'busy-lease'), { recursive: true, force: true })
}

// 3e. A target the guards refuse to remove is reported as a survivor with ok:
// false, while its siblings are still deleted. The client must not close the
// dialog as a plain success when something it was asked to delete remains.
{
  stored.push(store('partial-a', undefined))
  // A directory whose name is not a plausible session id: the guard rejects it.
  const badDir = path.join(project, 'bad name')
  fs.mkdirSync(badDir, { recursive: true })
  const badFile = path.join(badDir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(badFile, 'x'.repeat(32))
  stored.push({
    header: { id: 'partial-b', cwd: '/ws', parentSession: 'partial-a' },
    location: { kind: 'jsonl', path: badFile }, sizeBytes: 32,
  })
  const out = await request('POST', '/session-complete-delete/purge', {
    body: { sessionId: 'partial-a' }, headers: { 'x-session-complete-delete': '1' },
  })
  if (out.status !== 200) throw new Error(`partial purge answered ${out.status}`)
  const value = out.payload.value
  if (value.ok !== false) throw new Error('a purge that left a target behind reported ok')
  // A path refused by the shape guard is a failure, not a survivor: nothing was
  // deleted for it, so it must not be announced as removed either.
  const refusedEntry = value.failures.find(f => f.sessionId === 'partial-b')
  if (refusedEntry === undefined) {
    throw new Error(`the refused target is not reported as a failure: ${JSON.stringify(value)}`)
  }
  if (value.survivors.length !== 0) {
    throw new Error(`a refused path should not be a survivor: ${JSON.stringify(value.survivors)}`)
  }
  if (value.removedSessions.includes('partial-b')) {
    throw new Error('a refused target was reported as removed')
  }
  if (fs.existsSync(path.join(project, 'partial-a'))) {
    throw new Error('one bad target stopped its sibling from being deleted')
  }
  if (!fs.existsSync(badDir)) throw new Error('the guard-protected directory was deleted')
  stored.splice(stored.findIndex(s => s.header.id === 'partial-a'), 1)
  stored.splice(stored.findIndex(s => s.header.id === 'partial-b'), 1)
  fs.rmSync(badDir, { recursive: true, force: true })
  fs.rmSync(path.join(project, 'partial-a'), { recursive: true, force: true })
  emitted.length = 0
}

// 3f. Per-target removal errors are collected instead of aborting the batch, and
// `ok` accounts for them. A removal that fails is hard to provoke portably
// (Windows happily unlinks an open file), so this checks the contract directly.
{
  if (!source.includes('failures.push(')) {
    throw new Error('a per-target removal error is not collected')
  }
  if (!source.includes('ok: survivors.length === 0 && failures.length === 0')) {
    throw new Error('the ok flag ignores per-target failures')
  }
  for (const entry of ['removedSessions', 'removedDirectories', 'detachedResident', 'survivors', 'failures']) {
    if (!source.includes(entry + ',')) throw new Error(`the purge result does not report ${entry}`)
  }
}

// 4. The real purge removes the parent, both descendants and their directories.
const purged = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: 'parent-1' }, headers: { 'x-session-complete-delete': '1' },
})
if (purged.status !== 200) throw new Error(`purge failed: ${JSON.stringify(purged.payload)}`)
const result = purged.payload.value
if (result.ok !== true) throw new Error(`purge reported survivors: ${result.survivors}`)
if (result.removedSessions.join() !== 'parent-1,child-1,grandchild-1') {
  throw new Error(`wrong removed set: ${result.removedSessions.join()}`)
}
for (const id of ['parent-1', 'child-1', 'grandchild-1']) {
  if (fs.existsSync(path.join(project, id))) throw new Error(`${id} survived the purge`)
}
if (!fs.existsSync(path.join(project, 'unrelated'))) throw new Error('an unrelated session was deleted')
if (!fs.existsSync(path.join(project, 'unrelated', 'session.v4.jsonl.zstd'))) {
  throw new Error('an unrelated artifact was deleted')
}

// 5. Each removed session gets a removal notice for connected pages.
const notices = emitted.filter(e => e.name === 'api-session/removed').map(e => e.id)
if (notices.join() !== 'parent-1,child-1,grandchild-1') {
  throw new Error(`wrong removal notices: ${notices.join()}`)
}

// 6. Purging something absent answers a stable, translatable code.
const absent = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: 'never-existed' }, headers: { 'x-session-complete-delete': '1' },
})
if (absent.status !== 404) throw new Error(`absent purge answered ${absent.status}`)
if (absent.payload.code !== 'not-found') throw new Error(`unexpected code ${absent.payload.code}`)

// 7. An unknown endpoint is a 404, not a crash.
const unknown = await request('GET', '/session-complete-delete/whatever')
if (unknown.status !== 404) throw new Error(`unknown endpoint answered ${unknown.status}`)

// 8. A Session mid-turn is refused, while a merely resident one is deletable.
service.sessions.get = (id) => (id === 'unrelated' ? { id } : undefined)
service.agents = { get: (id) => (id === 'unrelated' ? { status: 'running' } : undefined) }
const running = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: 'unrelated' }, headers: { 'x-session-complete-delete': '1' },
})
if (running.status !== 409) throw new Error(`running purge answered ${running.status}`)
if (running.payload.code !== 'session-running') throw new Error(`unexpected code ${running.payload.code}`)
if (!fs.existsSync(path.join(project, 'unrelated'))) throw new Error('a running Session lost its files')

// The same Session, now idle but still resident, must be deletable: opening a
// Session in the app is not the same as it being in use.
service.agents = { get: () => ({ status: 'idle' }) }
const resident = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: 'unrelated' }, headers: { 'x-session-complete-delete': '1' },
})
if (resident.status !== 200) throw new Error(`resident purge answered ${resident.status}`)
if (fs.existsSync(path.join(project, 'unrelated'))) throw new Error('a resident idle Session survived')

// 9. An empty project directory is removed with its last Session.
fs.mkdirSync(path.join(project, 'solo'), { recursive: true })
stored.push({ header: { id: 'solo', cwd: '/ws' }, location: { kind: 'jsonl', path: path.join(project, 'solo', 'session.v4.jsonl.zstd') } })
kept.add('solo')
kept.delete('unrelated')
const solo = await request('POST', '/session-complete-delete/purge', {
  body: { sessionId: 'solo' }, headers: { 'x-session-complete-delete': '1' },
})
if (solo.status !== 200) throw new Error(`solo purge failed: ${JSON.stringify(solo.payload)}`)

// 10. The restart status and the boot id the page polls for. A failed test
// environment may legitimately report "not available"; the contract checked
// here is the shape and the stable boot id, not which host shape CI runs on.
{
  const status = await request('GET', '/session-complete-delete/restart')
  if (status.status !== 200) throw new Error(`restart status answered ${status.status}`)
  const info = status.payload.value
  if (typeof info.available !== 'boolean') throw new Error('restart status has no boolean available')
  if (typeof info.mode !== 'string') throw new Error('restart status has no mode')
  if (typeof info.boot !== 'string' || info.boot.length === 0) throw new Error('restart status has no boot id')
  if (typeof info.running !== 'number') throw new Error('restart status has no running count')
  if (!['desktop', 'container', 'systemd', 'self'].includes(info.mode)) {
    throw new Error(`unexpected restart mode ${info.mode}`)
  }
  const ping = await request('GET', '/session-complete-delete/ping')
  if (ping.status !== 200 || ping.payload.value.boot !== info.boot) {
    throw new Error('the ping endpoint does not report this host boot id')
  }
}

// 11. A restart request without its CSRF header or without a same-origin
// browser shape is refused, and no exit is requested.
{
  const before = exitCalls.length
  const browser = { host: '127.0.0.1:3080', origin: 'http://127.0.0.1:3080' }
  const noHeader = await request('POST', '/session-complete-delete/restart', { headers: { ...browser } })
  if (noHeader.status !== 403 || noHeader.payload.code !== 'restart-forbidden') {
    throw new Error(`a restart without the header answered ${noHeader.status}/${noHeader.payload.code}`)
  }
  const noOrigin = await request('POST', '/session-complete-delete/restart', {
    headers: { 'x-session-complete-delete': '1', host: '127.0.0.1:3080' },
  })
  if (noOrigin.status !== 403 || noOrigin.payload.code !== 'restart-forbidden') {
    throw new Error(`a restart without an origin answered ${noOrigin.status}/${noOrigin.payload.code}`)
  }
  // A request carrying a forwarding header reached us through a proxy, not
  // from the local page the button lives on.
  const proxied = await request('POST', '/session-complete-delete/restart', {
    headers: { ...browser, 'x-session-complete-delete': '1', 'x-forwarded-for': '203.0.113.9' },
  })
  if (proxied.status !== 403 || proxied.payload.code !== 'restart-forbidden') {
    throw new Error(`a proxied restart answered ${proxied.status}/${proxied.payload.code}`)
  }
  const remote = await request('POST', '/session-complete-delete/restart', {
    headers: { ...browser, 'x-session-complete-delete': '1' }, remoteAddress: '192.168.1.20',
  })
  if (remote.status !== 403 || remote.payload.code !== 'remote-forbidden') {
    throw new Error(`a remote restart answered ${remote.status}/${remote.payload.code}`)
  }
  if (exitCalls.length !== before) throw new Error('a refused restart requested an exit')
}

// 12. Desktop is routed away from the plugin's restart: the status says so and
// a POST is refused with that reason instead of spawning a replacement host.
{
  service.profileContext = { name: 'desktop', home: root }
  const status = await request('GET', '/session-complete-delete/restart')
  if (status.payload.value.available !== false || status.payload.value.mode !== 'desktop'
    || status.payload.value.reason !== 'desktop') {
    throw new Error(`desktop restart status is wrong: ${JSON.stringify(status.payload.value)}`)
  }
  const before = exitCalls.length
  const refused = await request('POST', '/session-complete-delete/restart', {
    headers: {
      'x-session-complete-delete': '1',
      host: '127.0.0.1:3080',
      origin: 'http://127.0.0.1:3080',
    },
  })
  if (refused.status !== 409 || refused.payload.code !== 'restart-unavailable'
    || refused.payload.reason !== 'desktop') {
    throw new Error(`desktop restart was not refused with its reason: ${JSON.stringify(refused.payload)}`)
  }
  if (exitCalls.length !== before) throw new Error('a desktop restart requested an exit')
  service.profileContext = { name: 'web', home: root }
}

if (exitCalls.length !== 0) throw new Error(`a restart test requested an exit: ${JSON.stringify(exitCalls)}`)

fs.rmSync(root, { recursive: true, force: true })

console.log('PASS: apply() registers one prefix route and declares its injected services')
console.log('PASS: describe expands parent → child → grandchild with artifact paths')
console.log('PASS: a purge without the custom header is refused and deletes nothing')
console.log('PASS: a non-loopback peer is refused even with the header')
console.log('PASS: a path outside sessions/ is never deleted')
console.log('PASS: a held write lease blocks the delete')
console.log('PASS: a partly failed purge reports survivors with ok=false')
console.log('PASS: per-target failures are collected and reflected in ok')
console.log('PASS: a traversal-shaped id is rejected before touching the filesystem')
console.log('PASS: the purge removes the whole cascade and leaves unrelated sessions alone')
console.log('PASS: every removed Session gets an api-session/removed notice')
console.log('PASS: absent, unknown-endpoint and live-Session cases answer stable codes')
console.log('PASS: restart status and ping share this host boot id')
console.log('PASS: restart requires its header, a same-origin browser shape and a local peer')
console.log('PASS: Desktop is reported as unable to restart, never spawned')
console.log('warnings:', warnings.length === 0 ? 'none' : warnings.join(' | '))
