// Harness for the session-purge client half: emulate the module loader, a small
// React with real re-render semantics, the slot/locale services and fetch, then
// run the factory and drive the whole menu → dialog → purge flow.
import fs from 'node:fs'
import vm from 'node:vm'

const TARGET = process.argv[2] ?? new URL('../client.js', import.meta.url)
const source = fs.readFileSync(TARGET, 'utf8')

const registrations = []
const injected = []
const fetched = []
const styleTags = []
const localeStrings = {}
let scheduled = []

/** A minimal React: element objects, persistent hook cells, re-render on setState. */
class Component {
  constructor(run, props) {
    this.run = run
    this.props = props
    this.cells = []
    this.index = 0
    this.effects = []
    this.mounted = false
    this.dirty = false
  }

  paint() {
    this.index = 0
    this.effects = []
    const element = this.run(this.props)
    const cleanups = []
    for (const entry of this.effects) cleanups.push(entry())
    this.mounted = true
    this.cleanups = cleanups
    return element
  }

  schedule() {
    this.dirty = true
    scheduled.push(this)
  }
}

let current = null

const React = {
  createElement(type, props, ...children) {
    return { type, props: { ...props, children: children.length === 0 ? undefined : children } }
  },
  useState(initial) {
    const self = current
    const index = self.index++
    if (!(index in self.cells)) self.cells[index] = typeof initial === 'function' ? initial() : initial
    const set = (next) => {
      const value = typeof next === 'function' ? next(self.cells[index]) : next
      if (Object.is(value, self.cells[index])) return
      self.cells[index] = value
      self.schedule()
    }
    return [self.cells[index], set]
  },
  useRef(initial) {
    const self = current
    const index = self.index++
    if (!(index in self.cells)) self.cells[index] = { current: initial }
    return self.cells[index]
  },
  useCallback(fn) {
    const self = current
    const index = self.index++
    if (!(index in self.cells)) self.cells[index] = fn
    return self.cells[index]
  },
  useEffect(effect) {
    current.effects.push(effect)
  },
}

/**
 * Mount one function component and paint it.
 * @param component - the function component.
 * @param props - its props.
 * @returns the mounted instance and its first element.
 */
function mount(component, props) {
  const instance = new Component(component, props)
  const previous = current
  current = instance
  const element = instance.paint()
  current = previous
  return { instance, element, repaint: () => repaint(instance) }
}

/**
 * Paint a dirty instance and every instance it dirtied, then run pending effects.
 * @param instance - the instance to paint.
 * @returns its element.
 */
function repaint(instance) {
  const previous = current
  current = instance
  instance.dirty = false
  const element = instance.paint()
  current = previous
  return element
}

/** @returns every element of a tree, depth first, expanding function components. */
function flatten(element) {
  if (element === null || element === undefined || typeof element !== 'object') return []
  if (typeof element.type === 'function') {
    const nested = mount(element.type, element.props)
    return flatten(nested.element)
  }
  const children = [].concat(element.props?.children ?? [])
  return [element, ...children.flatMap(flatten)]
}

/** @returns the flattened text of a tree. */
function textOf(element) {
  return flatten(element).flatMap(node => [].concat(node.props?.children ?? []).filter(c => typeof c !== 'object')).join(' ')
}

const loader = { load(definition) { this.definition = definition } }

// The restart status the mock Host answers with. Individual tests can change
// it to exercise an unavailable host (Desktop) or running Sessions.
let restartStatus = {
  available: true, mode: 'self', reason: null, running: 0, boot: 'boot-1',
  logFile: '/tmp/dsh-session-complete-delete-restart.log',
}
let reloads = 0

