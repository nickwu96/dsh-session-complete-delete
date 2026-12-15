// Planning tests for the restart path. These are pure: no process is spawned
// and no real /proc is read, so the same cases run on every platform.
import path from 'node:path'
import {
  buildLaunch, containerKind, isDesktopHost, nodeExecutable,
  parseSystemdUnit, planRestart, systemdOwned,
} from '../restart.js'

const argv = ['/usr/bin/node', '/opt/dsh/lib/bin.js', 'web', '--no-open', '--host', '127.0.0.1', '--port', '3080']
const nodeOnly = { exists: p => p === '/usr/bin/node' }
const base = {
  profileName: 'web',
  argv,
  env: {},
  ppid: 4242,
  platform: 'linux',
  readComm: () => 'bash',
  readCgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-4.scope',
  hasExit: true,
  execArgv: [],
  execPath: '/usr/bin/node',
  argv0: '/usr/bin/node',
  cwd: '/work',
  ...nodeOnly,
}

// 1. A cgroup file identifies only the process's own service unit.
{
  const user = parseSystemdUnit('0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service')
  if (user === null || user.unit !== 'dsh-web.service' || user.scope !== 'user') {
    throw new Error(`user unit parsed as ${JSON.stringify(user)}`)
  }
  const system = parseSystemdUnit('1:name=systemd:/system.slice/dsh-web.service')
  if (system === null || system.unit !== 'dsh-web.service' || system.scope !== 'system') {
    throw new Error(`system unit parsed as ${JSON.stringify(system)}`)
  }
  for (const cgroup of [
    '0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-3.scope',
    '0::/user.slice/user-1000.slice/user@1000.service/init.scope',
    '0::/user.slice/user-1000.slice/user@1000.service',
    '0::/',
    '0::/bad name.service',
    '',
  ]) {
    if (parseSystemdUnit(cgroup) !== null) throw new Error(`cgroup ${JSON.stringify(cgroup)} produced a unit`)
  }
}

// 2. Only the unit's own process is systemd-owned; an inherited marker in a
// terminal must not turn a normal launch into a systemd restart.
{
  if (!systemdOwned({ env: { INVOCATION_ID: 'x' }, ppid: 1, readComm: () => 'whatever' })) {
    throw new Error('a PID 1 systemd process was not detected')
  }
  if (!systemdOwned({ env: { JOURNAL_STREAM: '1:2' }, ppid: 50, readComm: () => 'systemd' })) {
    throw new Error('a systemd-owned child process was not detected')
  }
  if (systemdOwned({ env: { INVOCATION_ID: 'x' }, ppid: 50, readComm: () => 'bash' })) {
    throw new Error('an inherited INVOCATION_ID in a terminal was treated as ownership')
  }
  if (systemdOwned({ env: {}, ppid: 1, readComm: () => 'systemd' })) {
    throw new Error('a process without systemd markers was treated as systemd-owned')
  }
}

