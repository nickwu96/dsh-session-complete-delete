# dsh-session-complete-delete

[中文](#中文) | [English](#english)

## 中文

给 DeepSeek Harness（DSH）的会话行菜单加一项 **彻底删除本会话**，把这段对话在本机的**全部**落盘痕迹一次清掉。

DSH 自带的「归档」只是把会话从侧边栏收起来，日志文件永远留在磁盘上。这个插件管的是**删除**。

![preview](docs/preview.svg)

当前版本 **1.1.0**，变更见 [CHANGELOG.md](CHANGELOG.md)。

> ⚠️ 删除不可撤销，没有回收站，也不做备份。

## 功能

在会话行右侧的 `⋯` 菜单里增加一项 **彻底删除本会话**（显示在「归档」上方，红色图标）：

| 删除范围 | 说明 |
|---|---|
| 会话文件夹 | `~/.dsh/sessions/<项目目录>/<会话目录>/` 整个目录 |
| 会话日志 | 目录内的 `session.v4.jsonl.zstd` 及其历史代际文件 |
| 空的项目目录 | 该项目的会话删空后一并移除 |
| 投影缓存 | `session_projcache` 存储域里该会话的记录 |
| 工作区登记 | 会话在工作区中的条目、归档标记、置顶记录 |
| 搜索索引 | SQLite 全文索引按 `sessionPersistence.list()` 自行对账 |
| 子代理会话 | 以该会话为父的 subagent 会话，连同日志与缓存 |

## 与其他会话删除插件的区别

DSH 已有多个会话删除插件。这个版本的两处不同：

1. **用官方 Slot 扩展点**，而不是往菜单里注入 DOM。
   本插件注册的是 `sidebar.workspaces.session.menu.item`（DSH 明确支持的外部菜单扩展位），不依赖 MutationObserver 克隆菜单项。DSH 调整侧边栏结构时不会静默失效。

2. **级联删除子代理会话**。
   删父会话时，它派生的 subagent 会话一起清掉，不留孤儿日志。

## 安装

### 从 GitHub

```bash
# 把 desktop 换成你的 profile 名（通常是 desktop 或 web）
dsh plugin --profile desktop add github:nickwu96/dsh-session-complete-delete
```

### 从本地目录（link 安装）

```bash
cd ~/.dsh/profiles/desktop        # Windows: %USERPROFILE%\.dsh\profiles\desktop
pnpm add "link:/绝对/路径/dsh-session-complete-delete"
```

装完确认 profile 的 `package.json` 里两处都有：

```json
{
  "dependencies": {
    "dsh-session-complete-delete": "link:/绝对/路径/dsh-session-complete-delete"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-session-complete-delete"]
    }
  }
}
```

> ⚠️ **`dsh plugin add` 只装依赖，不会替你写 `dsh.profile.bundles`。** 少了最后这一条，插件装上了但不会被加载——菜单里不会出现「彻底删除本会话」。
>
> `dependencies` 决定能否解析，`bundles` 决定是否加载，**两个都要有**。

### 重启

Host 侧代码只在启动时装载，**必须重启 DSH**，刷新页面不够。

## 用法

1. 鼠标移到侧边栏的会话行，点右侧 `⋯`
2. 选 **彻底删除本会话**
3. 确认框会说明**将删除这个文件夹及其内容**：分别给出会话文件夹和其中会话文件的完整绝对路径（附文件大小），另外显示所属工作区、会一起删除的子代理会话数量
4. 点 **永久删除**

删除成功后该行立即从侧边栏消失，搜索也再查不到这段对话。

## 安全设计

- **两阶段确认**：先 `describe` 取到精确的删除计划（路径、大小、级联数量），用户看到真实目标后才出现破坏性按钮；请求未到时只显示「取消」
- **取消按钮持有初始焦点**，误按回车不会删除
- **焦点陷阱 + Esc 关闭 + 焦点归还**，纯键盘可用
- **双重门禁**：只接受来自本机的连接（`127.0.0.1` / `::1`），写操作还要求 `x-session-complete-delete: 1` 头。前者挡住网络上的其他机器（即使 DSH 监听局域网地址），后者挡住跨站表单
- **路径校验**：会话 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`，只接受 `<root>/sessions/<project>/<id>` 形状的路径，绝不动会话根目录及以上
- **路径形状先校验**：不满足 `<root>/sessions/<project>/<id>` 形状的路径直接跳过，既不摘除登记也不删文件
- **部分失败如实上报**：单个目标删除失败不会中断其余目标，对话框明确显示「部分删除」，日志仍在磁盘、重启后会重新登记

## 什么情况下删不了

有三种，确认框都会说明原因并只给「关闭」：

- **这个会话正在回复中**（一轮对话还没结束）
- **它的某个子代理会话仍在运行**——直接删目录会把日志从正在运行的工作下面抽走
- **另一个进程持有该会话的写入权**（例如另一个窗口开着它）——删掉目录会让它继续往已删除的文件里写

**会话在应用里打开过，不影响删除。** DSH 会把打开过的会话常驻内存直到应用重启，但「打开过」不等于「正在使用」。插件只按「是否真的在跑」判断。

删除一个打开过的会话时，磁盘文件与记录会被清除，但内存里那份副本要等重启 DSH 才消失；确认框在成功后会把这点说明白。

> ⚠️ **删除后不要再使用那个会话。** 内存里的副本仍持有日志文件句柄，重启前继续在那条对话里发消息，内容会写进已被删除的文件——不报错、不落盘。

## 兼容性

- **DSH**：依赖 `sessions`、`sessionPersistence`、`workspaceRegistry`、`webServer`、`agents`、`storageDomain`，均来自 DSH 基础 bundle，无额外依赖
- **平台**：Windows / Linux / macOS 同一份代码。路径处理用 `node:path`，前端按实际分隔符拆分
- **依赖**：零第三方依赖，免构建
- **实测范围**：1.0.0 在 **Windows** 上手工验证过（菜单、确认框、级联删除、磁盘核对）。1.1.0 引入的路径守卫、写租约探测与来源校验由仓库内回归测试覆盖，**尚未在真实 DSH 上重新手工验证**。Linux / macOS 两版都未实机验证，如遇问题请开 issue

## 排查删除失败

确认框说不清原因时，可以对本机查一次诊断（只有本机能访问）：

```bash
curl "http://127.0.0.1:<端口>/session-complete-delete/diagnose?sessionId=<会话 id>"
```

返回该会话当前的判定依据：是否在回复中、子代理是否在跑、写权是否可用、日志是否还在磁盘上。

## 已知限制

- 删除**不可撤销**
- 只覆盖 DSH 自己管理的落盘位置；你在工作目录里由该会话生成的普通文件不会被删除
- 第三方插件自建的缓存不在清理范围内（例如 `dsh-context` 的统计缓存），那些由各自插件管理

## 分发方式

本包标记了 `private: true`，只面向 GitHub 直装和本地 link 安装。若要发布到 npm 或插件市场，需要：

- 删除 `package.json` 的 `"private": true`
- 确认包名可用（`dsh-session-complete-delete` 在 npm 上目前是空闲的）
- 补上 `publishConfig.access: "public"`

## 开发

```
index.js          Host 半：删除逻辑 + 回环路由
client.js         客户端：菜单项 + 确认框
cordis.patch.yml  插入 DSH Loader 的补丁
locale/           插件描述（zh / en）
docs/             插件详情页内容（中英各一份）+ 预览图
```

## License

MIT © nickwu96

---

## English

A DSH (DeepSeek Harness) plugin that adds **Delete this session permanently** to every session row's `⋯` menu.

DSH's built-in *Archive* only hides a session from the sidebar; its log file stays on disk forever. This plugin actually deletes it.

> ⚠️ Deletion is permanent. No trash bin, no backup.

### What gets removed

- The session's folder under `~/.dsh/sessions/<project>/<id>/` and its `session.v4.jsonl.zstd` log
- The now-empty project folder
- Its projection-cache record, workspace entry, archive/pin markers
- Its search-index rows (reconciled by DSH automatically)
- **Cascaded subagent sessions** parented by this one

### Why another one

Two differences from the other session-delete plugins:

1. **Official Slot extension point** (`sidebar.workspaces.session.menu.item`) instead of DOM injection — no MutationObserver cloning of menu items, so a DSH sidebar refactor cannot silently break it.
2. **Cascading subagent deletion** — child sessions go with the parent, no orphan logs.

### Install

```bash
# replace "desktop" with your profile name (usually desktop or web)
dsh plugin --profile desktop add github:nickwu96/dsh-session-complete-delete
```

Or link a local checkout with `pnpm add "link:/abs/path"` and make sure the package appears in **both** `dependencies` and `dsh.profile.bundles` of the profile's `package.json`. Then **restart DSH** — the Host half loads at startup only.

### Safety

Two-phase confirmation (a `describe` plan first, the destructive button only once the exact targets are known), Cancel holds initial focus, focus trap, Esc to close. The delete endpoint accepts **loopback peers only** and additionally requires a custom request header, so neither another machine on the network nor a cross-site form can reach it. Session ids are validated against a strict pattern and artifact paths are checked segment by segment. Workspace bookkeeping is dropped before files are removed.

A session is refused while it is **running**, while any of its **subagent sessions** is still running, or while **another process holds its write lease**.

A merely-opened session can be deleted; its in-memory copy lingers until DSH restarts.

> ⚠️ **Do not keep using a session after deleting it.** The in-memory copy still holds the log's file handle; messages sent before a restart are written into the deleted file — silently, and nowhere on disk.

### Compatibility

Zero dependencies, no build step, Windows / Linux / macOS. Verified on Windows; Linux and macOS are untested — please open an issue if something breaks.

### License

MIT © nickwu96
