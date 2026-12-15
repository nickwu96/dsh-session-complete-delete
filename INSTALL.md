# 安装说明

纯源码，不含依赖，不需要 `node_modules`。功能与删除范围见 [README.md](README.md)。

要求 **DSH 0.2.3+**（0.3.0 亦可）：路由鉴权依赖 0.2.3-alpha.1 起提供的 `auth` 字段。

## 一、安装

### 从 npm（推荐）

```bash
# web / desktop 换成你的 profile 名
dsh plugin --profile web add dsh-session-complete-delete
```

### 从 GitHub（最新提交）

```bash
dsh plugin --profile web add github:nickwu96/dsh-session-complete-delete
```

### 从本地目录

```bash
# 把 /绝对/路径 换成插件所在位置
pnpm add "link:/绝对/路径/dsh-session-complete-delete"
```

### 在界面里添加

DSH → 设置 → 插件 → 添加插件，选本地目录。

## 二、确认会被加载

profile 的 `package.json` 里两处都要有：

```json
{
  "dependencies": {
    "dsh-session-complete-delete": "1.4.0"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-session-complete-delete"]
    }
  }
}
```

`dependencies` 决定能否解析，`dsh.profile.bundles` 决定是否加载。只装依赖不写 `bundles`，插件装了但不会被加载，菜单里不会出现这一项。

## 三、重启

Host 侧代码（`index.js`）只在启动时装载，**必须重启 DSH**，刷新页面不够。

重启后鼠标移到会话行 → 点右侧 `⋯` → 应能看到红色的 **彻底删除本会话**，位置在「归档会话」上方。

## 四、平台

Windows / Linux / macOS 共用一份代码：Host 侧用 `node:path`，客户端按实际分隔符拆分路径，不需要改代码。删除接口只接受本机连接（`127.0.0.1` / `::1`）并额外要求自定义请求头，与平台无关。

各平台的实测情况见 README 的「兼容性与实测」。

## 五、文件清单

```
dsh-session-complete-delete/
├── package.json        插件清单（名称、bundle 声明、客户端注入）
├── cordis.patch.yml    把插件插入 DSH Loader 的一行补丁
├── index.js            Host 侧：删除逻辑 + 回环路由（改动需重启）
├── client.js           客户端：菜单项 + 确认框
├── restart.js          重启规划（systemd / 直接启动 / Desktop / 容器分流）
├── restart-helper.js   脱离终端的替代进程助手
├── icon.svg            插件图标
├── locale/
│   ├── en.json         插件描述（英文）
│   └── zh.json         插件描述（中文）
├── docs/
│   ├── DETAIL.zh.md    插件详情页（中文）
│   ├── DETAIL.en.md    插件详情页（英文）
│   ├── preview-menu.png    会话行菜单截图
│   └── preview-dialog.png  确认框截图
├── tests/              Host / 客户端 / 重启规划三套回归测试
├── CHANGELOG.md
├── README.md
└── LICENSE
```
