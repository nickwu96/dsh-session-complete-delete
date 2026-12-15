/**
 * Restart planning for the session-complete-delete bundle.
 *
 * DSH has no "restart the host" API: a plugin can ask the launcher for a
 * graceful exit through `appExit`, and the replacement has to come from
 * somewhere else. This module decides which route a given host takes:
 *
 *   - a systemd unit: ask systemd to restart the unit. The unit owns the
 *     process lifecycle, and `systemctl restart` stops the service with the
 *     same SIGTERM DSH already handles gracefully before starting it again;
 *   - a directly launched profile: the plugin spawns a detached helper that
 *     waits for the listening port to be released, re-runs the exact command
 *     with the same cwd/environment, and verifies the port comes back;
 *   - DSH Desktop (Electron): the app shell owns the host process and a plugin
 *     cannot relaunch it. Report that instead of guessing;
 *   - a container: the helper would die with the container, so the container
 *     (or its orchestrator) owns the restart.
 *
 * Every decision here takes its inputs as arguments, so the planning can be
 * unit-tested without spawning a real process or reading the real /proc.
 * @module dsh-session-complete-delete/restart
 */

import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** The detached helper this bundle runs when it has to relaunch DSH itself. */
export const RESTART_HELPER = fileURLToPath(new URL('./restart-helper.js', import.meta.url))

/**
 * Read the comm name of one process.
 * @param pid - the process id.
 * @returns the comm name, or null where procfs is unavailable.
 */
export function readProcessComm(pid) {
  try {
    return readFileSync(`/proc/${String(pid)}/comm`, 'utf8').trim()
  } catch {
    return null
  }
}

/**
 * Read this process's cgroup memberships.
 * @returns the cgroup file's text, or an empty string where procfs is unavailable.
 */
export function readOwnCgroup() {
  try {
    return readFileSync('/proc/self/cgroup', 'utf8')
  } catch {
    return ''
  }
}

/**
 * Whether systemd owns this process.
 *
 * Two signals are required. `INVOCATION_ID` and `JOURNAL_STREAM` are inherited
 * by every descendant of a unit, which on Linux includes an ordinary terminal
 * inside a user session and a CI runner. The parent test is what tells being
 * the unit's own process apart from merely descending from one. A per-user
 * unit's process is forked by that user's manager, so its parent is `systemd`
 * rather than PID 1; both manager instances share that comm name.
 * @param options - environment, parent pid, and a comm reader for tests.
 * @returns true when systemd is the supervisor that started this process.
 */
export function systemdOwned({ env = process.env, ppid = process.ppid, readComm = readProcessComm } = {}) {
  const marked = (env.INVOCATION_ID ?? '') !== '' || (env.JOURNAL_STREAM ?? '') !== ''
  if (!marked) return false
  if (ppid === 1) return true
  return readComm(ppid) === 'systemd'
}

/**
 * Extract the service unit that should be restarted from a cgroup file.
 *
 * The process's own unit is the last path segment, and only a `.service`
 * segment is safe to hand to `systemctl restart`: a `.scope` can cover many
 * unrelated processes, and the `user@<uid>.service` manager unit itself is not
 * the app. A cgroup layout this file does not recognize returns null rather
 * than the manager or a scope.
 * @param cgroup - the text of `/proc/self/cgroup`, or any cgroup-like text.
 * @returns the unit name and whether it is a user-scope unit, or null.
 */
export function parseSystemdUnit(cgroup) {
  if (typeof cgroup !== 'string' || cgroup.length === 0) return null
  for (const line of cgroup.split(/\r?\n/u)) {
    if (line.length === 0) continue
    // cgroup v2 is `0::/path`; v1 is `N:controllers:/path`.
    const marker = line.indexOf('::')
    const path = marker >= 0 ? line.slice(marker + 2) : line.split(':').slice(2).join(':')
    const segments = path.split('/').filter(segment => segment.length > 0)
    const unit = segments.at(-1)
    if (unit === undefined || !unit.endsWith('.service')) continue
    if (!/^[A-Za-z0-9:_.@\\-]+\.service$/u.test(unit)) continue
    // The user manager's own unit is the parent of a user session; it is not
    // the app's unit and restarting it would take the whole session down.
    if (/^user@\d+\.service$/u.test(unit)) continue
    const scope = path.includes('/user@') || path.startsWith('/user.slice/') ? 'user' : 'system'
    return { unit, scope }
  }
  return null
}

/**
 * The container runtime this process is inside, when one can be identified.
 * @param options - environment and file probe for tests.
 * @returns 'kubernetes', 'docker', 'podman', or null.
 */
export function containerKind({ env = process.env, exists = existsSync } = {}) {
  if ((env.KUBERNETES_SERVICE_HOST ?? '') !== '') return 'kubernetes'
  if (exists('/.dockerenv')) return 'docker'
  if (exists('/run/.containerenv')) return 'podman'
  return null
}

