/**
 * Client half of the session-complete-delete bundle.
 *
 * Two contributions:
 *
 *   - `sidebar.workspaces.session.menu.item` — the additive seat the workspace UI
 *     renders inside a Session row's "⋯" menu. The row opens the confirmation
 *     surface instead of acting immediately; it never deletes on a stray click.
 *   - `shell.overlay` — that confirmation surface. It lives frame-wide because the
 *     menu element unmounts the moment the row dismisses it, and a delete request
 *     must outlive that.
 *
 * The confirmation is drawn immediately on open, in a "checking" state, so the
 * click never leaves the user staring at a vanished menu; the Host's plan then
 * fills in the exact file path and workspace, and only then does the destructive
 * button appear. Cancel always holds the initial focus, so Enter never deletes by
 * accident.
 *
 * The Host answers over the loopback route this bundle owns. After a successful
 * purge the Host emits `api-session/removed`; the Session list is also refreshed
 * explicitly so the row disappears even when that notice is not relayed here.
 *
 * @module dsh-session-complete-delete/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-session-complete-delete',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Loopback route prefix the Host half registers. */
    const ROUTE = '/session-complete-delete'

    /** Styles for the dialog and the menu row; host theme tokens only. */
    const CSS = `
.sp-root { position: fixed; inset: 0; z-index: 70; display: flex; align-items: center;
  justify-content: center; padding: 24px; background: color-mix(in srgb,
  var(--dsw-alias-bg-base) 55%, transparent); }
.sp-card { width: min(540px, 100%); max-height: 100%; overflow: auto; display: flex;
  flex-direction: column; gap: 14px; padding: 20px; border-radius: 14px;
  background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 18px 48px color-mix(in srgb, var(--dsw-alias-bg-base) 40%, transparent); }
.sp-card:focus { outline: none; }
.sp-title { margin: 0; font-size: 15px; font-weight: 600; color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere; }
.sp-title.danger::before { content: ''; display: inline-block; width: 8px; height: 8px;
  margin-right: 8px; vertical-align: middle; border-radius: 50%;
  background: var(--dsw-alias-state-error-primary); }
.sp-body { margin: 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.sp-facts { margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1); display: flex; flex-direction: column; gap: 6px; }
.sp-fact { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere; }
.sp-fact code { font-family: inherit; color: var(--dsw-alias-label-primary); }
.sp-targets { display: flex; flex-direction: column; gap: 8px; }
.sp-target { display: flex; flex-direction: column; gap: 2px; }
.sp-target-label { font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-secondary); }
.sp-target-path { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px; line-height: 1.45; color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere; user-select: all; }
.sp-note { margin: 0; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere;
  color: var(--dsw-alias-label-secondary); }
.sp-error { margin: 0; font-size: 12px; line-height: 1.55; overflow-wrap: anywhere;
  color: var(--dsw-alias-state-error-primary); }
.sp-actions { display: flex; justify-content: flex-end; gap: 8px; }
.sp-btn { appearance: none; border-radius: 8px; padding: 6px 14px; font: inherit; font-size: 13px;
  cursor: pointer; border: 1px solid var(--dsw-alias-border-l2); background: transparent;
  color: var(--dsw-alias-label-primary); }
.sp-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.sp-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.sp-btn:disabled { opacity: 0.55; cursor: default; }
.sp-btn.danger { border-color: var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary); }
.sp-btn.danger:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
/* Sized and spaced to match a built-in menu entry so the row lines up with the
   Archive item directly below it: same height, same inset, same hover surface.
   The hover token is the one the shipped menus actually use; bg-layer-2 is a
   surface fill and reads as "no highlight" on top of the menu background. */
.sp-menu-item { display: flex; align-items: center; width: 100%; gap: 8px; appearance: none;
  border: 0; background: transparent; border-radius: 6px; padding: 6px 8px; font: inherit;
  font-size: 13px; line-height: 20px; text-align: left; cursor: pointer;
  color: var(--dsw-alias-label-primary); }
.sp-menu-item:hover { background: var(--dsw-alias-interactive-bg-hover); }
.sp-menu-item:active { background: var(--dsw-alias-interactive-bg-active); }
.sp-menu-item:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
/* 14px matches the built-in row icons (IconArchiveOutlineRegular size={14}), so the
   label starts on the same x as every other menu entry. */
.sp-menu-item .sp-menu-glyph { flex: none; display: block; width: 14px; height: 14px;
  color: var(--dsw-alias-state-error-primary); }
`

    /** Dictionaries for the plugin's own namespace; both languages keep the same keys. */
    const DICTS = {
      en: {
        purge: 'Delete this session permanently',
        title: 'Permanently delete this session?',
        titleNamed: 'Permanently delete “{name}”?',
        body: 'The whole conversation, its session file on this computer, its cached projections and its search index rows are deleted. This cannot be undone. It is not the same as Archive.',
        cancel: 'Cancel',
        close: 'Close',
        confirm: 'Delete permanently',
        busy: 'Deleting…',
        checking: 'Checking what will be deleted…',
        failed: 'Delete failed',
        file: 'Session file: {path}',
        noFile: 'Nothing on disk yet: this session has never been written.',
        diskTitle: 'This folder and its contents will be deleted:',
        folderLabel: 'Folder',
        fileLabel: 'File inside it{size}',
        sizeOf: ' ({size})',
        extra: 'Also removes {count} subagent session(s).',
        workspace: 'Workspace: {names}',
        live: 'This session is replying right now. Wait for the turn to finish, or stop it, then delete.',
        notFound: 'This session is no longer stored on this computer. The list has been refreshed.',
        busyElsewhere: 'Another window is still using this session. Try again in a moment.',
        unavailable: 'The delete service did not answer. Check that the plugin is enabled, then try again.',
        forbidden: 'This page is not allowed to delete sessions. Reload the page and try again.',
        remoteOnly: 'For safety, sessions can only be deleted from the machine running DSH.',
        deleted: 'Session deleted.',
        doneBody: 'Its files and records on this computer have been removed.',
        partialTitle: 'Partly deleted',
        partialBody: 'Some targets could not be removed.',
        partial: 'Deleted, but {count} session(s) are still on disk. Refresh and try again.',
        descendantRunning: 'A subagent session of this one is still running. Wait for it to finish, then delete.',
        resident: 'Done. This session was open in the app, so its in-memory copy stays until you restart; the file and its records are gone.',
        refreshFailed: 'The session was deleted, but the list could not be refreshed. Reload the page.',
      },
      zh: {
        purge: '彻底删除本会话',
        title: '彻底删除这个会话？',
        titleNamed: '彻底删除「{name}」？',
        body: '这段对话的全部内容、它在本机的会话文件、缓存的投影数据和搜索索引记录都会被删除。删除不可撤销，也与「归档」不同。',
        cancel: '取消',
        close: '关闭',
        confirm: '永久删除',
        busy: '正在删除…',
        checking: '正在确认要删除的内容…',
        failed: '删除失败',
        file: '会话文件：{path}',
        noFile: '磁盘上还没有这个会话的文件（从未写入过）。',
        diskTitle: '将会删除这个文件夹及其内容：',
        folderLabel: '文件夹',
        fileLabel: '其中的文件{size}',
        sizeOf: '（{size}）',
        extra: '同时删除 {count} 个子代理会话。',
        workspace: '所属工作区：{names}',
        live: '这个会话正在回复中。等这一轮结束或先停止它，再删除。',
        notFound: '本机已经没有这个会话了，列表已刷新。',
        busyElsewhere: '另一个窗口仍在使用这个会话，请稍后再试。',
        unavailable: '删除服务没有响应。请确认插件已启用，然后重试。',
        forbidden: '当前页面没有删除会话的权限。请刷新页面后重试。',
        remoteOnly: '出于安全考虑，只能在运行 DSH 的这台机器上删除会话。',
        deleted: '会话已删除。',
        doneBody: '本机上的文件与相关记录已移除。',
        partialTitle: '部分删除',
        partialBody: '有些目标没能删除。',
        partial: '已删除，但还有 {count} 个会话留在磁盘上。刷新后再试。',
        descendantRunning: '这个会话的子代理仍在运行，等它结束后再删除。',
        resident: '已删除。这个会话之前在应用里打开过，内存里的副本要等重启才消失；文件与相关记录已经清掉了。',
        refreshFailed: '会话已删除，但列表没能刷新，请刷新页面。',
      },
    }

    /**
     * Translate a Host failure into the user's language. Every branch returns a
     * designed sentence: a raw `Failed to fetch` or an internal message would
     * leak English and implementation detail into a localized dialog.
     * @param t - bound translate function.
     * @param error - the thrown failure carrying an optional code.
     * @returns display text.
     */
    function describeFailure(t, error) {
      const code = error?.code
      if (code === 'session-live' || code === 'session-running') return t('live')
      if (code === 'descendant-running') return t('descendantRunning')
      if (code === 'not-found' || code === 'bad-session-id') return t('notFound')
      if (code === 'session-busy') return t('busyElsewhere')
      if (code === 'forbidden') return t('forbidden')
      if (code === 'remote-forbidden') return t('remoteOnly')
      // An unmapped server failure carries its own diagnostic; showing it beats a
      // generic sentence that hides the cause from both the user and the report.
      if (typeof error?.detail === 'string' && error.detail.length > 0) {
        return `${t('failed')}: ${error.detail}`
      }
      return t('unavailable')
    }

    /**
     * One fetch against the bundle's own route.
     * @param path - path below the route prefix, including its query string.
     * @param init - fetch options.
     * @returns the decoded envelope value.
     */
    async function call(path, init) {
      let response
      try {
        response = await fetch(ROUTE + path, { cache: 'no-store', ...init })
      } catch (error) {
        // A transport failure has no Host code; keep it distinguishable.
        const failure = new Error('unreachable')
        failure.code = 'unreachable'
        throw failure
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        const failure = new Error(`HTTP ${response.status}`)
        failure.code = response.status === 403 ? 'forbidden' : 'unreachable'
        throw failure
      }
      if (payload !== null && payload.ok === true) return payload.value
      const failure = new Error(payload?.message ?? `HTTP ${response.status}`)
      failure.code = payload?.code ?? 'internal'
      if (typeof payload?.detail === 'string') failure.detail = payload.detail
      throw failure
    }

    /**
     * Keep Tab inside the dialog while it is open, and hand focus back to the
     * page when it closes: a modal that lets focus escape into the dimmed page
     * behind it is unusable from the keyboard.
     * @param cardRef - the dialog element.
     * @param onCancel - dismissal used by Escape.
     * @param busy - whether Escape is currently allowed.
     * @returns the effect cleanup.
     */
    function useDialogKeyboard(cardRef, firstRef, onCancel, busy) {
      // Mount/unmount only: remember where focus was, move it to the safe control,
      // and give it back on close. Doing this in the key-handler effect would let a
      // `busy` flip yank focus back to the card, or briefly restore the page's
      // focus while the dialog is still open.
      React.useEffect(() => {
        const previous = document.activeElement
        const target = firstRef.current ?? cardRef.current
        target?.focus()
        return () => {
          if (previous !== null && typeof previous.focus === 'function') previous.focus()
        }
      }, [cardRef, firstRef])

      React.useEffect(() => {
        /** @param event - the key event. */
        const onKey = (event) => {
          if (event.key === 'Escape') {
            if (busy) return
            event.stopPropagation()
            onCancel()
            return
          }
          if (event.key !== 'Tab') return
          const focusable = cardRef.current?.querySelectorAll?.('button:not([disabled]), [tabindex]:not([tabindex="-1"])')
          if (focusable === undefined || focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [busy, onCancel, cardRef])
    }

    /**
     * Human byte size for the confirmation. The exact byte count is noise next to
     * "is this tiny or does it matter", so one decimal below 10 and none above.
     * @param bytes - the reported size, if any.
     * @returns the label, or null when the size is unknown.
     */
    function formatBytes(bytes) {
      if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
      if (bytes < 1024) return `${bytes} B`
      const units = ['KB', 'MB', 'GB']
      let value = bytes / 1024
      let unit = 0
      while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
      return `${value < 10 ? value.toFixed(1) : String(Math.round(value))} ${units[unit]}`
    }

    /**
     * Split a Session artifact path into the two things a purge removes.
     *
     * The layout is `<prefix>/<projectKey>/<sessionFolder>/<fileName>`. Only the
     * Session's own folder and the file inside it belong to it; everything above
     * is shared with the other Sessions of the project and is left alone. So the
     * dialog names those two absolute paths and nothing else: the user asked what
     * exactly gets deleted, not how DSH organizes its storage.
     * @param path - the absolute artifact path from the Host plan.
     * @returns the folder and file paths, or null when the shape is unrecognized.
     */
    function diskTargets(path) {
      if (typeof path !== 'string' || path.length === 0) return null
      // A Windows path starts with a drive letter. Sniffing for the first backslash
      // instead would mis-split a POSIX file name that legitimately contains one.
      const sep = /^[A-Za-z]:[\\/]/.test(path) ? path[2] : '/'
      // Keep a leading separator: dropping it turned a POSIX absolute path into a
      // relative one ("/home/me/..." became "home/me/..."), which only surfaces on
      // Linux because a Windows path starts with a drive letter instead.
      const rooted = path.startsWith(sep) ? sep : ''
      const parts = path.split(sep).filter(part => part.length > 0)
      if (parts.length < 4) return null
      const file = parts[parts.length - 1]
      const folder = `${rooted}${parts.slice(0, -1).join(sep)}${sep}`
      return { folder, file, filePath: path }
    }

    /**
     * Show exactly what the purge removes: the Session folder and the Session
     * file, as two full absolute paths.
     *
     * The user asked only for what gets deleted, so this names the two targets
     * and nothing else — no project path, no explanation of how the storage
     * folder name is encoded. The shared folders above them are simply never
     * mentioned as things being deleted.
     * @param props - the bound translate function and the plan target.
     * @returns the targets block.
     */
    function DiskTargets({ t, target }) {
      if (target.path === null) return h('div', { className: 'sp-fact' }, t('noFile'))
      const found = diskTargets(target.path)
      if (found === null) return h('div', { className: 'sp-fact' }, h('code', null, target.path))
      const size = formatBytes(target.sizeBytes)
      return h('div', { className: 'sp-targets' },
        h('div', { className: 'sp-fact' }, t('diskTitle')),
        h('div', { className: 'sp-target' },
          h('span', { className: 'sp-target-label' }, t('folderLabel')),
          h('span', { className: 'sp-target-path' }, found.folder)),
        h('div', { className: 'sp-target' },
          h('span', { className: 'sp-target-label' },
            size === null ? t('fileLabel', { size: '' }) : t('fileLabel', { size: t('sizeOf', { size }) })),
          h('span', { className: 'sp-target-path' }, found.filePath)))
    }

    /**
     * The confirmation card.
     *
     * `phase` is `checking` while the Host describes the Session, `ready` when the
     * plan arrived and the target really can be deleted, and `blocked` when it
     * cannot (a live Session, a vanished Session, a failed Host call). Only
     * `ready` shows the destructive button, and Cancel always holds first focus.
     * @param props - text, phase, plan, transient state, and the callbacks.
     * @returns the dialog element.
     */
    function ConfirmDialog({ t, phase, plan, title, busy, error, onCancel, onConfirm }) {
      const card = React.useRef(null)
      const first = React.useRef(null)
      useDialogKeyboard(card, first, onCancel, busy)
      const ready = phase === 'ready'
      const done = phase === 'done'
      const partial = phase === 'partial'
      // Both are terminal: the dialog shows an outcome and only offers Close.
      const settled = done || partial
      // Always read the primary target. Taking it only when the list had exactly
      // one entry hid the paths, the workspace and the subagent count as soon as a
      // Session had subagent children.
      const primary = plan.targets.length > 0 ? plan.targets[0] : null
      const extra = Math.max(plan.targets.length - 1, 0)

      return h('div', {
        className: 'sp-root', role: 'presentation',
        onMouseDown: (event) => { if (event.target === event.currentTarget && !busy) onCancel() },
      }, h('div', {
        className: 'sp-card', role: 'dialog', 'aria-modal': 'true',
        'aria-label': phase === 'blocked' ? t('failed') : done ? t('deleted') : t('title'),
        'aria-describedby': 'sp-body', tabIndex: -1, ref: card,
      },
      h('h2', { className: `sp-title${ready || busy ? ' danger' : ''}` },
        phase === 'blocked' ? t('failed')
          : partial ? t('partialTitle')
            : done ? t('deleted')
              : title ? t('titleNamed', { name: title }) : t('title')),
      // `done` has two sources (a resident copy left behind, or a failed list
      // refresh), so its body cannot claim the session "was open in the app".
      // The specific reason is carried by the note below instead.
      h('p', { className: 'sp-body', id: 'sp-body' },
        phase === 'checking' ? t('checking')
          : partial ? t('partialBody')
            : done ? t('doneBody')
              : t('body')),

      (phase === 'checking' || settled || primary === null) ? null : h('div', { className: 'sp-facts' },
        primary.path === null
          ? h('div', { className: 'sp-fact' }, t('noFile'))
          : h(DiskTargets, { t, target: primary }),
        extra > 0 ? h('div', { className: 'sp-fact' }, t('extra', { count: extra })) : null,
        plan.workspaces.length === 0 ? null
          : h('div', { className: 'sp-fact' }, t('workspace', { names: plan.workspaces.map(w => w.title).join(', ') }))),
      // A finished delete reports through a plain note; red is reserved for what
      // actually went wrong.
      error === null ? null : settled
        ? h('p', { className: 'sp-note' }, error)
        : h('p', { className: 'sp-error', role: 'alert' }, error),

      h('div', { className: 'sp-actions' },
        // Cancel holds the initial focus in every phase, so a reflexive Enter
        // cancels rather than deletes. `first` is what the dialog focuses on mount.
        h('button', {
          type: 'button', className: 'sp-btn', onClick: onCancel, disabled: busy,
          ref: first, autoFocus: true,
        }, ready ? t('cancel') : t('close')),
        ready
          ? h('button', {
            type: 'button', className: 'sp-btn danger', disabled: busy, onClick: onConfirm,
          }, busy ? t('busy') : t('confirm'))
          : null)))
    }

    /**
     * The menu row component for one Session occurrence. The slot's dismiss hook
     * is read here, in the component body, because the row only exists while the
     * menu is open and needs its setter to close that same menu.
     *
     * `useMenuOpenState` is guarded: if a slot-shape change ever withholds the
     * hook, the row stays inert instead of throwing and blanking the whole menu.
     * @param props - Session identity, row title, the menu's dismiss hook, and text.
     * @returns the `role="menuitem"` button.
     */
    function MenuRow({ t, overlay, sessionId, displayTitle, useMenuOpenState }) {
      const openState = typeof useMenuOpenState === 'function' ? useMenuOpenState : undefined
      const dismiss = openState === undefined ? undefined : openState()[1]
      return h('button', {
        type: 'button', role: 'menuitem', className: 'sp-menu-item',
        onClick: () => {
          if (typeof dismiss === 'function') dismiss(false)
          overlay.open({ sessionId, title: displayTitle })
        },
      }, h('svg', {
        className: 'sp-menu-glyph', viewBox: '0 0 24 24', width: 14, height: 14,
        fill: 'none', stroke: 'currentColor', strokeWidth: 2,
        strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', focusable: 'false',
      },
      // A standard waste-basket outline: lid, body and handle drawn as separate
      // strokes read cleanly at 14px, where a busier glyph turns into a blob.
      h('path', { d: 'M3 6h18' }),
      h('path', { d: 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6' }),
      h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
      h('path', { d: 'M10 11v6' }),
      h('path', { d: 'M14 11v6' })), t('purge'))
    }

    /**
     * The frame-wide overlay host. It owns the in-flight state so dismissing the
     * row menu cannot cancel a delete that already started, and it asks the Host
     * for a plan before ever offering the destructive button.
     * @param getText - reads the current bound translate function.
     * @param refresh - refreshes the Session list after a successful purge.
     * @returns the open handle and the overlay component.
     */
    function createOverlay(getText, refresh) {
      let push = null
      const manager = { open: (request) => { push?.(request) } }

      /** @returns the overlay occupant. */
      function Overlay() {
        const [request, setRequest] = React.useState(null)
        const [plan, setPlan] = React.useState(null)
        const [phase, setPhase] = React.useState('checking')
        const [busy, setBusy] = React.useState(false)
        const [failure, setFailure] = React.useState(null)

        React.useEffect(() => {
          push = setRequest
          return () => { push = null }
        }, [])

        /** Drop the request and everything that belonged to it. */
        const close = React.useCallback(() => {
          setRequest(null); setPlan(null); setPhase('checking'); setBusy(false); setFailure(null)
        }, [])

        React.useEffect(() => {
          if (request === null) return undefined
          let cancelled = false
          void (async () => {
            try {
              const value = await call(`/describe?sessionId=${encodeURIComponent(request.sessionId)}`)
              if (cancelled) return
              setPlan(value)
              // Only a running turn blocks the delete; a Session that merely sits
              // open in the app is idle and can go.
              setPhase(value.running ? 'blocked' : 'ready')
            } catch (error) {
              if (cancelled) return
              setPhase('blocked')
              setFailure(describeFailure(getText(), error))
              // The message says the list has been refreshed, so refresh it: a row
              // whose Session is gone would otherwise keep sitting in the sidebar.
              if (error?.code === 'not-found' || error?.code === 'bad-session-id') {
                try {
                  await refresh()
                } catch {
                  // Refreshing is best-effort; the message already tells the user
                  // what happened to the Session itself.
                }
              }
            }
          })()
          return () => { cancelled = true }
        }, [request, refresh])

        const t = getText()
        if (request === null) return null

        return h(ConfirmDialog, {
          t,
          phase,
          title: request.title,
          plan: plan ?? { targets: [], descendants: [], workspaces: [] },
          busy,
          error: phase === 'blocked' && failure === null ? t('live') : failure,
          onCancel: close,
          onConfirm: async () => {
            setBusy(true)
            setFailure(null)
            let outcome
            try {
              outcome = await call('/purge', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-session-complete-delete': '1' },
                body: JSON.stringify({ sessionId: request.sessionId }),
              })
            } catch (error) {
              setBusy(false)
              setFailure(describeFailure(getText(), error))
              return
            }
            // A partial delete is not success. The Host reports both records that
            // survived on disk and targets whose removal threw; either kind means
            // something the user asked to be gone is still there.
            if (outcome?.ok === false) {
              const survived = Array.isArray(outcome?.survivors) ? outcome.survivors.length : 0
              const failed = Array.isArray(outcome?.failures) ? outcome.failures.length : 0
              setBusy(false)
              setPhase('partial')
              setFailure(t('partial', { count: Math.max(survived + failed, 1) }))
              return
            }
            // The delete already happened; a list that will not refresh is a
            // separate problem, not a failed delete. It stays in the `done` phase so
            // the title does not read "failed" over a Session that is already gone.
            try {
              await refresh()
            } catch {
              setBusy(false)
              setPhase('done')
              setFailure(t('refreshFailed'))
              return
            }
            // A Session the user had open keeps its in-memory copy until the app
            // restarts. That is a successful delete with a caveat, not a failure:
            // report it in the "done" phase so the title does not read "failed".
            if (Array.isArray(outcome?.detachedResident) && outcome.detachedResident.length > 0) {
              setBusy(false)
              setPhase('done')
              setFailure(t('resident'))
              return
            }
            close()
          },
        })
      }

      return { manager, Overlay }
    }

    return {
      name: 'dsh-session-complete-delete',
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.dataset.dshSessionPurge = 'true'
          style.textContent = CSS
          document.head.append(style)
          return () => style.remove()
        }, 'session-complete-delete: styles')

        ctx.effect(
          () => ctx.locale.register('sessionPurge', DICTS),
          'session-complete-delete: dictionaries',
        )

        const { manager, Overlay } = createOverlay(
          () => ctx.locale.bind('sessionPurge'),
          // The Session list lives in the `sessions` Client service; refreshing it
          // re-reads the Host catalog, so the purged row disappears immediately.
          async () => {
            const sessions = ctx.get('sessions')
            if (typeof sessions?.refresh !== 'function') return
            await sessions.refresh()
          },
        )

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay', id: 'session-complete-delete.confirm',
        }, Overlay))

        ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: 'session-complete-delete',
          order: 900,
          locale: 'sessionPurge',
        }, (props) => h(MenuRow, { ...props, t: ctx.locale.bind('sessionPurge'), overlay: manager })))
      },
    }
  },
})
