/**
 * Host half of the session-complete-delete bundle.
 *
 * Deleting a Session has to remove every durable trace of it, not just hide the
 * row. DSH keeps one Session in four places, so a purge covers all four:
 *
 *   1. the JSONL artifact under `<DSH_HOME>/sessions/<project>/<id>/` — the log
 *      itself, its generation siblings, and the write lease beside them;
 *   2. the projection-cache checkpoint in the `session_projcache` domain, whose
 *      per-record file would otherwise keep feeding cached titles and list
 *      metadata back to the sidebar;
 *   3. the workspace registry accounting — the owning Workspace's `sessionIds`
 *      slot plus the registry-global archive and pin sets;
 *   4. the full-text search index, which needs no explicit help: the SQLite
 *      backend reconciles itself against `sessionPersistence.list()` on every
 *      query and drops rows whose Session is gone.
 *
 * A Session's subagent children go with it: their logs, search rows and cache
 * records are part of the same content.
 *
 * What blocks a purge is a Session being *busy*, not a Session being *open*. DSH
 * keeps every Session the user has looked at resident in memory, holding the
 * backend's write claim until the process exits, so treating "resident" as "in
 * use" would refuse almost everything a user would want to delete. The only
 * refusal here is a Session whose Agent is inside a turn — deleting then would
 * pull the log out from under live work. A resident but idle Session is deleted
 * normally; its in-memory copy lingers until the app restarts and the reply says
 * so.
 *
 * Transport is one loopback prefix route rather than a generated Remote
 * namespace: the browser half needs exactly "describe" and "purge", and an
 * ordinary route keeps the whole contract in this file. The route exists only on
 * the loopback listener DSH binds, and a mutating request must carry a custom
 * header, which a cross-site form cannot send without a preflight the route
 * never grants.
 *
 * @module dsh-session-complete-delete
 */

import { readdir, rm, rmdir, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve } from 'node:path'

/** Prefix of every route this bundle owns. */
const ROUTE_PREFIX = '/session-complete-delete'

/** Header a mutating request must send, so a cross-site form cannot reach it. */
const CSRF_HEADER = 'x-session-complete-delete'

/** The projection-cache domain whose records outlive the log they describe. */
const PROJECTION_DOMAIN = 'session_projcache'
const PROJECTION_TABLE = 'sessions'

/**
 * Session ids are branded strings the harness never validates, so this file
 * validates them itself before one becomes a path segment or a service
 * argument. No separators and no `..` can survive this shape.
 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/

/** Services this plugin cannot work without; the Loader waits for each. */
export const inject = ['sessions', 'sessionPersistence', 'workspaceRegistry', 'webServer', 'agents']

/** A caller-visible failure with a stable code the browser half translates. */
class PurgeError extends Error {
  /**
   * @param code - stable machine code reported to the client.
   * @param message - English diagnostic for logs.
   */
  constructor(code, message) {
    super(message)
    this.name = 'PurgeError'
    this.code = code
  }
}

/**
 * Reject any value that is not a plausible Session id.
 * @param raw - the caller-supplied value.
 * @returns the id as a plain string.
 * @throws {PurgeError} with `bad-session-id`.
 */
function requireSessionId(raw) {
  if (typeof raw !== 'string' || !SESSION_ID_PATTERN.test(raw)) {
    throw new PurgeError('bad-session-id', 'a Session id is required')
  }
  return raw
}

/**
 * Read one request body as JSON, bounded so a bad peer cannot buffer forever.
 * @param req - the incoming request.
 * @param limit - maximum accepted body size in bytes.
 * @returns the parsed body, or an empty object for an empty body.
 */
async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new PurgeError('bad-request', 'request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    throw new PurgeError('bad-request', 'request body is not JSON')
  }
}

/**
 * Answer one request with JSON.
 * @param res - the response to own.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Mount the purge data plane.
 * @param ctx - the bundle's context, with every injected service available.
 */
