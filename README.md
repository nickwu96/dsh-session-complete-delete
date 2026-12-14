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

当前版本 **1.3.0**，变更见 [CHANGELOG.md](CHANGELOG.md)。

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

这三种在确认框里说明原因，并且只给「关闭」。会话只是被打开过不影响删除，但内存里的副本要等 DSH 重启才释放——重启前别再往这条对话里发消息。

## 安全

- **两阶段确认**：先用 `describe` 取到精确目标，才出现破坏性按钮；「取消」持有初始焦点，误按回车不会删
- **交给宿主鉴权**：路由注册时声明 `auth: 'required'`，未认证请求在进入插件代码之前就被 DSH 拒绝（0.2.3+ 支持，默认即 required）
- **仅本机**：只接受 `127.0.0.1` / `::1` 来源；写操作另需 `x-session-complete-delete: 1` 请求头，挡掉局域网访问与跨站表单
- **路径守卫**：会话 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`，路径必须是 `<root>/sessions/<project>/<id>` 形状，校验不过一律不触碰
- **部分失败如实上报**：单个目标失败不中断其余，对话框显示「部分删除」并列出残留

## 兼容性与实测

纯源码，零依赖，免构建；要求 DSH **0.2.3+**（路由鉴权 `auth` 字段自 0.2.3-alpha.1 起提供）。Windows / Linux / macOS 同一份代码，后端用 `node:path`，前端按实际分隔符拆分。

| 环境 | 已验证 |
|---|---|
| Linux · Alibaba Cloud Linux 4 · DSH 0.2.2-rc.5 与 0.3.0-rc.1 · Node 24 | 安装、菜单项位置、确认框内容、`describe` 与 `diagnose` 返回；0.3.0 下未认证请求返回 401（本页截图取自 0.3.0-rc.1） |
| Windows · DSH 1.0 | 1.0.0 的菜单、确认框、级联删除与磁盘核对 |
| CI · Ubuntu · Node 24 | 25 项回归测试：`tests/client.test.mjs` 13 项、`tests/host.test.mjs` 12 项，覆盖级联删除、路径守卫、写租约、来源校验与部分失败 |

## 排查

```bash
# 路由要求 DSH 登录态；不带 cookie 会直接返回 401
curl -H "Cookie: <从浏览器 DevTools 复制>" \
  "http://127.0.0.1:<端口>/session-complete-delete/diagnose?sessionId=<会话 id>"
```

返回该会话是否在回复、子代理是否在跑、写权是否可用、日志是否还在盘上。多数情况下确认框已经写明了原因，不需要这一步。

## 开发

```
index.js          Host 半：删除逻辑 + 回环路由
client.js         客户端：菜单项 + 确认框
cordis.patch.yml  插入 Loader 的补丁
locale/           插件描述（zh / en）
docs/             截图与插件详情页
tests/            回归测试
```

```bash
node --check index.js && node --check client.js
node tests/client.test.mjs
node tests/host.test.mjs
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

Current version **1.3.0**; see [CHANGELOG.md](CHANGELOG.md).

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

The dialog states the reason and offers only *Close*. A session that was merely opened can be deleted, but its in-memory copy lingers until DSH restarts — do not send more messages into that conversation before restarting.

### Safety

- **Two-phase confirmation**: a `describe` plan first, the destructive button only once the exact targets are known; *Cancel* holds initial focus, so a stray Enter deletes nothing
- **Host authentication**: routes are registered with `auth: 'required'`, so DSH rejects an unauthenticated request before it reaches plugin code (supported since 0.2.3, and the default there)
- **Loopback only**: requests must come from `127.0.0.1` / `::1`, and writes additionally require the `x-session-complete-delete: 1` header — neither another machine nor a cross-site form can reach the endpoint
- **Path guard**: session ids must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$` and paths must have the shape `<root>/sessions/<project>/<id>`; anything else is left untouched
- **Honest partial failure**: one failing target does not stop the rest; the dialog says *Partly deleted* and lists what survived

### Compatibility and verification

Plain source, zero dependencies, no build step; requires DSH **0.2.3+** (the `auth` route field exists since 0.2.3-alpha.1). One codebase for Windows / Linux / macOS (`node:path` on the Host half, the real separator on the client).

| Environment | Verified |
|---|---|
| Linux · Alibaba Cloud Linux 4 · DSH 0.2.2-rc.5 and 0.3.0-rc.1 · Node 24 | Install, menu position, dialog contents, `describe` and `diagnose`; an unauthenticated request answers 401 on 0.3.0 (screenshots above are from 0.3.0-rc.1) |
| Windows · DSH 1.0 | 1.0.0 menu, dialog, cascading delete and on-disk verification |
| CI · Ubuntu · Node 24 | 25 regression tests — 13 in `tests/client.test.mjs`, 12 in `tests/host.test.mjs` — covering cascading delete, path guards, write leases, origin checks and partial failure |

### Diagnose

```bash
# The route requires a DSH login; without the cookie it answers 401
curl -H "Cookie: <copied from browser DevTools>" \
  "http://127.0.0.1:<端口>/session-complete-delete/diagnose?sessionId=<session id>"
```

Returns whether the session is replying, whether a subagent is running, whether the write lease is free, and whether the log is still on disk. The dialog already states the reason in most cases.

### Development

```
index.js          Host half: delete logic + loopback routes
client.js         Client half: menu item + confirmation dialog
cordis.patch.yml  Loader patch
locale/           Plugin description (zh / en)
docs/             Screenshots and plugin detail page
tests/            Regression tests
```

```bash
node --check index.js && node --check client.js
node tests/client.test.mjs
node tests/host.test.mjs
```

The package ships on npm and GitHub; both install paths are equivalent. Appearing in the plugin market requires a PR to the [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) curated list.

### License

MIT © nickwu96
