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

import { spawn as spawnProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { readdir, rm, rmdir, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { nodeExecutable, planRestart, RESTART_HELPER } from './restart.js'

/** Prefix of every route this bundle owns. */
const ROUTE_PREFIX = '/session-complete-delete'

/** Header a mutating request must send, so a cross-site form cannot reach it. */
const CSRF_HEADER = 'x-session-complete-delete'

/** This process's identity. A restarted host gets a new one, which is how the page knows it is back. */
const BOOT_ID = randomUUID()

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
    if (size > limit) {
      // Drop the connection instead of leaving unread bytes queued: on a keep-alive
      // socket those would be parsed as the start of the next request.
      req.destroy()
      throw new PurgeError('bad-request', 'request body too large')
    }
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
 * Whether a peer address belongs to this machine.
 *
 * The custom header only stops a cross-site form; a script or curl on the same
 * network can send it too. The route is registered directly on the web server, so
 * it bypasses the connection layer's own admission checks — when the server is
 * configured to listen beyond loopback, the peer address is the only thing left
 * distinguishing "the person at this machine" from "anyone who reached the port".
 * @param address - `req.socket.remoteAddress`.
 * @returns true for 127.0.0.0/8 and ::1.
 */
function isLoopbackPeer(address) {
  if (typeof address !== 'string' || address.length === 0) return false
  // A v4 listener reached over v6 shows up as ::ffff:127.0.0.1.
  const plain = address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address
  return plain === '::1' || plain.startsWith('127.')
}

/**
 * Answer one request with JSON.
 * @param res - the response to own.
 * @param status - HTTP status.
 * @param payload - JSON-serializable body.
 */
function sendJson(res, status, payload) {
  // A peer that is already gone cannot take a reply. Writing to a destroyed socket
  // throws out of the async handler, so the check has to happen here.
  if (res.writableEnded === true || res.destroyed === true) return
  const body = JSON.stringify(payload)
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  } catch {
    // The connection died between the check and the write; nothing useful is left to do.
  }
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
   * @returns `removed` directories, plus `refused` when the path failed the shape
   *   guard. A refused path is a real failure the caller must report, not the same
   *   thing as a Session that was never written to disk.
   */
  /**
   * Resolve a backend-reported location to the directory this plugin may remove.
   *
   * Fail closed on the only layout it claims to understand:
   * `<sessionsRoot>/<projectKey>/<sessionKey>/<file>`. Every segment is checked, so a
   * changed backend layout degrades to "leave it alone" instead of deleting an
   * arbitrary directory. `dirname` already normalizes away `.`/`..`, so the checks
   * are about shape, not traversal.
   * @param location - the backend's reported artifact path.
   * @returns the session directory and its project directory, or null when the path
   *   does not have the accepted shape.
   */
  function artifactDirectories(location) {
    if (typeof location !== 'string' || !isAbsolute(location)) return null
    const directory = dirname(resolve(location))
    const project = dirname(directory)
    const sessionsRoot = dirname(project)
    if (basename(sessionsRoot) !== 'sessions') return null
    if (basename(project) === '' || basename(project) === 'sessions') return null
    if (!SESSION_ID_PATTERN.test(basename(directory))) return null
    if (!resolve(directory).startsWith(resolve(sessionsRoot) + sep)) return null
    return { directory, project }
  }

  /**
   * Whether a location passes the shape guard. The purge checks this before it
   * touches workspace accounting, so a refused path is skipped entirely rather
   * than detached-then-failed.
   * @param location - the backend's reported artifact path.
   * @returns true when the path has the accepted shape.
   */
  function acceptsArtifact(location) {
    return artifactDirectories(location) !== null
  }

  /**
   * Remove one Session's artifact directory, then its project directory when that
   * became empty.
   * @param location - the backend's reported artifact path.
   * @returns the directories that were actually removed.
   */
  async function removeArtifacts(location) {
    const removed = []
    const shaped = artifactDirectories(location)
    if (shaped === null) return removed
    const { directory, project } = shaped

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
    // A running descendant is in the same position as a running parent: its log
    // would be pulled out from under live work. This path removes directories
    // directly, so the archive admission hook never sees it.
    if (description.descendantsRunning.length > 0) {
      throw new PurgeError('descendant-running', `session "${sessionId}" has a subagent session still running`)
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

    // The write lease is cross-process. Removing a directory while another process
    // still holds it leaves that writer appending to an unlinked inode: nothing
    // errors, and the Session silently keeps working against a file that is gone.
    // Take the lease for every target we do not already own; refuse when we cannot.
    for (const entry of description.targets) {
      if (entry.attached) continue
      try {
        const handle = await ctx.sessionPersistence.open(entry.sessionId, 'write')
        await handle.close()
      } catch (error) {
        // A Session that left the disk between planning and now is not a busy one;
        // removeArtifacts will simply find nothing.
        if (error?.name === 'SessionPersistenceNotFoundError') continue
        throw new PurgeError('session-busy', `session "${entry.sessionId}" is held by another writer`)
      }
    }

    // Each target is independent: one failing removal must not abort the rest and
    // leave the caller without a report. Failures are collected and returned so the
    // dialog can say "partly done" instead of silently closing as a success.
    const failures = []
    for (const entry of description.targets) {
      // Refuse the path before touching anything. Detaching first and failing the
      // removal afterwards would leave exactly the shape this plugin promises not
      // to produce: gone from the list, still on disk.
      if (!acceptsArtifact(entry.path)) {
        failures.push({ sessionId: entry.sessionId, message: 'artifact path refused by the safety guard' })
        ctx.logger?.warn?.(`session-complete-delete: "${entry.sessionId}" refused: artifact path has an unexpected shape`)
        continue
      }
      try {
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
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failures.push({ sessionId: entry.sessionId, message })
        ctx.logger?.warn?.(`session-complete-delete: "${entry.sessionId}" was not removed: ${message}`)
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
    const vanished = removedSessions.filter(id => !survivors.includes(id))

    // A purged cold Session emits nothing of its own, so connected pages need
    // this notice to drop the row without waiting for a reconnect. Only a Session
    // that really left the disk gets one: announcing a removal that did not happen
    // would drop a sidebar row whose log is still there.
    for (const id of vanished) {
      try {
        ctx.emit('api-session/removed', id)
      } catch (error) {
        ctx.logger?.warn?.(`session-complete-delete: removal notice for "${id}" failed: ${String(error)}`)
      }
    }

    // A resident Session whose Agent still holds the write handle can recreate its
    // artifact on the next append. Sweep once more after the removal notices so a
    // resurrection cannot quietly undo the delete; what remains listed afterwards
    // is reported honestly rather than hidden.
    const resurrected = []
    for (const id of vanished) {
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
      // Per-target removal errors, so a partly failed batch is reported instead of
      // being collapsed into a generic failure or hidden behind a success.
      failures,
      ok: survivors.length === 0 && failures.length === 0,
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

  /** Whether a restart has already been accepted by this process. */
  let restarting = false

  /**
   * The host facts that decide how a restart may happen.
   * @returns the plan from ./restart.js.
   */
  function restartPlan() {
    return planRestart({
      profileName: ctx.get('profileContext')?.name,
      electronVersion: process.versions.electron,
      hasExit: typeof ctx.get('appExit') === 'function',
    })
  }

  /**
   * The restart state sent to the page. The launch command itself is not part
   * of it: the page only needs to know whether a restart is possible, how many
   * turns it would interrupt, and where to look when it does not come back.
   * @param plan - the computed plan.
   * @returns a JSON-safe status object.
   */
  function restartInfo(plan) {
    const agents = typeof ctx.agents?.list === 'function' ? ctx.agents.list() : []
    const running = agents.filter(agent => agent?.status === 'running').length
    const info = {
      available: plan.available === true,
      mode: plan.mode,
      reason: plan.reason ?? null,
      running,
      boot: BOOT_ID,
    }
    if (typeof plan.command === 'string') info.command = plan.command
    if (plan.mode === 'self') info.logFile = restartLogFile()
    return info
  }

  /**
   * Where the detached helper records what it did.
   * @returns an absolute log path under the DSH home.
   */
  function restartLogFile() {
    const configured = ctx.get('profileContext')?.home
    const home = typeof configured === 'string' && configured.length > 0
      ? configured
      : typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0
        ? process.env.DSH_HOME
        : join(homedir(), '.dsh')
    return join(home, 'logs', 'session-complete-delete-restart.log')
  }

  /**
   * The port this request was served on.
   * @param req - the incoming request.
   * @returns the port, or null when neither the socket nor the origin names one.
   */
  function restartPort(req) {
    const local = req.socket?.localPort
    if (Number.isInteger(local) && local > 0 && local < 65536) return local
    try {
      const origin = ctx.webServer.getOrigin()
      if (typeof origin === 'string') {
        const url = new URL(origin)
        if (url.port !== '') {
          const port = Number(url.port)
          if (Number.isInteger(port) && port > 0 && port < 65536) return port
        }
        return url.protocol === 'https:' ? 443 : 80
      }
    } catch {
      // No origin to read; the caller reports that the port is unknown.
    }
    return null
  }

  /**
   * The address the helper should probe. It is the local end of this request,
   * so a host bound to a concrete address (including ::1) is probed where it
   * actually listens rather than at a guessed loopback literal.
   * @param req - the incoming request.
   * @returns the probe address.
   */
  function restartProbeHost(req) {
    const raw = req.socket?.localAddress
    if (typeof raw !== 'string' || raw.length === 0) return '127.0.0.1'
    // A dual-stack v4-mapped address is reached over IPv4; probe that form.
    return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw
  }

  /**
   * Ask the launcher for its graceful exit. This is the only supported
   * shutdown seam a profile plugin has; without it the restart is refused
   * rather than replaced with a forceful process.exit().
   */
  function requestExit() {
    const exit = ctx.get('appExit')
    if (typeof exit !== 'function') return
    try {
      exit(0)
    } catch (error) {
      ctx.logger?.warn?.(`session-complete-delete: graceful exit failed: ${String(error)}`)
    }
  }

  /**
   * Whether a restart request came from the page this bundle is served to.
   *
   * The loopback peer check already rejects other machines. This additionally
   * rejects requests a browser marks cross-site, requests carrying proxy
   * forwarding headers, and a Host/Origin pair that does not name a loopback
   * authority: without that, a DNS-rebinding page could reach the local port
   * through a name it controls. A RESTART carries no user data, but it stops
   * the whole harness, so it gets the strictest form of this check.
   * @param req - the incoming request.
   * @returns true when the request may restart the host.
   */
  function trustedRestartRequest(req) {
    if (req.headers['sec-fetch-site'] === 'cross-site') return false
    if (req.headers.forwarded !== undefined
      || req.headers['x-forwarded-for'] !== undefined
      || req.headers['x-real-ip'] !== undefined) return false

    const host = req.headers.host
    if (typeof host !== 'string' || host.length === 0) return false
    let hostname
    try {
      hostname = new URL(`http://${host}`).hostname.toLowerCase()
    } catch {
      return false
    }
    if (!(hostname === 'localhost' || hostname === '::1' || hostname === '[::1]' || hostname.startsWith('127.'))) {
      return false
    }

    const origin = req.headers.origin
    if (typeof origin !== 'string' || origin.length === 0) return false
    try {
      const parsed = new URL(origin)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
      // Compare the authority by host name only: recent Chrome omits the port
      // from a loopback Origin. The custom header still forces a preflight on
      // any cross-origin fetch this bundle never grants.
      return parsed.hostname.toLowerCase() === hostname
    } catch {
      return false
    }
  }

  /**
   * Relaunch a directly started host through the detached helper.
   * @param plan - a usable `self` plan.
   * @param port - the port the replacement must bind, or null.
   * @param host - the address to probe.
   */
  function scheduleSelfRestart(plan, port, host) {
    try {
      const logFile = restartLogFile()
      try {
        mkdirSync(dirname(logFile), { recursive: true })
      } catch {
        // The helper gets the same path on argv; a failure here is reported by
        // the host's own warning below rather than hidden.
      }
      const payload = {
        file: plan.launch.file,
        args: plan.launch.args,
        cwd: plan.launch.cwd,
        viaShell: plan.launch.viaShell === true,
        port,
        host,
        logFile,
      }
      const payloadPath = join(tmpdir(), `dsh-session-complete-delete-restart-${String(process.pid)}-${String(Date.now())}.json`)
      writeFileSync(payloadPath, JSON.stringify(payload), { mode: 0o600 })
      const child = spawnProcess(nodeExecutable(), [RESTART_HELPER, payloadPath, logFile], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
        windowsHide: true,
      })
      let failed = false
      child.once('error', (error) => {
        failed = true
        restarting = false
        ctx.logger?.warn?.(`session-complete-delete: could not start the restart helper: ${String(error)}`)
      })
      child.unref()
      // Leave the helper enough time to be running before the graceful exit
      // closes this process. It waits for the port itself, so the order is safe.
      setTimeout(() => { if (!failed) requestExit() }, 800)
    } catch (error) {
      restarting = false
      ctx.logger?.warn?.(`session-complete-delete: could not schedule the restart: ${String(error)}`)
    }
  }

  /**
   * Ask systemd to restart the unit that owns this process.
   * @param plan - a usable `systemd` plan.
   */
  function scheduleSystemdRestart(plan) {
    if (typeof plan.unit !== 'string' || !/^[A-Za-z0-9:_.@\\-]+\.service$/u.test(plan.unit)) {
      restarting = false
      ctx.logger?.warn?.('session-complete-delete: refused an unexpected systemd unit name')
      return
    }
    try {
      const args = [...(plan.scope === 'user' ? ['--user'] : []), '--no-block', 'restart', plan.unit]
      const child = spawnProcess('systemctl', args, {
        detached: true,
        stdio: 'ignore',
        env: process.env,
        windowsHide: true,
      })
      let failed = false
      let exitCode = null
      child.once('error', (error) => {
        failed = true
        restarting = false
        ctx.logger?.warn?.(`session-complete-delete: systemctl restart failed to start: ${String(error)}`)
      })
      child.once('exit', (code) => {
        exitCode = code
        if (code === 0) {
          // The job is queued. Ask for the graceful exit as well in case the
          // stop half of that job has not reached this process yet.
          setTimeout(() => { requestExit() }, 300)
        } else {
          restarting = false
          ctx.logger?.warn?.(`session-complete-delete: systemctl restart exited with code ${String(code)}`)
        }
      })
      child.unref()
      // `--no-block` should return as soon as the job is queued. A systemctl
      // that never answered has not confirmed the request; do not stop the
      // service on an unconfirmed restart (permission or unit errors answer
      // with a non-zero exit, which is handled above).
      setTimeout(() => {
        if (!failed && exitCode === null) {
          restarting = false
          ctx.logger?.warn?.('session-complete-delete: systemctl restart did not settle; not exiting')
        }
      }, 5000)
    } catch (error) {
      restarting = false
      ctx.logger?.warn?.(`session-complete-delete: could not ask systemd to restart: ${String(error)}`)
    }
  }

  /**
   * Answer one purge data-plane request.
   * @param req - the incoming request.
   * @param res - the response to own.
   */
  async function handle(req, res) {
    try {
      // Refuse anything that did not come from this machine before doing any work.
      if (!isLoopbackPeer(req.socket?.remoteAddress)) {
        // A distinct code: "refresh the page and retry" is useless advice for a
        // peer that is on another machine by definition.
        sendJson(res, 403, { ok: false, code: 'remote-forbidden', message: 'loopback clients only' })
        return
      }

      const url = new URL(req.url ?? ROUTE_PREFIX, 'http://127.0.0.1')
      const action = url.pathname.slice(ROUTE_PREFIX.length + 1)

      // The page polls this while a restart is in flight and only accepts a
      // different boot id. The old host can answer once or twice before it
      // exits, so "the port answered" is not evidence that the replacement is
      // already serving.
      if (action === 'ping' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, value: { boot: BOOT_ID } })
        return
      }

      if (action === 'restart') {
        if (req.method === 'GET') {
          sendJson(res, 200, { ok: true, value: restartInfo(restartPlan()) })
          return
        }
        if (req.method === 'POST') {
          if (req.headers[CSRF_HEADER] !== '1') {
            sendJson(res, 403, { ok: false, code: 'restart-forbidden', message: 'missing request header' })
            return
          }
          if (!trustedRestartRequest(req)) {
            sendJson(res, 403, { ok: false, code: 'restart-forbidden', message: 'restart is limited to same-origin loopback requests' })
            return
          }
          // Drain a body, if one was sent, so the next request on this
          // keep-alive connection is not parsed as a new request line.
          await readJsonBody(req)
          if (restarting) {
            sendJson(res, 409, { ok: false, code: 'restart-busy', message: 'a restart is already scheduled' })
            return
          }
          const plan = restartPlan()
          if (!plan.available) {
            sendJson(res, 409, {
              ok: false,
              code: 'restart-unavailable',
              reason: plan.reason ?? null,
              message: 'this host cannot be restarted from here',
            })
            return
          }
          const port = plan.mode === 'self' ? restartPort(req) : null
          if (plan.mode === 'self' && port === null) {
            sendJson(res, 409, {
              ok: false,
              code: 'restart-unavailable',
              reason: 'no-port',
              message: 'the listening port could not be determined',
            })
            return
          }
          const host = plan.mode === 'self' ? restartProbeHost(req) : null
          restarting = true
          const info = restartInfo(plan)
          sendJson(res, 202, {
            ok: true,
            value: { scheduled: true, boot: BOOT_ID, mode: plan.mode, running: info.running },
          })
          // Give the 202 a moment to leave the socket before this process is
          // asked to exit. The replacement runs independently of the page.
          setTimeout(() => {
            if (plan.mode === 'systemd') scheduleSystemdRestart(plan)
            else scheduleSelfRestart(plan, port, host)
          }, 150)
          return
        }
      }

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
          : code === 'forbidden' || code === 'remote-forbidden' ? 403
            : code === 'session-running' || code === 'session-busy' || code === 'session-live' || code === 'descendant-running' ? 409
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

  // `auth: 'required'` hands admission to DSH's own route policy (0.2.3+):
  // an unauthenticated request never reaches this handler. The loopback and
  // custom-header checks below stay as defence in depth, so a remote-but-
  // authenticated peer still cannot delete from another machine.
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle, auth: 'required' }),
    'session-complete-delete: purge data plane',
  )
}
