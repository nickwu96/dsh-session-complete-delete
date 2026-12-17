# dsh-session-complete-delete

[中文](#中文) | [English](#english)

## 中文

给 DeepSeek Harness（DSH）的会话行菜单加一项 **彻底删除本会话**，把这段对话在本机的落盘痕迹一次清掉。DSH 自带的「归档」只是把会话从侧边栏收起来，日志文件永远留在磁盘上。

菜单项注册在 DSH 官方扩展位 `sidebar.workspaces.session.menu.item`，不靠 DOM 注入，侧边栏改版不会静默失效。

<p>
  <img src="docs/preview-menu.png" width="300" alt="会话行 ⋯ 菜单里的「彻底删除本会话」，位于「归档会话」上方">
  <img src="docs/preview-dialog.png" width="460" alt="确认框列出将被删除的文件夹、会话文件大小与所属工作区">
</p>

截图取自 Linux 实机（浅色主题）；图中的会话名、工作区名与路径为演示数据。

> ⚠️ 删除不可撤销，没有回收站，也不做备份。

当前版本 **1.4.0**，变更见 [CHANGELOG.md](CHANGELOG.md)。

## 删除范围

| 目标 | 说明 |
|---|---|
| 会话目录 | `~/.dsh/sessions/<项目>/<会话>/` 整个目录；项目下会话删空后，空的项目目录一并移除 |
| 会话文件 | 其中的 `session.v4.jsonl.zstd` 及历史代际文件 |
| 索引与登记 | 投影缓存记录、工作区条目、归档与置顶标记；搜索索引由 DSH 自行对账 |
| 子代理会话 | 以它为父的 subagent 会话，连同日志与缓存一起删 |

## 安装

从 npm：

```bash
# web / desktop 换成你的 profile 名
dsh plugin --profile web add dsh-session-complete-delete
```

直接从 GitHub 装最新提交：

```bash
dsh plugin --profile web add github:nickwu96/dsh-session-complete-delete
```

改代码时用本地 link 安装：`pnpm add "link:/绝对/路径/dsh-session-complete-delete"`。

装完检查 profile 的 `package.json`：`dependencies` 里出现包名，`dsh.profile.bundles` 里也列出它——前者决定能否解析，后者决定是否加载。Host 侧代码只在启动时装载，装完重启 DSH。

## 使用

鼠标移到会话行 → 点右侧 `⋯` → **彻底删除本会话**（在「归档会话」上方，红色垃圾桶）→ 确认框给出将被删除的文件夹与文件的绝对路径（含大小）、所属工作区和级联的子代理会话数 → 点 **永久删除**。

删除后该行立即消失，搜索也再查不到这段对话。

## 什么情况下删不了

- 会话正在回复中
- 它的某个子代理会话仍在运行
- 另一个 DSH 进程持有该会话的写租约

这三种在确认框里说明原因，并且只给「关闭」。会话只是被打开过不影响删除，但内存里的副本要等 DSH 重启才释放；成功框会给出「立即重启」（见下一节）。重启前别再往这条对话里发消息。

## 删除后的重启

删的是打开过的会话时，成功框会说明「内存里的副本要等重启才消失」，并给出 **立即重启**。宿主内存里的会话对象没有让第三方插件清理的接口，重启是目前唯一干净的方式。

按钮按当前进程的启动方式分流：

| 当前方式 | 行为 |
|---|---|
| systemd 单元 | 调 `systemctl [--user] restart --no-block <unit>`；systemd 用 SIGTERM 让 DSH 自己优雅收尾，再拉起来 |
| 直接启动（终端里的 `dsh web` 等） | 启动一个脱离终端的助手，等监听端口释放后用原来的命令、参数、环境与工作目录重启；端口连续 8 秒可用才算成功 |
| DSH Desktop | 不提供按钮。宿主归 Electron 外壳管，插件无法可靠重启它；请退出并重开应用 |
| 容器（Docker / Podman / Kubernetes） | 不提供按钮。请重启容器或它的编排任务 |

- 重启前会给出会被中断的正在运行会话数量（`N > 0` 时）；请求被接受后，页面等新宿主进程回答（比较进程内 boot id）再自动刷新，而不是端口一有响应就刷新。
- 自拉起失败时，助手日志在 `~/.dsh/logs/session-complete-delete-restart.log`；systemd 路径失败时不会强行退出宿主，超时会给出应执行的 `systemctl` 命令。
- 重启走优雅退出：自拉起路径调用 DSH 的 `appExit(0)`，systemd 路径由 systemd 发 SIGTERM；不使用强杀，也不直接 `process.exit()`。
- 托管关系只识别「systemd 标记 + 父进程是 systemd」这一种形状。用包装器启动的 unit（例如 `ExecStart` 里套一层 npx）、launchd、pm2 不会被识别为托管，可能走自拉起并与管理器的自动重启竞争——这类部署请手动重启，或让启动命令直接指向 `dsh`。桌面端按上表明确不支持。

## 安全

- **两阶段确认**：先用 `describe` 取到精确目标，才出现破坏性按钮；「取消」持有初始焦点，误按回车不会删
- **交给宿主鉴权**：路由注册时声明 `auth: 'required'`，未认证请求在进入插件代码之前就被 DSH 拒绝（0.2.3+ 支持，默认即 required）
- **仅本机**：只接受 `127.0.0.1` / `::1` 来源；写操作另需 `x-session-complete-delete: 1` 请求头，挡掉局域网访问与跨站表单
- **重启同样只限本机页面**：除了相同的请求头与宿主鉴权，重启 POST 还要求 `Host` / `Origin` 同属回环地址并拒绝转发头与跨站标记；确认框会先给出会被中断的正在运行会话数量
- **路径守卫**：会话 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`，路径必须是 `<root>/sessions/<project>/<id>` 形状，校验不过一律不触碰
- **部分失败如实上报**：单个目标失败不中断其余，对话框显示「部分删除」并列出残留

## 兼容性与实测

纯源码，零依赖，免构建；要求 DSH **0.2.3+**（路由鉴权 `auth` 字段自 0.2.3-alpha.1 起提供）。Windows / Linux / macOS 同一份代码，后端用 `node:path`，前端按实际分隔符拆分。

| 环境 | 已验证 |
|---|---|
| Linux · Alibaba Cloud Linux 4 · DSH 0.2.2-rc.5 与 0.3.0-rc.1 · Node 24 | 安装、菜单项位置、确认框内容、`describe` 与 `diagnose` 返回；0.3.0 下未认证请求返回 401（本页截图取自 0.3.0-rc.1） |
| Linux · 重启路径 | 用本机 DSH 进程的真实 cgroup 核对出 `systemd` 路径（`dsh-web.service`）；重启助手用真实临时端口验证了「等旧端口释放 → 拉起 → 连续可用 8 秒」全过程；2026-12-17 删除后点「立即重启」的整条链路在本机 systemd 上验证通过（服务被重启，新进程 boot id 改变） |
| Windows · DSH 1.0 | 1.0.0 的菜单、确认框、级联删除与磁盘核对 |
| 回归测试 · Node 24 | `npm test` 38 项：`tests/client.test.mjs` 16 项、`tests/host.test.mjs` 15 项、`tests/restart.test.mjs` 7 项，覆盖级联删除、路径守卫、写租约、来源校验、重启规划与界面分流 |

## 排查

```bash
# 路由要求 DSH 登录态；不带 cookie 会直接返回 401
curl -H "Cookie: <从浏览器 DevTools 复制>" \
  "http://127.0.0.1:<端口>/session-complete-delete/diagnose?sessionId=<会话 id>"
```

返回该会话是否在回复、子代理是否在跑、写权是否可用、日志是否还在盘上。多数情况下确认框已经写明了原因，不需要这一步。

`GET /session-complete-delete/restart` 返回当前宿主的重启方式（`mode`：`systemd` / `self` / `desktop` / `container`）、是否可用（`available`）、会被中断的会话数（`running`）与 boot id，排查重启按钮为何不出现时先看它。

## 开发

```
index.js          Host 半：删除逻辑 + 回环路由
client.js         客户端：菜单项 + 确认框
restart.js        重启规划：systemd / 直接启动 / Desktop / 容器分流
restart-helper.js 脱离终端的替代进程助手（等端口、拉起、健康确认）
cordis.patch.yml  插入 Loader 的补丁
locale/           插件描述（zh / en）
docs/             截图与插件详情页
tests/            回归测试
```

```bash
node --check index.js && node --check client.js && node --check restart.js && node --check restart-helper.js
node tests/client.test.mjs
node tests/host.test.mjs
node tests/restart.test.mjs
```

本包同时发布到 npm 与 GitHub，两种装法等价；要出现在插件市场，需在 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 精选列表提 PR。

## License

MIT © nickwu96

---

## English

Adds **Delete this session permanently** to every session row in DeepSeek Harness: it removes every on-disk trace of that conversation. DSH's built-in *Archive* only hides a session from the sidebar — its log file stays on disk forever.

The menu item is registered at DSH's official extension point `sidebar.workspaces.session.menu.item` rather than injected into the DOM, so a sidebar refactor cannot silently break it.

<p>
  <img src="docs/preview-menu.png" width="300" alt="Delete this session permanently in a session row's ⋯ menu, above Archive">
  <img src="docs/preview-dialog.png" width="460" alt="The confirmation dialog lists the folder, session file size and workspace">
</p>

The screenshots come from the Linux machine above (light theme); the session names, workspace and paths in them are demo data.

> ⚠️ Deletion is permanent: no trash, no backup.

Current version **1.4.0**; see [CHANGELOG.md](CHANGELOG.md).

### What gets removed

| Target | Detail |
|---|---|
| Session folder | The whole `~/.dsh/sessions/<project>/<session>/` directory; the project folder once empty |
| Session file | Its `session.v4.jsonl.zstd` and older generations |
| Index and bookkeeping | Projection-cache rows, workspace entry, archive and pin markers; search-index rows are reconciled by DSH |
| Subagent sessions | Child sessions parented by it, with their logs and caches |

### Install

From npm:

```bash
# replace web / desktop with your profile name
dsh plugin --profile web add dsh-session-complete-delete
```

Or straight from GitHub, for the latest commit:

```bash
dsh plugin --profile web add github:nickwu96/dsh-session-complete-delete
```

For local development use `pnpm add "link:/absolute/path/dsh-session-complete-delete"` instead.

The package must appear in **both** `dependencies` and `dsh.profile.bundles` of the profile's `package.json`: the first decides whether it resolves, the second whether it loads. The Host half loads at startup only — restart DSH after installing.

### Usage

Hover a session row → click `⋯` → **Delete this session permanently** (above *Archive*, red bin icon) → the dialog shows the exact folder and file paths with sizes, the workspace, and how many subagent sessions cascade → click **Delete permanently**.

The row disappears at once and the conversation stops showing up in search.

### Refused while

- the session is replying
- one of its subagent sessions is still running
- another DSH process holds the session's write lease

The dialog states the reason and offers only *Close*. A session that was merely opened can be deleted, but its in-memory copy lingers until DSH restarts, and the success dialog then offers **Restart now** (see the next section). Do not send more messages into that conversation before restarting.

### Restart after a delete

When the deleted session had been opened, the success dialog explains that its in-memory copy remains until a restart and offers **Restart now**. No third-party plugin can evict a resident Session from the host's memory, so a restart is the only clean way.

The button follows the way this host was started:

| Shape | Behaviour |
|---|---|
| systemd unit | Runs `systemctl [--user] restart --no-block <unit>`; systemd sends the SIGTERM DSH already handles gracefully and then starts it again |
| Direct launch (e.g. `dsh web` in a terminal) | Starts a detached helper that waits for the listening port to be released, then re-runs the same command, arguments, environment and cwd; the port has to answer continuously for 8 seconds |
| DSH Desktop | No button. The app shell owns the Host process and a plugin cannot reliably relaunch it; quit and reopen the app |
| Container (Docker / Podman / Kubernetes) | No button. Restart the container or its orchestrator job |

- Before the restart the dialog gives the number of running sessions it would interrupt (when `N > 0`). After the request is accepted, the page waits for a host process with a different boot id before reloading, rather than trusting the first answer on the port.
- A failed self-restart leaves its diagnostics in `~/.dsh/logs/session-complete-delete-restart.log`; a failed systemd path does not force the host down, and the timeout names the `systemctl` command to run.
- The restart is graceful: the self path calls DSH's `appExit(0)`, the systemd path relies on SIGTERM from systemd. No forced kill and no bare `process.exit()`.
- Supervision is recognized only as "systemd markers + a systemd parent". Units whose `ExecStart` sits behind a wrapper (e.g. npx), launchd and pm2 are not recognized as supervised and may take the self-restart path alongside their own automatic restart — restart those deployments manually or point the launch command at `dsh` directly. Desktop is explicitly unsupported, as the table says.

### Safety

- **Two-phase confirmation**: a `describe` plan first, the destructive button only once the exact targets are known; *Cancel* holds initial focus, so a stray Enter deletes nothing
- **Host authentication**: routes are registered with `auth: 'required'`, so DSH rejects an unauthenticated request before it reaches plugin code (supported since 0.2.3, and the default there)
- **Loopback only**: requests must come from `127.0.0.1` / `::1`, and writes additionally require the `x-session-complete-delete: 1` header — neither another machine nor a cross-site form can reach the endpoint
- **A restart is limited to the same local page**: besides the same header and host authentication, the restart POST requires `Host` and `Origin` to name the same loopback authority and rejects forwarding headers and cross-site markers; the dialog gives the number of running sessions it would interrupt
- **Path guard**: session ids must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$` and paths must have the shape `<root>/sessions/<project>/<id>`; anything else is left untouched
- **Honest partial failure**: one failing target does not stop the rest; the dialog says *Partly deleted* and lists what survived

### Compatibility and verification

Plain source, zero dependencies, no build step; requires DSH **0.2.3+** (the `auth` route field exists since 0.2.3-alpha.1). One codebase for Windows / Linux / macOS (`node:path` on the Host half, the real separator on the client).

| Environment | Verified |
|---|---|
| Linux · Alibaba Cloud Linux 4 · DSH 0.2.2-rc.5 and 0.3.0-rc.1 · Node 24 | Install, menu position, dialog contents, `describe` and `diagnose`; an unauthenticated request answers 401 on 0.3.0 (screenshots above are from 0.3.0-rc.1) |
| Linux · restart path | The systemd route was checked against this host's real cgroup (`dsh-web.service`); the restart helper was smoke-tested on a real temporary port for waiting for release, spawning and the 8-second healthy window; the complete delete → **Restart now** path passed on this host's systemd on 2026-12-17 (the service restarted and came back with a new boot id) |
| Windows · DSH 1.0 | 1.0.0 menu, dialog, cascading delete and on-disk verification |
| Regression tests · Node 24 | 38 checks via `npm test` — 16 in `tests/client.test.mjs`, 15 in `tests/host.test.mjs`, 7 in `tests/restart.test.mjs` — covering cascading delete, path guards, write leases, origin checks, restart planning and dialog routing |

### Diagnose

```bash
# The route requires a DSH login; without the cookie it answers 401
curl -H "Cookie: <copied from browser DevTools>" \
  "http://127.0.0.1:<端口>/session-complete-delete/diagnose?sessionId=<session id>"
```

Returns whether the session is replying, whether a subagent is running, whether the write lease is free, and whether the log is still on disk. The dialog already states the reason in most cases.

`GET /session-complete-delete/restart` reports the current restart route (`mode`: `systemd` / `self` / `desktop` / `container`), whether it is available, how many sessions it would interrupt and this host's boot id — the first thing to check when the restart button is absent.

### Development

```
index.js          Host half: delete logic + loopback routes
client.js         Client half: menu item + confirmation dialog
restart.js        Restart planning: systemd / direct launch / Desktop / container
restart-helper.js Detached replacement helper (port wait, launch, health check)
cordis.patch.yml  Loader patch
locale/           Plugin description (zh / en)
docs/             Screenshots and plugin detail page
tests/            Regression tests
```

```bash
node --check index.js && node --check client.js && node --check restart.js && node --check restart-helper.js
node tests/client.test.mjs
node tests/host.test.mjs
node tests/restart.test.mjs
```

The package ships on npm and GitHub; both install paths are equivalent. Appearing in the plugin market requires a PR to the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) curated list.

### License

MIT © nickwu96