/**
 * Whether this host is DSH Desktop's Electron shell.
 *
 * Desktop owns the Host as a child process; the app treats the Host's exit as
 * a crash and has no documented restart seam a profile plugin may use. A
 * profile named `desktop`, an Electron runtime, the desktop-host entry path,
 * and an entry inside an `.asar` archive all identify that shape. It is better
 * to report the limitation than to spawn a host the shell will not recognize.
 * @param options - profile name, Electron version, and the process argv.
 * @returns true when the host is an Electron/desktop-managed one.
 */
export function isDesktopHost({ profileName, electronVersion, argv = process.argv } = {}) {
  if (profileName === 'desktop') return true
  if (typeof electronVersion === 'string' && electronVersion.length > 0) return true
  const entry = argv[1]
  if (typeof entry !== 'string') return false
  if (/[\\/]@deepseek-ai[\\/]dsh-desktop-host[\\/]/u.test(entry)) return true
  return /\.asar(?:[\\/]|$)/iu.test(entry)
}

/**
 * The node binary that should run the replacement host.
 *
 * `process.argv0` carries the real node binary on Android, where `execPath` is
 * the dynamic linker; prefer it whenever it names an existing absolute path.
 * @param options - argv0, execPath, and an existence probe for tests.
 * @returns the node executable to spawn.
 */
export function nodeExecutable({ argv0 = process.argv0, execPath = process.execPath, exists = existsSync } = {}) {
  if (typeof argv0 === 'string' && argv0.length > 0 && isAbsolute(argv0) && exists(argv0)) return argv0
  return execPath
}

/**
 * Rebuild the command that started this host.
 *
 * A script entry is re-run with the same node binary, the same `execArgv`, and
 * the same arguments: that is how `dsh web --port 3080` is normally started,
 * whether directly or through a package-manager shim. Anything else falls back
 * to the `dsh` command, which on Windows is a `.cmd` shim only a shell can run.
 * The original entry's cwd is preserved: DSH groups sessions by workspace path,
 * so a replacement started elsewhere would see a different history.
 * @param options - process facts for the launch; injectable for tests.
 * @returns the launch, or null when argv carries no entry.
 */
export function buildLaunch({
  argv = process.argv,
  execArgv = process.execArgv,
  execPath = process.execPath,
  argv0 = process.argv0,
  cwd = process.cwd(),
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const entry = argv[1]
  if (typeof entry !== 'string' || entry.length === 0) return null
  if (/\.(?:[cm]?js|ts)$/iu.test(entry)) {
    const absolute = isAbsolute(entry) ? entry : resolve(cwd, entry)
    return {
      file: nodeExecutable({ argv0, execPath, exists }),
      args: [...execArgv, absolute, ...argv.slice(2)],
      cwd,
      viaShell: false,
    }
  }
  return {
    file: platform === 'win32' ? 'dsh.cmd' : 'dsh',
    args: argv.slice(2),
    cwd,
    viaShell: platform === 'win32',
  }
}

/**
 * Decide how a particular host can be restarted.
 * @param options - the host's shape; every real value is the default.
 * @returns a plan with `mode` and `available`; unavailable plans carry a
 *   translatable `reason`. A usable plan carries its transport facts.
 */
export function planRestart({
  profileName,
  electronVersion,
  argv = process.argv,
  env = process.env,
  ppid = process.ppid,
  platform = process.platform,
  readComm = readProcessComm,
  readCgroup = readOwnCgroup,
  hasExit = true,
  execArgv = process.execArgv,
  execPath = process.execPath,
  argv0 = process.argv0,
  cwd = process.cwd(),
  exists = existsSync,
} = {}) {
  if (isDesktopHost({ profileName, electronVersion, argv })) {
    return { available: false, mode: 'desktop', reason: 'desktop' }
  }
  const container = containerKind({ env, exists })
  if (container !== null) {
    return { available: false, mode: 'container', reason: 'container', container }
  }
  if (systemdOwned({ env, ppid, readComm })) {
    const target = parseSystemdUnit(readCgroup())
    if (target === null) return { available: false, mode: 'systemd', reason: 'systemd-unit' }
    return {
      available: true,
      mode: 'systemd',
      reason: null,
      unit: target.unit,
      scope: target.scope,
      command: `systemctl${target.scope === 'user' ? ' --user' : ''} restart ${target.unit}`,
    }
  }
  if (hasExit !== true) {
    return { available: false, mode: 'self', reason: 'no-exit' }
  }
  const launch = buildLaunch({ argv, execArgv, execPath, argv0, cwd, platform, exists })
  if (launch === null) {
    return { available: false, mode: 'self', reason: 'no-launch' }
  }
  return { available: true, mode: 'self', reason: null, launch }
}