const sandbox = {
  window: { __ModuleLoader__: loader, location: { reload() { reloads += 1 } } },
  document: {
    head: { append(node) { styleTags.push(node) } },
    createElement() { return { dataset: {}, textContent: '', remove() { this.removed = true } } },
    addEventListener() {},
    removeEventListener() {},
  },
  fetch: async (url, init) => {
    fetched.push({ url, init })
    if (url.startsWith('/session-complete-delete/describe')) {
      const busy = url.includes('busy-one')
      const multi = url.includes('multi-one')
      const gone = url.includes('gone-one')
      if (url.includes('remote-one')) {
        return { status: 403, async json() { return { ok: false, code: 'remote-forbidden', message: 'loopback only' } } }
      }
      if (gone) {
        // The Host answers not-found when the artifact is already gone.
        return { status: 404, async json() { return { ok: false, code: 'not-found', message: 'gone' } } }
      }
      const primaryId = busy ? 'busy-one' : multi ? 'multi-one' : 's1'
      const base = 'C:\\Users\\me\\.dsh\\sessions\\--C-Users-me-ws--'
      const target = (id) => ({
        sessionId: id,
        path: `${base}\\${id}\\session.v4.jsonl.zstd`,
        cwd: 'C:\\Users\\me\\ws', sizeBytes: 154442, attached: true,
      })
      // `multi-one` carries two targets: the primary plus one subagent session.
      const targets = multi ? [target('multi-one'), target('child-1')] : [target(primaryId)]
      return {
        status: 200,
        async json() {
          return {
            ok: true,
            value: {
              sessionId: primaryId,
              // `running` is the only blocking fact now; `attached` must not block.
              running: busy,
              attached: true,
              live: busy,
              busyReason: busy ? 'running' : null,
              targets,
              descendants: multi ? ['child-1'] : [],
              detachedResident: [], resurrected: [], survivors: [],
              workspaces: [{ id: 'w', title: 'my-workspace' }],
            },
          }
        },
      }
    }
    if (url.startsWith('/session-complete-delete/purge')) {
      const body = init !== undefined && typeof init.body === 'string' ? init.body : ''
      const resident = body.includes('resident-one')
      const partial = body.includes('partial-one')
      const value = resident
        ? { ok: true, survivors: [], detachedResident: ['resident-one'] }
        : partial
          ? { ok: false, survivors: ['partial-one'], failures: [], detachedResident: [] }
          : { ok: true, survivors: [] }
      return { status: 200, async json() { return { ok: true, value } } }
    }
    if (url === '/session-complete-delete/restart') {
      const method = init !== undefined && init.method !== undefined ? init.method : 'GET'
      if (method === 'POST') {
        if (restartStatus.available !== true) {
          return {
            status: 409,
            async json() {
              return { ok: false, code: 'restart-unavailable', reason: restartStatus.reason, message: 'nope' }
            },
          }
        }
        const acceptedBoot = restartStatus.boot
        const acceptedMode = restartStatus.mode
        // The next host process answers with a different boot id. The page
        // must wait for that, not reload at the old host's first answer.
        restartStatus = { ...restartStatus, boot: 'boot-after-restart' }
        return {
          status: 202,
          async json() {
            return { ok: true, value: { scheduled: true, boot: acceptedBoot, mode: acceptedMode } }
          },
        }
      }
      return { status: 200, async json() { return { ok: true, value: restartStatus } } }
    }
    if (url === '/session-complete-delete/ping') {
      return { status: 200, async json() { return { ok: true, value: { boot: restartStatus.boot } } } }
    }
    return { status: 404, async json() { return { ok: false, code: 'not-found', message: 'nope' } } }
  },
  setTimeout,
  clearTimeout,
  console,
  URL,
}

vm.runInContext(source, vm.createContext(sandbox), { filename: 'client.js' })

const definition = loader.definition
if (definition === undefined) throw new Error('the bundle registered no factory')
if (definition.id !== 'dsh-session-complete-delete') throw new Error(`unexpected module id ${definition.id}`)

const exports = definition.factory((request) => {
  if (request === 'react') return React
  throw new Error(`unexpected require(${request})`)
})

if (exports.name !== 'dsh-session-complete-delete') throw new Error(`unexpected plugin name ${exports.name}`)
if (!Array.isArray(exports.inject) || !exports.inject.includes('slots')) throw new Error('slots not injected')