// 3. Containers own their processes and are reported rather than restarted.
{
  if (containerKind({ env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' }, exists: () => false }) !== 'kubernetes') {
    throw new Error('Kubernetes was not detected')
  }
  if (containerKind({ env: {}, exists: p => p === '/.dockerenv' }) !== 'docker') {
    throw new Error('Docker was not detected')
  }
  if (containerKind({ env: {}, exists: p => p === '/run/.containerenv' }) !== 'podman') {
    throw new Error('Podman was not detected')
  }
  if (containerKind({ env: {}, exists: () => false }) !== null) {
    throw new Error('a non-container was detected as a container')
  }
}

// 4. Desktop/Electron is identified by every shape it has had.
{
  if (!isDesktopHost({ profileName: 'desktop', argv })) throw new Error('the desktop profile was not detected')
  if (!isDesktopHost({ profileName: 'web', electronVersion: '44.0.0', argv })) {
    throw new Error('an Electron runtime was not detected')
  }
  if (!isDesktopHost({ profileName: 'web', argv: ['node', '/Applications/DSH.app/Contents/Resources/app.asar/node_modules/@deepseek-ai/dsh/lib/bin.js', 'web'] })) {
    throw new Error('an entry inside an asar archive was not detected')
  }
  if (!isDesktopHost({ profileName: 'web', argv: ['node', '/opt/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'] })) {
    throw new Error('the desktop-host entry was not detected')
  }
  if (isDesktopHost({ profileName: 'web', argv })) throw new Error('a web profile was treated as Desktop')
}

// 5. The node executable prefers a real absolute argv0 (Android's linker is not
// node) and falls back to execPath everywhere else.
{
  if (nodeExecutable({ argv0: '/usr/bin/node', execPath: '/other/node', exists: p => p === '/usr/bin/node' }) !== '/usr/bin/node') {
    throw new Error('an existing absolute argv0 was not preferred')
  }
  if (nodeExecutable({ argv0: '/does/not/exist', execPath: '/other/node', exists: p => p === '/usr/bin/node' }) !== '/other/node') {
    throw new Error('a missing argv0 did not fall back to execPath')
  }
  if (nodeExecutable({ argv0: 'node', execPath: '/other/node', exists: () => true }) !== '/other/node') {
    throw new Error('a relative argv0 was preferred over execPath')
  }
}

// 6. The launch rebuilds the exact script invocation, preserves cwd and
// execArgv, and falls back to the dsh shim only when no script entry exists.
{
  const posix = buildLaunch({
    argv,
    execArgv: ['--expose-internals'],
    execPath: '/usr/bin/node',
    argv0: '/usr/bin/node',
    cwd: '/work',
    platform: 'linux',
    ...nodeOnly,
  })
  if (posix === null || posix.file !== '/usr/bin/node') throw new Error(`unexpected launch file: ${JSON.stringify(posix)}`)
  if (posix.args.slice(0, 3).join('|') !== '--expose-internals|/opt/dsh/lib/bin.js|web') {
    throw new Error(`unexpected launch args: ${posix.args.join('|')}`)
  }
  if (posix.cwd !== '/work' || posix.viaShell !== false) throw new Error('launch cwd or shell flag is wrong')

  const relative = buildLaunch({
    argv: ['node', 'lib/bin.js', 'web'],
    execArgv: [],
    execPath: '/usr/bin/node',
    argv0: '/usr/bin/node',
    cwd: '/work',
    platform: 'linux',
    ...nodeOnly,
  })
  if (relative === null || relative.args[0] !== path.resolve('/work', 'lib/bin.js')) {
    throw new Error(`a relative entry was not resolved against its cwd: ${JSON.stringify(relative)}`)
  }

  const windows = buildLaunch({
    argv: ['node', 'dsh', 'web', '--port', '3080'],
    execArgv: [],
    execPath: 'C:\\node\\node.exe',
    argv0: 'C:\\node\\node.exe',
    cwd: 'C:\\work',
    platform: 'win32',
    exists: () => true,
  })
  if (windows === null || windows.file !== 'dsh.cmd' || windows.viaShell !== true) {
    throw new Error(`the Windows shim fallback is wrong: ${JSON.stringify(windows)}`)
  }
  if (buildLaunch({ argv: ['node'] }) !== null) throw new Error('a missing entry produced a launch')
}

// 7. The plan picks the transport, and every refusal has a reason the client
// can translate.
{
  const desktop = planRestart({ ...base, profileName: 'desktop' })
  if (desktop.available !== false || desktop.mode !== 'desktop' || desktop.reason !== 'desktop') {
    throw new Error(`desktop plan is wrong: ${JSON.stringify(desktop)}`)
  }

  const electron = planRestart({ ...base, electronVersion: '44.0.0' })
  if (electron.available !== false || electron.mode !== 'desktop') throw new Error('Electron was not refused as Desktop')

  const container = planRestart({ ...base, env: { KUBERNETES_SERVICE_HOST: '10.0.0.1' } })
  if (container.available !== false || container.mode !== 'container' || container.reason !== 'container') {
    throw new Error(`container plan is wrong: ${JSON.stringify(container)}`)
  }

  const userUnit = planRestart({
    ...base,
    env: { INVOCATION_ID: 'x' },
    ppid: 1,
    readCgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/dsh-web.service',
  })
  if (userUnit.available !== true || userUnit.mode !== 'systemd' || userUnit.unit !== 'dsh-web.service'
    || userUnit.scope !== 'user' || userUnit.command !== 'systemctl --user restart dsh-web.service') {
    throw new Error(`user systemd plan is wrong: ${JSON.stringify(userUnit)}`)
  }

  const systemUnit = planRestart({
    ...base,
    env: { JOURNAL_STREAM: '1:2' },
    ppid: 1,
    readCgroup: () => '1:name=systemd:/system.slice/dsh-web.service',
  })
  if (systemUnit.available !== true || systemUnit.scope !== 'system'
    || systemUnit.command !== 'systemctl restart dsh-web.service') {
    throw new Error(`system systemd plan is wrong: ${JSON.stringify(systemUnit)}`)
  }

  const noUnit = planRestart({
    ...base,
    env: { INVOCATION_ID: 'x' },
    ppid: 1,
    readCgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/session-3.scope',
  })
  if (noUnit.available !== false || noUnit.mode !== 'systemd' || noUnit.reason !== 'systemd-unit') {
    throw new Error(`an unidentified systemd unit was not refused: ${JSON.stringify(noUnit)}`)
  }

  // A terminal that inherited INVOCATION_ID from a user manager is not owned
  // by systemd's manager unit; it self-restarts through the helper.
  const self = planRestart({ ...base, env: { INVOCATION_ID: 'x' } })
  if (self.available !== true || self.mode !== 'self') throw new Error(`self plan is wrong: ${JSON.stringify(self)}`)
  if (self.launch === undefined || self.launch.args[0] !== '/opt/dsh/lib/bin.js') {
    throw new Error('the self plan does not carry the rebuilt launch')
  }

  const noExit = planRestart({ ...base, hasExit: false })
  if (noExit.available !== false || noExit.reason !== 'no-exit') {
    throw new Error(`a host without a graceful exit was not refused: ${JSON.stringify(noExit)}`)
  }

  const noLaunch = planRestart({ ...base, argv: ['node'], hasExit: true })
  if (noLaunch.available !== false || noLaunch.reason !== 'no-launch') {
    throw new Error(`a host without a launch command was not refused: ${JSON.stringify(noLaunch)}`)
  }
}

console.log('PASS: cgroup unit parsing uses only the process service unit, never a scope or the manager')
console.log('PASS: systemd ownership requires its markers and a systemd parent')
console.log('PASS: containers are detected and never restarted by the plugin')
console.log('PASS: Desktop is identified by profile, Electron, desktop-host and asar shapes')
console.log('PASS: the node executable prefers a real argv0 and falls back to execPath')
console.log('PASS: the launch rebuilds argv/execArgv/cwd and the Windows shim fallback')
console.log('PASS: every plan mode and refusal reason is produced, including systemd units')
