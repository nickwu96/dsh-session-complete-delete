# dsh-session-complete-delete

[中文](#中文) | [English](#english)

给 DeepSeek Harness（DSH）的会话行菜单加一项 **彻底删除本会话**，把这段对话在本机的**全部**落盘痕迹一次清掉。

DSH 自带的「归档」只是把会话从侧边栏收起来，日志文件永远留在磁盘上。这个插件管的是**删除**。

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
dsh plugin --profile <你的 profile> add github:nickwu96/dsh-session-complete-delete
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

**`dependencies` 决定能否解析，`bundles` 决定是否加载**，两个都要有。

### 重启

Host 侧代码只在启动时装载，**必须重启 DSH**，刷新页面不够。

## 用法

1. 鼠标移到侧边栏的会话行，点右侧 `⋯`
2. 选 **彻底删除本会话**
3. 确认框会列出**将会删除的 2 项**：会话文件夹和它里面的会话文件，两条完整绝对路径都给出（附文件大小），另外显示所属工作区、会一起删除的子代理会话数量
4. 点 **永久删除**

删除成功后该行立即从侧边栏消失，搜索也再查不到这段对话。

## 安全设计

- **两阶段确认**：先 `describe` 取到精确的删除计划（路径、大小、级联数量），用户看到真实目标后才出现破坏性按钮；请求未到时只显示「取消」
- **取消按钮持有初始焦点**，误按回车不会删除
- **焦点陷阱 + Esc 关闭 + 焦点归还**，纯键盘可用
- **回环路由 + 自定义请求头**：写操作要求 `x-session-complete-delete: 1`，跨站表单无法伪造
- **路径校验**：会话 id 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$`，只接受 `<root>/sessions/<project>/<id>` 形状的路径，绝不动会话根目录及以上
- **先清账目再删文件**：工作区登记先摘除，磁盘删除失败也不会留下「已隐藏但未删除」的幽灵条目

## 什么情况下删不了

只有一种：**这个会话正在回复中**（一轮对话还没结束）。确认框会说明原因并只给「关闭」。

**会话在应用里打开过，不影响删除。** DSH 会把打开过的会话常驻内存直到应用重启，但「打开过」不等于「正在使用」。插件只按「是否真的在跑」判断。

删除一个打开过的会话时，磁盘文件与记录会被清除，但内存里那份副本要等重启 DSH 才消失；确认框在成功后会把这点说明白。

## 兼容性

- **DSH**：依赖 `sessions`、`sessionPersistence`、`workspaceRegistry`、`webServer`、`agents`、`storageDomain`，均来自 DSH 基础 bundle，无额外依赖
- **平台**：Windows / Linux / macOS 同一份代码。路径处理用 `node:path`，前端按实际分隔符拆分
- **依赖**：零第三方依赖，免构建
- **实测**：**Windows** 上完整验证过（菜单、确认框、级联删除、磁盘核对）。**Linux / macOS 未实机验证**，如遇问题请开 issue

## 已知限制

- 删除**不可撤销**
- 只覆盖 DSH 自己管理的落盘位置；你在工作目录里由该会话生成的普通文件不会被删除
- 第三方插件自建的缓存不在清理范围内（例如 `dsh-context` 的统计缓存），那些由各自插件管理

## 开发

```
index.js          Host 半：删除逻辑 + 回环路由
client.js         客户端：菜单项 + 确认框
cordis.patch.yml  插入 DSH Loader 的补丁
locale/           插件描述（zh / en）
docs/DETAIL.md    详细说明
```

## License

MIT © Nick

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
dsh plugin --profile <profile> add github:nickwu96/dsh-session-complete-delete
```

Or link a local checkout with `pnpm add "link:/abs/path"` and make sure the package appears in **both** `dependencies` and `dsh.profile.bundles` of the profile's `package.json`. Then **restart DSH** — the Host half loads at startup only.

### Safety

Two-phase confirmation (a `describe` plan first, the destructive button only once the exact targets are known), Cancel holds initial focus, focus trap, Esc to close, CSRF header on the write endpoint, strict session-id validation, and workspace bookkeeping dropped before files are removed.

Only a **running** session is refused. A merely-opened session can be deleted; its in-memory copy lingers until DSH restarts.

### Compatibility

Zero dependencies, no build step, Windows / Linux / macOS. Verified on Windows; Linux and macOS are untested — please open an issue if something breaks.

### License

MIT © Nick
