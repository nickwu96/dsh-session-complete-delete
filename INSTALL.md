# 安装说明

本插件为纯源码，**不含依赖，也不需要 node_modules**，体积约 77 KB。

## 一、放到哪

把整个 `dsh-session-complete-delete` 文件夹放到任意位置，例如：

- Windows：`C:\Users\<你>\Documents\dsh-session-complete-delete`
- Linux / macOS：`~/dsh-session-complete-delete`

## 二、怎么装

DSH 的插件按 profile 安装。有两种方式，选一个：

### 方式 A：命令行（推荐）

```bash
# 进入你的 DSH profile 目录
# Windows: %USERPROFILE%\.dsh\profiles\desktop
# Linux/macOS: ~/.dsh/profiles/desktop
cd ~/.dsh/profiles/desktop

# 把 <插件路径> 换成你实际放的位置
pnpm add "link:/绝对/路径/dsh-session-complete-delete"
```

装完确认 profile 的 `package.json` 里出现了这两处：

```json
{
  "dependencies": {
    "dsh-session-complete-delete": "link:/绝对/路径/dsh-session-complete-delete"
  },
  "dsh": {
    "profile": {
      "bundles": [ "...", "dsh-session-complete-delete" ]
    }
  }
}
```

`dependencies` 决定包能不能被解析，`bundles` 决定它**要不要被加载**——两个都要有。

### 方式 B：界面里添加

DSH → 设置 → 插件 → 添加插件，填本地路径。

## 三、重启

Host 侧的代码（`index.js`）**必须重启 DSH 才生效**，界面里刷新页面没用。

重启后鼠标移到会话行 → 点右侧 **⋯** → 应该能看到红色的 **彻底删除本会话**，位置在「归档」上方。

## 四、Linux / macOS 注意事项

- 代码已经把路径分隔符写成交叉平台安全的（用 `node:path`，客户端按实际分隔符拆分），**不需要改代码**。
- 目前**仅在 Windows 上完整验证过**。如果菜单不出现或删除报错，欢迎在仓库里提交 Issue，附上界面上的报错原文和 DSH 版本。
- 删除接口只接受本机连接（`127.0.0.1` / `::1`），并额外要求自定义请求头，与平台无关。

## 五、文件清单

```
dsh-session-complete-delete/
├── package.json        插件清单（名称、作者、bundle 声明）
├── cordis.patch.yml    把插件插入 DSH 的 Loader 行
├── index.js            Host 侧：删除逻辑 + 回环路由（需要重启）
├── client.js           客户端：菜单项 + 确认框
├── icon.svg            插件图标
├── locale/
│   ├── en.json         插件描述（英文）
│   └── zh.json         插件描述（中文）
├── docs/
│   ├── DETAIL.zh.md    插件详情页内容（中文，一行预览图）
│   ├── DETAIL.en.md    插件详情页内容（英文）
│   └── preview.svg     界面预览
└── tests/              Host / 客户端两套回归测试
```

## 六、这插件做什么

在会话行的「⋯」菜单里加一项「彻底删除本会话」，一次性清掉：

- 本机会话日志文件（`session.v4.jsonl.zstd`）及其所在会话文件夹
- 投影缓存记录
- 工作区里的会话条目、归档与置顶记录
- 搜索索引（由 DSH 自行对账）
- 该会话的子代理会话

与「归档」的区别：归档只是收起来，日志还在；彻底删除是连文件一起删掉，**不可撤销**。

会被拒绝的情况有三种：会话**正在回复中**、它的**子代理仍在运行**、或**另一个进程持有它的写入权**。仅仅打开过、没在跑的会话可以正常删。