export function apply(ctx) {
  /**
   * Remove one Session's artifact directory, then its project directory when
   * that became empty. The path comes from the persistence backend's own
   * snapshot, and is accepted only in the documented
   * `<root>/sessions/<projectKey>/<sessionKey>` shape, so a malformed location
   * can never reach the sessions root or anything above it.
   * @param location - the backend's reported artifact path.
   * @returns the directories that were actually removed.
   */
  async function removeArtifacts(location) {
    const removed = []
    if (typeof location !== 'string' || !isAbsolute(location)) return removed
    const directory = dirname(resolve(location))
    const project = dirname(directory)
    const root = dirname(project)
    // Three levels of nesting, each a named segment: root/sessions/project/id.
    if (basename(project) === 'sessions' || basename(project) === '' || basename(root) === '') return removed
    if (basename(directory) === '' || basename(directory) === '.' || basename(directory) === '..') return removed

    try {
      await stat(directory)
    } catch {
      return removed
    }
    await rm(directory, { recursive: true, force: true })
    removed.push(directory)

    try {
      if ((await readdir(project)).length === 0) {
        await rmdir(project)
        removed.push(project)
      }
    } catch {
      // A busy or already-removed project directory is not a purge failure.
    }
    return removed
  }

  /**
   * Collect the Session, its subagent descendants, the facts the UI shows before
   * the user confirms, and whether the Session can be deleted right now.
   *
   * Three questions have to stay apart, because DSH keeps a Session resident from
   * the moment the user opens it and the writer stays claimed until the app
   * restarts:
   *
   *   - `attached` — the process holds a Session object for it. This alone says
   *     nothing about whether it is busy: every Session the user has looked at
   *     during this run is attached.
   *   - `running` — an Agent is inside a turn. Deleting now would pull the log out
   *     from under live work, so this is a real refusal.
   *   - `writerHeld` — another party holds the write ownership. In this process
   *     that means the resident Session above.
   *
   * A resident but idle Session therefore stays deletable: its log is complete and
   * durable, nothing is writing, and the sidebar drops the row on the removal
   * notice. The in-memory copy that the App still holds becomes detached from the
   * disk; that is the documented cost of deleting a Session you already opened,
   * and it disappears on the next restart.
   *
   * @param sessionId - the Session the menu row belongs to.
   * @returns the plan.
   * @throws {PurgeError} `not-found` when nothing on this computer matches.
   */
  async function plan(sessionId) {
    const attachedSession = ctx.sessions.get(sessionId)
    const attached = attachedSession !== undefined
    const agent = ctx.agents?.get?.(sessionId)
    const running = agent !== undefined && agent.status === 'running'

    const snapshots = await ctx.sessionPersistence.list()
    const byId = new Map(snapshots.map(snapshot => [snapshot.header.id, snapshot]))
    if (!byId.has(sessionId) && !attached) {
      throw new PurgeError('not-found', `session "${sessionId}" is not stored on this computer`)
    }

    const children = new Map()
    for (const snapshot of snapshots) {
      const parent = snapshot.header.parentSession
      if (parent === undefined) continue
      const bucket = children.get(parent)
      if (bucket === undefined) children.set(parent, [snapshot.header.id])
      else bucket.push(snapshot.header.id)
    }

    const targets = []
    const queue = [sessionId]
    const seen = new Set()
    while (queue.length > 0) {
      const id = queue.shift()
      if (seen.has(id)) continue
      seen.add(id)
      targets.push(id)
      for (const child of children.get(id) ?? []) queue.push(child)
    }

    // Only the requested Session's own busy state matters for the confirmation:
    // a subagent descendant that is running is stopped by the archive admission
    // hook and has no turn the user can be looking at.
    const descendantsRunning = targets.slice(1).filter(id => ctx.agents?.get?.(id)?.status === 'running')

    return {
      sessionId,
      attached,
      running,
      descendantsRunning,
      // Kept for the confirmation copy: a Session that cannot be deleted now.
      live: running,
      busyReason: running ? 'running' : null,
      targets: targets.map(id => {
        const snapshot = byId.get(id)
        return {
          sessionId: id,
          path: snapshot?.location?.path ?? null,
          cwd: snapshot?.header.cwd ?? null,
          sizeBytes: snapshot?.sizeBytes ?? null,
          attached: ctx.sessions.get(id) !== undefined,
        }
      }),
      descendants: targets.slice(1),
      workspaces: ctx.workspaceRegistry.list()
        .filter(workspace => workspace.sessionIds.includes(sessionId))
        .map(workspace => ({ id: workspace.id, title: workspace.title })),
    }
  }

  /**
   * Drop one Session's projection-cache record through the domain that owns it,
   * so the record file disappears and its listeners see the deletion.
   * @param sessionId - the Session whose cached projections must go.
   */
  async function dropProjectionRecord(sessionId) {
    const domain = ctx.get('storageDomain')?.get(PROJECTION_DOMAIN)
    if (domain === undefined) return
    try {
      await domain.table(PROJECTION_TABLE).delete(sessionId)
    } catch (error) {
      ctx.logger?.warn?.(`session-complete-delete: projection cache for "${sessionId}" not dropped: ${String(error)}`)
    }
  }

  /**
   * Purge one Session and its subagent descendants.
   * @param sessionId - the Session to delete.
   * @returns the executed plan plus what each step actually removed.
   * @throws {PurgeError} `session-running` while the Session's Agent is inside a turn.
   */
  async function purge(sessionId) {
    const description = await plan(sessionId)
    // Only live work is fatal. A Session the process merely keeps resident (the
    // user opened it earlier in this run) holds a finished, durable log.
    if (description.running) {
      throw new PurgeError('session-running', `session "${sessionId}" is in the middle of a turn`)
    }

    const removedSessions = []
    const removedDirectories = []
    const detachedResident = []

    // A resident Session keeps the backend's write owner, and only the Agent
    // handle that created it may release that claim. Its log is idle and already
    // durable, so draining buffered events is the whole safety step needed before
    // the artifact goes away.
    for (const entry of description.targets) {
      if (!entry.attached) continue
      detachedResident.push(entry.sessionId)
    }
    if (detachedResident.length > 0) {
      try {
        await ctx.sessionPersistence.flush()
      } catch (error) {
        ctx.logger?.warn?.(`session-complete-delete: pre-delete flush failed: ${String(error)}`)
      }
    }

    for (const entry of description.targets) {
      // Registry accounting first: a failure here still leaves a listed Session
      // whose log the next attempt can remove, never a ghost with no log.
      try {
        await ctx.workspaceRegistry.unarchiveSession(entry.sessionId)
      } catch (error) {
        ctx.logger?.warn?.(`session-complete-delete: unarchive "${entry.sessionId}" failed: ${String(error)}`)
      }
      try {
        await ctx.workspaceRegistry.unpinSession(entry.sessionId)
      } catch (error) {
        ctx.logger?.warn?.(`session-complete-delete: unpin "${entry.sessionId}" failed: ${String(error)}`)
      }
      for (const workspace of ctx.workspaceRegistry.list()) {
        if (!workspace.sessionIds.includes(entry.sessionId)) continue
        try {
          await workspace.detachSession(entry.sessionId)
        } catch (error) {
          ctx.logger?.warn?.(`session-complete-delete: detach "${entry.sessionId}" from "${workspace.id}" failed: ${String(error)}`)
        }
      }

      removedDirectories.push(...await removeArtifacts(entry.path))
      await dropProjectionRecord(entry.sessionId)
      removedSessions.push(entry.sessionId)
    }

    // A purged cold Session emits nothing of its own, so connected pages need
    // this notice to drop the row without waiting for a reconnect.
    for (const id of removedSessions) {
      try {
        ctx.emit('api-session/removed', id)
      } catch (error) {
        ctx.logger?.warn?.(`session-complete-delete: removal notice for "${id}" failed: ${String(error)}`)
      }
    }

    // Verify against the backend instead of assuming the unlink was all of it.
    let stored = []
    try {
      stored = (await ctx.sessionPersistence.list()).map(snapshot => snapshot.header.id)
    } catch {
      stored = []
    }
    const survivors = removedSessions.filter(id => stored.includes(id))

    // A resident Session whose Agent still holds the write handle can recreate its
    // artifact on the next append. Sweep once more after the removal notices so a
    // resurrection cannot quietly undo the delete; what remains listed afterwards
    // is reported honestly rather than hidden.
    const resurrected = []
    for (const id of removedSessions) {
      const snapshot = await ctx.sessionPersistence.stat(id).catch(() => undefined)
      if (snapshot === undefined) continue
      resurrected.push(id)
      await removeArtifacts(snapshot.location?.path)
    }

    return {
      sessionId,
      removedSessions,
      removedDirectories,
      // Named so the dialog can tell the user the resident copy lingers in memory
      // until the app restarts; the disk record itself is gone either way.
      detachedResident,
      resurrected,
      survivors,
      ok: survivors.length === 0,
    }
  }

  /**
   * Diagnostic view of why a Session is or is not deletable right now.
   * @param sessionId - the Session to inspect.
   * @returns the facts the purge decision rests on.
   */
  async function diagnose(sessionId) {
    const agent = ctx.agents?.get?.(sessionId)
    const attached = ctx.sessions.get(sessionId) !== undefined
    let writeFree = true
    let writeError = null
    let stored = false
    try {
      stored = (await ctx.sessionPersistence.stat(sessionId)) !== undefined
    } catch (error) {
      writeError = `stat: ${error?.name ?? String(error)}`
    }
    if (stored) {
      try {
        const handle = await ctx.sessionPersistence.open(sessionId, 'write')
        await handle.close()
      } catch (error) {
        writeFree = error?.name === 'SessionPersistenceNotFoundError'
        writeError = error?.name ?? String(error)
      }
    }
    return {
      sessionId,
      attached,
      agentLive: agent !== undefined,
      status: agent?.status ?? null,
      stored,
      writeFree,
      writeError,
      turn: attached ? ctx.agents.turnBoundaryOf(ctx.sessions.get(sessionId)) : null,
    }
  }

  /** Serialize purges so two requests cannot interleave removals. */
  let tail = Promise.resolve()
  /**
   * Run one purge after every previously accepted purge settled.
   * @param sessionId - the Session to delete.
   * @returns the purge result.
   */
  function enqueue(sessionId) {
    const run = tail.then(() => purge(sessionId))
    tail = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Answer one purge data-plane request.
   * @param req - the incoming request.
   * @param res - the response to own.
   */
  async function handle(req, res) {
    try {
      const url = new URL(req.url ?? ROUTE_PREFIX, 'http://127.0.0.1')
      const action = url.pathname.slice(ROUTE_PREFIX.length + 1)

      if (action === 'describe' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, value: await plan(requireSessionId(url.searchParams.get('sessionId'))) })
        return
      }

      if (action === 'diagnose' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, value: await diagnose(requireSessionId(url.searchParams.get('sessionId'))) })
        return
      }

      if (action === 'purge' && req.method === 'POST') {
        if (req.headers[CSRF_HEADER] !== '1') {
          sendJson(res, 403, { ok: false, code: 'forbidden', message: 'missing request header' })
          return
        }
        const body = await readJsonBody(req)
        sendJson(res, 200, { ok: true, value: await enqueue(requireSessionId(body.sessionId)) })
        return
      }

      sendJson(res, 404, { ok: false, code: 'not-found', message: 'unknown purge endpoint' })
    } catch (error) {
      const code = error instanceof PurgeError ? error.code : 'internal'
      const status = code === 'bad-request' || code === 'bad-session-id' ? 400
        : code === 'not-found' ? 404
          : code === 'forbidden' ? 403
            : code === 'session-running' || code === 'session-busy' || code === 'session-live' ? 409
              : 500
      const message = error instanceof Error ? error.message : String(error)
      if (status >= 500) ctx.logger?.warn?.(`session-complete-delete: ${message}`)
      // Surface the real diagnostic for unmapped failures: a masked
      // "service unavailable" costs the user a round trip and tells the
      // developer nothing.
      sendJson(res, status, {
        ok: false,
        code,
        message,
        ...(status >= 500 ? { detail: message } : {}),
      })
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle }),
    'session-complete-delete: purge data plane',
  )
}