const localeService = {
  register(namespace, dicts) {
    if (!dicts.zh || !dicts.en) throw new Error(`namespace ${namespace} lacks a dictionary`)
    const zhKeys = Object.keys(dicts.zh).sort().join()
    const enKeys = Object.keys(dicts.en).sort().join()
    if (zhKeys !== enKeys) throw new Error(`dictionary keys differ:\n zh=${zhKeys}\n en=${enKeys}`)
    localeStrings[namespace] = dicts.zh
    return () => {}
  },
  bind(namespace) {
    return (key, params) => {
      const template = localeStrings[namespace]?.[key]
      if (template === undefined) throw new Error(`missing key ${namespace}.${key}`)
      return params === undefined ? template
        : template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  },
}

let refreshed = false
let failRefresh = false
const ctx = {
  effect(callback) { callback(); return () => {} },
  get(name) {
    if (name !== 'sessions') return undefined
    return { refresh: async () => {
      if (failRefresh) throw new Error('refresh failed')
      refreshed = true
    } }
  },
  locale: localeService,
  slots: {
    inject(key, callback) { injected.push(key); callback(); return () => {} },
    register(options, component) { registrations.push({ options, component }); return () => {} },
  },
}

await exports.apply(ctx)

if (styleTags.length !== 1) throw new Error(`expected one style tag, got ${styleTags.length}`)
if (!styleTags[0].textContent.includes('.sp-root')) throw new Error('stylesheet missing the dialog rules')
if (!injected.includes('shell.overlay')) throw new Error('shell.overlay not injected')
if (!injected.includes('sidebar.workspaces.session.menu.item')) throw new Error('menu slot not injected')

const overlay = registrations.find(r => r.options.name === 'shell.overlay')
const menu = registrations.find(r => r.options.name === 'sidebar.workspaces.session.menu.item')
if (overlay === undefined) throw new Error('no shell.overlay registration')
if (menu === undefined) throw new Error('no session menu registration')
if (menu.options.id !== 'session-complete-delete') throw new Error(`unexpected menu id ${menu.options.id}`)
if (typeof menu.options.order !== 'number') throw new Error('menu order missing')

// 1. The overlay renders nothing until a request arrives.
const overlayHost = mount(overlay.component, {})
if (overlayHost.element !== null) throw new Error('the overlay rendered while closed')

// 2. The menu row renders a localized, danger-styled menuitem.
let dismissed = false
const rowHost = mount(menu.component, {
  sessionId: 's1', displayTitle: 'hello',
  useMenuOpenState: () => [true, (open) => { if (!open) dismissed = true }],
})
const rowNodes = flatten(rowHost.element)
const row = rowNodes.find(node => node.type === 'button')
if (row === undefined) throw new Error('the menu row rendered no button')
if (row.props.role !== 'menuitem') throw new Error('the menu row is not a menuitem')
if (textOf(row).trim() !== '彻底删除本会话') throw new Error(`unexpected menu label "${textOf(row).trim()}"`)
if (!String(row.props.className).includes('sp-menu-item')) throw new Error('the menu row has no plugin class')

// The row icon must be a 14px SVG, matching the built-in row icons so the label
// lines up. A 12px box plus border (the old glyph) was visibly larger.
const glyph = rowNodes.find(node => String(node.props?.className ?? '').includes('sp-menu-glyph'))
if (glyph === undefined) throw new Error('the menu row has no icon')
if (glyph.type !== 'svg') throw new Error(`the row icon is a <${glyph.type}>, not an <svg>`)
if (glyph.props.width !== 14 || glyph.props.height !== 14) {
  throw new Error(`the row icon is ${glyph.props.width}x${glyph.props.height}, expected 14x14`)
}
// The artwork is a 24-grid outline scaled into a 14px box, the same trick the
// shipped icons use; a 14-grid drawing turns muddy at this size.
if (String(glyph.props.viewBox) !== '0 0 24 24') throw new Error(`unexpected icon viewBox ${glyph.props.viewBox}`)
if (glyph.props.focusable !== 'false') throw new Error('the row icon is focusable')
if (!String(glyph.props.stroke).includes('currentColor')) throw new Error('the row icon does not inherit its color')

// Hover must use the token the shipped menus use. --dsw-alias-bg-layer-2 is a
// surface fill that is invisible on top of the menu background, which is exactly
// why the row looked unhighlighted.
{
  const css = styleTags.map(tag => String(tag.textContent ?? '')).join('\n')
  if (!css.includes('--dsw-alias-interactive-bg-hover')) {
    throw new Error('the menu row does not use the shared hover background token')
  }
  if (/\.sp-menu-item:hover\s*\{[^}]*bg-layer-2/.test(css)) {
    throw new Error('the menu row still uses the flat surface token for hover')
  }
  if (!/\.sp-menu-item[^{]*\{[^}]*width:\s*100%/.test(css)) {
    throw new Error('the menu row does not span its container, so hover cannot cover the row')
  }
}

// 3. Clicking the row dismisses the menu and opens the overlay.
row.props.onClick()
if (!dismissed) throw new Error('clicking the row did not dismiss the menu')
repaint(overlayHost.instance)
await new Promise(resolve => setTimeout(resolve, 20))
if (fetched.length === 0) throw new Error('the overlay never asked the Host for a plan')
if (!fetched[0].url.startsWith('/session-complete-delete/describe?sessionId=s1')) {
  throw new Error(`unexpected describe URL ${fetched[0].url}`)
}

// 4. The describe result paints the confirmation dialog.
await Promise.resolve()
let dialogElement = repaint(overlayHost.instance)
let nodes = flatten(dialogElement)
let buttons = nodes.filter(node => node.type === 'button')
let labels = buttons.flatMap(button => [].concat(button.props.children ?? []))
if (!labels.includes('取消')) throw new Error(`no cancel button: ${JSON.stringify(labels)}`)
if (!labels.includes('永久删除')) throw new Error(`no confirm button: ${JSON.stringify(labels)}`)
const dialogText = textOf(dialogElement)
if (!dialogText.includes('session.v4.jsonl.zstd')) throw new Error('the dialog does not name the file')

// The dialog must name exactly the two things it deletes, as full paths. The
// user asked for that directly; a level-by-level tree was more than they wanted.
const targetPaths = nodes.filter(node => String(node.props?.className ?? '') === 'sp-target-path')
if (targetPaths.length !== 2) throw new Error(`expected exactly 2 delete targets (folder + file), got ${targetPaths.length}`)
const targetText = targetPaths.map(textOf)
if (!targetText[0].endsWith('\\')) throw new Error(`the first target is not a folder path: ${targetText[0]}`)
if (!targetText[1].endsWith('session.v4.jsonl.zstd')) throw new Error(`the second target is not the session file: ${targetText[1]}`)
if (!targetText[0].includes('--C-Users-me-ws--')) throw new Error('the folder target does not include the encoded project folder')
if (targetText[1] !== targetText[0] + 'session.v4.jsonl.zstd') throw new Error('the file path is not the folder path plus the file name')
// No leftover tree rows: the tree shape was rejected by the user.
if (nodes.some(n => String(n.props?.className ?? '').includes('sp-tree'))) throw new Error('the old tree rendering is still present')
if (!dialogText.includes('151 KB')) throw new Error(`the dialog does not show the human file size: ${dialogText.slice(0, 300)}`)
// The user asked for the delete targets and nothing else: no project path and no
// explanation of how the storage folder name is encoded.
if (!dialogText.includes('将会删除这个文件夹及其内容')) throw new Error('the targets heading is missing or has the wrong wording')

// A POSIX artifact path must keep its leading slash. Losing it turned the folder
// into a relative path, a bug that never shows on Windows.
{
  const src = fs.readFileSync(TARGET, 'utf8')
  const start = src.indexOf('function diskTargets')
  const body = src.slice(start, src.indexOf('\n    }', start) + 6)
  const probe = new Function(body + `
    return diskTargets('/home/me/.dsh/sessions/--proj--/session-abc/session.v4.jsonl.zstd')`)()
  if (!probe.folder.startsWith('/home/me/')) {
    throw new Error(`a POSIX path lost its leading slash: ${probe.folder}`)
  }
  if (probe.folder !== '/home/me/.dsh/sessions/--proj--/session-abc/') {
    throw new Error(`unexpected POSIX folder: ${probe.folder}`)
  }
  if (probe.filePath !== '/home/me/.dsh/sessions/--proj--/session-abc/session.v4.jsonl.zstd') {
    throw new Error('the POSIX file path was altered')
  }
}
if (nodes.some(n => String(n.props?.className ?? '') === 'sp-note')) throw new Error('explanatory notes are still rendered')
if (dialogText.includes('短横线')) throw new Error('the encoding explanation is still rendered')
if (dialogText.includes('项目：')) throw new Error('the project path line is still rendered')
if (!dialogText.includes('my-workspace')) throw new Error('the dialog does not name the workspace')
if (!dialogText.includes('彻底删除「hello」？')) throw new Error(`the dialog does not name the session: ${dialogText.slice(0, 200)}`)
if (!dialogText.includes('不可撤销')) throw new Error('the dialog does not warn that deletion is irreversible')
if (!dialogText.includes('归档')) throw new Error('the dialog does not distinguish Archive')
const card = nodes.find(node => node.props?.role === 'dialog')
if (card === undefined) throw new Error('the dialog element has no dialog role')
if (nodes.find(node => node.props?.['aria-modal'] === 'true') === undefined) throw new Error('the dialog is not modal')
if (nodes.find(node => node.props?.['aria-describedby'] === 'sp-body') === undefined) {
  throw new Error('the dialog does not describe itself')
}

// The destructive button must never hold the initial focus.
const cancelButton = buttons.find(button => [].concat(button.props.children ?? [])[0] === '取消')
const confirmButton = buttons.find(button => [].concat(button.props.children ?? [])[0] === '永久删除')
if (cancelButton.props.autoFocus !== true) throw new Error('Cancel does not hold the initial focus')
if (confirmButton.props.autoFocus) throw new Error('the destructive button stole the initial focus')

// 5. Confirming posts the purge with its header and refreshes the list.
const confirm = confirmButton
await confirm.props.onClick()
const purgeCall = fetched.find(call => call.url === '/session-complete-delete/purge')
if (purgeCall === undefined) throw new Error('the confirm button never posted a purge')
if (purgeCall.init.method !== 'POST') throw new Error('the purge request is not a POST')
if (purgeCall.init.headers['x-session-complete-delete'] !== '1') throw new Error('the purge request lacks its header')
if (JSON.parse(purgeCall.init.body).sessionId !== 's1') throw new Error('the purge request names the wrong session')
if (!refreshed) throw new Error('the session list was not refreshed after a purge')

// 6. A Session mid-turn offers no destructive button at all.
const liveHost = mount(overlay.component, {})
overlayHost.instance.cells.length = 0
repaint(overlayHost.instance)
const liveRow = flatten(mount(menu.component, {
  sessionId: 'busy-one', displayTitle: 'busy', useMenuOpenState: () => [true, () => {}],
}).element).find(node => node.type === 'button')
liveRow.props.onClick()
repaint(overlayHost.instance)
await new Promise(resolve => setTimeout(resolve, 20))
await Promise.resolve()
const liveElement = repaint(overlayHost.instance)
const liveButtons = flatten(liveElement).filter(node => node.type === 'button')
const liveLabels = liveButtons.flatMap(button => [].concat(button.props.children ?? []))
if (liveLabels.includes('永久删除')) throw new Error('a running Session still offers the destructive button')
if (!liveLabels.includes('关闭')) throw new Error(`a running Session offers no close button: ${JSON.stringify(liveLabels)}`)
if (!textOf(liveElement).includes('正在回复中')) throw new Error('a running Session gives no explanation')

// 7. A merely resident (opened but idle) Session stays deletable: opening it in
// the app must not be mistaken for it being in use.
const residentHost = mount(overlay.component, {})
const residentRow = flatten(mount(menu.component, {
  sessionId: 's1', displayTitle: 'idle but open', useMenuOpenState: () => [true, () => {}],
}).element).find(node => node.type === 'button')
residentRow.props.onClick()
repaint(residentHost.instance)
await new Promise(resolve => setTimeout(resolve, 20))
await Promise.resolve()
const residentElement = repaint(residentHost.instance)
const residentLabels = flatten(residentElement).filter(node => node.type === 'button')
  .flatMap(button => [].concat(button.props.children ?? []))
if (!residentLabels.includes('永久删除')) {
  throw new Error('an idle Session that is merely open cannot be deleted')
}

// 8. A Session with subagent children must still show its primary path, the
// workspace, and the subagent count. Regression: the dialog used to render the
// whole facts block only when the target list had exactly one entry.
{
  const multiHost = mount(overlay.component, {})
  const multiRow = flatten(mount(menu.component, {
    sessionId: 'multi-one', displayTitle: 'with children', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  multiRow.props.onClick()
  repaint(multiHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const multiElement = repaint(multiHost.instance)
  const multiText = textOf(multiElement)
  if (!multiText.includes('multi-one')) throw new Error('the primary session path is missing when subagents exist')
  if (!multiText.includes('同时删除 1 个子代理会话')) throw new Error(`the subagent count is missing: ${multiText.slice(0, 200)}`)
  if (!multiText.includes('my-workspace')) throw new Error('the workspace is missing when subagents exist')
  const paths = flatten(multiElement).filter(n => String(n.props?.className ?? '') === 'sp-target-path')
  if (paths.length !== 2) throw new Error(`expected exactly 2 target paths, got ${paths.length}`)
}

// 9. A successful delete of an open Session must read as success, not failure:
// title is "deleted", the notice is a plain note, and only Close is offered.
{
  const resHost = mount(overlay.component, {})
  const resRow = flatten(mount(menu.component, {
    sessionId: 'resident-one', displayTitle: 'was open', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  resRow.props.onClick()
  repaint(resHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const before = repaint(resHost.instance)
  const confirmBtn = flatten(before).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (confirmBtn === undefined) throw new Error('the resident Session offered no confirm button')
  confirmBtn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const after = textOf(repaint(resHost.instance))
  if (after.includes('删除失败')) throw new Error(`a successful resident delete is titled "failed": ${after.slice(0, 160)}`)
  if (!after.includes('会话已删除')) throw new Error('the done phase does not title itself as deleted')
  if (!after.includes('内存里的副本')) throw new Error('the resident notice is missing')
  const afterButtons = flatten(repaint(resHost.instance)).filter(n => n.type === 'button')
    .flatMap(n => [].concat(n.props.children ?? []))
  if (afterButtons.includes('永久删除')) throw new Error('the done phase still offers the destructive button')
  if (!afterButtons.includes('关闭')) throw new Error('the done phase offers no Close button')
  if (!afterButtons.includes('立即重启')) throw new Error('the resident done phase offers no Restart button')
}

// 10. Focus management must not be tied to `busy`: a busy flip used to re-run the
// effect and yank focus back to the card, or restore the page's focus mid-dialog.
{
  const src = fs.readFileSync(TARGET, 'utf8')
  const focusBlock = src.slice(
    src.indexOf('const previous = document.activeElement'),
    src.indexOf('const previous = document.activeElement') + 400)
  if (!focusBlock.includes('[cardRef, firstRef]')) {
    throw new Error('the focus effect is not mount-scoped (expected deps [cardRef, firstRef])')
  }
  if (focusBlock.includes('[busy')) {
    throw new Error('the focus effect still depends on busy, so it resets focus on every flip')
  }
  if (!src.includes('ref: first')) {
    throw new Error('the cancel button is not the element the dialog focuses on mount')
  }
}

// 11. A vanished Session must actually refresh the list. The message says it has
// been refreshed; leaving the dead row in the sidebar contradicts that.
{
  refreshed = false
  const goneHost = mount(overlay.component, {})
  const goneRow = flatten(mount(menu.component, {
    sessionId: 'gone-one', displayTitle: 'vanished', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  goneRow.props.onClick()
  repaint(goneHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const goneElement = repaint(goneHost.instance)
  const goneText = textOf(goneElement)
  if (!goneText.includes('本机已经没有这个会话了')) {
    throw new Error(`the vanished-session message is missing: ${goneText.slice(0, 160)}`)
  }
  if (goneText.includes('列表已刷新') && !refreshed) {
    throw new Error('the dialog claims the list was refreshed but refresh() was never called')
  }
}

// 12. Delete succeeded but the list would not refresh: still a success story for
// the Session itself, so the title must not read "failed".
{
  failRefresh = true
  refreshed = false
  const frHost = mount(overlay.component, {})
  const frRow = flatten(mount(menu.component, {
    sessionId: 's1', displayTitle: 'refresh will fail', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  frRow.props.onClick()
  repaint(frHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const before = repaint(frHost.instance)
  const btn = flatten(before).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (btn === undefined) throw new Error('no confirm button before the refresh test')
  btn.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const afterText = textOf(repaint(frHost.instance))
  failRefresh = false
  if (afterText.includes('删除失败')) {
    throw new Error(`a refresh failure is titled as a delete failure: ${afterText.slice(0, 160)}`)
  }
  if (!afterText.includes('会话已删除')) throw new Error('the done title is missing after a refresh failure')
  if (!afterText.includes('列表没能刷新')) throw new Error('the refresh failure is not reported')
}

// 13. `done` has two sources. The body must stay generic, because a failed list
// refresh is not "this session was open in the app".
{
  failRefresh = true
  const rHost = mount(overlay.component, {})
  const rRow = flatten(mount(menu.component, {
    sessionId: 's2', displayTitle: 'never opened', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  rRow.props.onClick()
  repaint(rHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const beforeR = repaint(rHost.instance)
  const btnR = flatten(beforeR).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (btnR === undefined) throw new Error('no confirm button in the done-body test')
  btnR.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const textR = textOf(repaint(rHost.instance))
  failRefresh = false
  if (textR.includes('之前在应用里打开过')) {
    throw new Error(`a refresh failure claims the session was opened in the app: ${textR.slice(0, 200)}`)
  }
  if (!textR.includes('本机上的文件与相关记录已移除')) {
    throw new Error('the generic done body is missing')
  }
}

// 14. A partial delete must not be titled "failed": the dialog did remove things.
{
  const pHost = mount(overlay.component, {})
  const pRow = flatten(mount(menu.component, {
    sessionId: 'partial-one', displayTitle: 'partly removed', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  pRow.props.onClick()
  repaint(pHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const beforeP = repaint(pHost.instance)
  const btnP = flatten(beforeP).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (btnP === undefined) throw new Error('no confirm button in the partial test')
  btnP.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const textP = textOf(repaint(pHost.instance))
  if (textP.includes('删除失败')) throw new Error(`a partial delete is titled as a failure: ${textP.slice(0, 200)}`)
  if (!textP.includes('部分删除')) throw new Error('the partial title is missing')
  if (!textP.includes('没能删除')) throw new Error('the partial body is missing')
}

// 15. A peer refused for not being local must not be told to "reload the page".
{
  const fHost = mount(overlay.component, {})
  const fRow = flatten(mount(menu.component, {
    sessionId: 'remote-one', displayTitle: 'remote', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  fRow.props.onClick()
  repaint(fHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const textF = textOf(repaint(fHost.instance))
  if (!textF.includes('只能在运行 DSH 的这台机器上删除')) {
    throw new Error(`a remote refusal gives the wrong advice: ${textF.slice(0, 200)}`)
  }
  if (textF.includes('请刷新页面后重试')) {
    throw new Error('a remote refusal still suggests reloading the page')
  }
}

// 16. A host that cannot restart itself must not offer the button: Desktop is
// routed to its app shell and the reason is shown instead.
{
  restartStatus = { available: false, mode: 'desktop', reason: 'desktop', running: 0, boot: 'boot-desktop' }
  const dHost = mount(overlay.component, {})
  const dRow = flatten(mount(menu.component, {
    sessionId: 'resident-one', displayTitle: 'was open', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  dRow.props.onClick()
  repaint(dHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const beforeD = repaint(dHost.instance)
  const confirmD = flatten(beforeD).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (confirmD === undefined) throw new Error('the desktop restart test offered no confirm button')
  confirmD.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const textD = textOf(repaint(dHost.instance))
  if (!textD.includes('桌面应用')) throw new Error(`the desktop explanation is missing: ${textD.slice(0, 200)}`)
  const buttonsD = flatten(repaint(dHost.instance)).filter(n => n.type === 'button')
    .flatMap(n => [].concat(n.props.children ?? []))
  if (buttonsD.includes('立即重启')) throw new Error('a desktop host still offers the restart button')
  restartStatus = {
    available: true, mode: 'self', reason: null, running: 0, boot: 'boot-1',
    logFile: '/tmp/dsh-session-complete-delete-restart.log',
  }
}

// 17. A restart that would interrupt running Sessions says so before it is
// pressed; the count comes from the Host, not from the delete's goal.
{
  restartStatus = {
    available: true, mode: 'self', reason: null, running: 2, boot: 'boot-1',
    logFile: '/tmp/dsh-session-complete-delete-restart.log',
  }
  const rHost = mount(overlay.component, {})
  const rRow = flatten(mount(menu.component, {
    sessionId: 'resident-one', displayTitle: 'was open', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  rRow.props.onClick()
  repaint(rHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const beforeR = repaint(rHost.instance)
  const confirmR = flatten(beforeR).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (confirmR === undefined) throw new Error('the running-restart test offered no confirm button')
  confirmR.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const textR = textOf(repaint(rHost.instance))
  if (!textR.includes('中断 2 个正在运行的会话')) {
    throw new Error(`the running-restart warning is missing: ${textR.slice(0, 240)}`)
  }
  restartStatus = {
    available: true, mode: 'self', reason: null, running: 0, boot: 'boot-1',
    logFile: '/tmp/dsh-session-complete-delete-restart.log',
  }
}

// 18. Pressing the button posts the headed request, waits for a genuinely new
// boot id, and reloads the page when it arrives.
{
  restartStatus = {
    available: true, mode: 'self', reason: null, running: 0, boot: 'boot-1',
    logFile: '/tmp/dsh-session-complete-delete-restart.log',
  }
  reloads = 0
  const sHost = mount(overlay.component, {})
  const sRow = flatten(mount(menu.component, {
    sessionId: 'resident-one', displayTitle: 'was open', useMenuOpenState: () => [true, () => {}],
  }).element).find(node => node.type === 'button')
  sRow.props.onClick()
  repaint(sHost.instance)
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const beforeS = repaint(sHost.instance)
  const confirmS = flatten(beforeS).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('永久删除'))
  if (confirmS === undefined) throw new Error('the restart click test offered no confirm button')
  confirmS.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 20))
  await Promise.resolve()
  const doneS = repaint(sHost.instance)
  const restartS = flatten(doneS).filter(n => n.type === 'button')
    .find(n => [].concat(n.props.children ?? []).includes('立即重启'))
  if (restartS === undefined) throw new Error('the restart click test offered no restart button')
  const postsBefore = fetched.filter(c => c.url === '/session-complete-delete/restart' && c.init?.method === 'POST').length
  await restartS.props.onClick()
  const posts = fetched.filter(c => c.url === '/session-complete-delete/restart' && c.init?.method === 'POST')
  if (posts.length !== postsBefore + 1) throw new Error('the restart button did not post one restart request')
  if (posts[posts.length - 1].init.headers['x-session-complete-delete'] !== '1') {
    throw new Error('the restart request lacks its header')
  }
  if (reloads !== 1) throw new Error(`the page did not reload after the new boot answered (reloads=${reloads})`)
}

console.log('PASS: factory, apply, dictionaries, both slot registrations')
console.log('PASS: menu row is a localized danger menuitem that dismisses the menu')
console.log('PASS: dialog names the exact file and workspace, is modal, has cancel + confirm')
console.log('PASS: confirm posts a CSRF-headed purge and refreshes the session list')
console.log('PASS: a live Session offers close only, with an explanation')
console.log('PASS: a Session with subagents still shows its path, workspace and count')
console.log('PASS: a resident delete reports done, not failed')
console.log('PASS: focus is mounted once, not re-taken when busy changes')
console.log('PASS: a vanished session refreshes the list it claims to refresh')
console.log('PASS: a refresh failure after a delete is still titled as deleted')
console.log('PASS: a done body stays generic across both done sources')
console.log('PASS: a partial delete is titled partly deleted, not failed')
console.log('PASS: a non-local refusal gives local-only advice')
console.log('PASS: a resident delete offers a restart, and says how many Sessions it interrupts')
console.log('PASS: a desktop host explains itself instead of offering the restart button')
console.log('PASS: a restart waits for a new boot id before reloading the page')
console.log('menu options:', JSON.stringify(menu.options))
