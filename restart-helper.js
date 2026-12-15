#!/usr/bin/env node
/**
 * Detached replacement starter for a directly launched DSH.
 *
 * The host spawns this file with a JSON payload and then asks the launcher for
 * its graceful exit. This process outlives that exit, waits for the listening
 * port to be released, starts the exact same DSH command, and only reports
 * success after the port has answered continuously for a settling window: DSH
 * mounts the whole tree before an activation audit can refuse it, so a single
 * answering connection can be a host that is about to die.
 *
 * It is intentionally standalone: no Cordis context, no DSH packages, only
 * Node built-ins. Every outcome is appended to the log named on the command
 * line, because the process that could have logged it is the one being
 * replaced.
 *
 * Usage: node restart-helper.js <payload.json> <log-file>
 */

import { spawn } from 'node:child_process'
import { closeSync, openSync, readFileSync, unlinkSync, appendFileSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const payloadPath = process.argv[2]
const fallbackLog = process.argv[3]

/**
 * Append one diagnostic line.
 * @param line - the message.
 */
function note(line) {
  const stamp = new Date().toISOString()
  const fallback = join(tmpdir(), 'dsh-session-complete-delete-restart.log')
  for (const file of [payload?.logFile, fallbackLog, fallback].filter(path => typeof path === 'string' && path.length > 0)) {
    try {
      appendFileSync(file, `[session-complete-delete ${stamp}] ${line}\n`)
      return
    } catch {
      // Try the other log destination; a diagnostic that itself fails to write
      // must not take the restart with it.
    }
  }
}

/** @param milliseconds - time to wait. @returns a promise that resolves after it. */
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))

let payload = null
try {
  payload = JSON.parse(readFileSync(payloadPath, 'utf8'))
  try { unlinkSync(payloadPath) } catch { /* the payload is not worth failing over */ }
} catch (error) {
  note(`could not read the payload: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

if (payload === null || typeof payload !== 'object'
  || typeof payload.file !== 'string'
  || !Array.isArray(payload.args)
  || typeof payload.cwd !== 'string') {
  note('the payload is missing its launch fields')
  process.exit(1)
}

/**
 * Whether something accepts a connection at the host and port.
 * @param host - the address DSH listens on.
 * @param port - the listening port.
 * @returns true when a connection succeeds within half a second.
 */
function listening(host, port) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    const socket = connect({ host, port })
    socket.setTimeout(500, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

/**
 * Start the replacement and watch its port.
 */
async function main() {
  const port = Number.isInteger(payload.port) && payload.port > 0 && payload.port < 65536 ? payload.port : null
  const host = typeof payload.host === 'string' && payload.host.length > 0 ? payload.host : '127.0.0.1'
  note(`helper up (pid ${process.pid}) for ${host}:${port ?? 'unknown'}`)

  if (port !== null) {
    const until = Date.now() + 30_000
    while (Date.now() < until && await listening(host, port)) await sleep(250)
    if (await listening(host, port)) note(`port ${port} was still in use after 30s; starting anyway`)
    // A released socket can remain in TIME_WAIT for a moment on Windows.
    await sleep(300)
    note(`port ${port} is free; starting the replacement`)
  } else {
    await sleep(1500)
  }

  let child
  let out
  try {
    // The host normally creates the log directory, but a read-only home must
    // not turn into a restart that never starts. Fall back to the temp dir.
    for (const candidate of [payload.logFile, fallbackLog, join(tmpdir(), 'dsh-session-complete-delete-restart.log')]) {
      if (typeof candidate !== 'string' || candidate.length === 0) continue
      try { out = openSync(candidate, 'a'); break } catch { /* try the next destination */ }
    }
    child = spawn(payload.file, payload.args, {
      cwd: payload.cwd,
      detached: true,
      stdio: ['ignore', out ?? 'ignore', out ?? 'ignore'],
      env: process.env,
      shell: payload.viaShell === true,
      windowsHide: true,
    })
  } catch (error) {
    note(`could not start the replacement: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  } finally {
    if (out !== undefined) {
      try { closeSync(out) } catch { /* the child owns its copy now */ }
    }
  }

  let exited = null
  let startFailed = false
  child.once('error', (error) => {
    startFailed = true
    note(`could not start the replacement: ${error instanceof Error ? error.message : String(error)}`)
  })
  child.once('exit', (code) => { exited = code === null ? -1 : code })
  child.unref()

  if (port === null) {
    // No port means no way to tell whether the replacement came up. Give it
    // the same outliving window the fixed-delay path used before and leave the
    // verdict to the log the new host writes itself.
    await sleep(3000)
    return
  }

  const settled = 8_000
  const upBy = Date.now() + 45_000 + settled
  const hardBy = Date.now() + 240_000
  let steadySince = null
  let announcedWait = false
  while (true) {
    if (startFailed) break
    if (await listening(host, port)) {
      if (steadySince === null) steadySince = Date.now()
      else if (Date.now() - steadySince >= settled) {
        note(`the replacement is serving ${host}:${port}`)
        return
      }
    } else {
      steadySince = null
      if (exited !== null) break
      const now = Date.now()
      if (now >= hardBy) break
      if (now >= upBy && !announcedWait) {
        announcedWait = true
        note(`the replacement is still starting; waiting up to ${Math.round((hardBy - now) / 1000)}s more rather than taking its port`)
      }
    }
    await sleep(500)
  }
  note(`the replacement never came up${exited === null ? ' (it is still running)' : ` (it exited with code ${exited})`}; see the output lines above`)
}

process.on('uncaughtException', (error) => {
  note(`helper crashed: ${error instanceof Error && error.stack !== undefined ? error.stack : String(error)}`)
  process.exit(1)
})
process.on('unhandledRejection', (error) => {
  note(`helper rejection: ${error instanceof Error && error.stack !== undefined ? error.stack : String(error)}`)
  process.exit(1)
})

await main()
