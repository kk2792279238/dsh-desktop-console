# 变更记录

版本号遵循语义化版本（`主.次.修订`）。每个版本的「验证」小节记录当次实际执行过的检查，不是计划项。

## 1.3.0 · 2026-11-29

这一版收口审查清单里的 P1（发布与版本工程）：把「手工拼装目录」换成可复现的安装器，
把版本号收敛成单一来源，并让「检测更新」真的能下载、校验、安装。

### 打包与安装

- 引入 electron-builder + NSIS：`npm run build` 一条命令产出 `release/dsh-desktop-console-1.3.0-setup.exe`。
  安装后有卸载项、开始菜单与桌面快捷方式，支持覆盖升级与自选安装目录。
- asar 打包：`config.json`、`test/`、`scripts/`、`dist/` 不再进包，源码不再以明文目录落在
  `resources/app`（1.1.x 的安装目录里源码是可随手改的）。
- exe 资源版本由 `package.json` 注入（FileVersion / ProductVersion 均为 1.3.0），
  不再出现「属性面板 1.0.0.0、应用内 1.1.0」的漂移。
- 升级时自动清理 1.1.x 手工目录残留（`resources/app`、`debug.log`、`version`、旧 `LICENSE`），
  同一安装目录只保留一套代码。
- 安装包体积从 356.8 MB（整目录拷贝）降到 105.3 MB（NSIS 压缩 + 去掉未使用文件），安装后占用约 330 MB。

### 更新

- 新增 `github:owner/repo` 更新源：直接读 GitHub Releases 最新版本，私有仓库用令牌访问。
- 支持应用内安装：下载安装包 → 校验 SHA-256 → 控制台退出 → 静默安装 → 自动重新打开；
  安装失败或用户在 UAC 点取消时，脚本会重新拉起当前版本，不会把人留在没有窗口的状态。
- 清单里没有 `sha256` 时拒绝自动安装，退回「打开下载页」，不给「运行来路不明 exe」留口子。
- 启动 8 秒后静默检查一次更新，有新版才写日志，不弹窗打扰。
- 令牌只从环境变量 `DSH_GITHUB_TOKEN` 或 `%APPDATA%\DSH 桌面控制台\github-token.txt` 读取，
  不写进 `config.json`（配置文件会被复制、备份、转发，令牌不该跟着跑）。

### 工程化

- `scripts/release.mjs`：校验 → 构建 → 校验 exe 元数据 → 计算哈希 → 生成 `update.json` → 可选发布 Release；
  上传后还用 GitHub 返回的 `digest` 与本地 sha256 交叉校验。
- `scripts/pack.mjs` 退役（已被 electron-builder 取代，不再维护第二条打包路径）。
- GitHub Actions：推送 `v*` 标签或手动触发时，在 windows-latest 上跑 `npm run verify` + 构建，产物存档为 artifact。
- 可选代码签名：设置 `CSC_LINK` + `CSC_KEY_PASSWORD` 即自动签名；`scripts/make-signing-cert.ps1`
  可生成自签名证书（需手动导入受信任根，仅适合自己机器）。

### 验证

- `npm run verify`：语法检查 12 个文件 + 53 项单元测试全绿（新增 GitHub 源解析、资产挑选、sha256 归一、
  下载哈希校验失败回滚、安装脚本生成等 13 项）。
- `node scripts/smoke.mjs`：源码态与打包产物均通过——版本 1.3.0、真实探测到 dsh 运行中、桥接口可用、
  日志 3/3 行一致、配置落在 userData（未写进安装目录）。
- 安装包 `dsh-desktop-console-1.3.0-setup.exe`：105.3 MB，`FileVersion=1.3.0`，`app.asar` 仅 17 个文件，
  不含 `config.json` / `test` / `scripts`。
- 本机实机升级（1.1.0 → 1.3.0）：静默安装到 `C:\Program Files\dsh-desktop-console`，
  桌面与开始菜单快捷方式、卸载项（1.3.0）均生成；启动后 `v1.3.0`、配置落在
  `%APPDATA%\DSH 桌面控制台\config.json`、真实探测到 dsh 运行中、启动 8 秒后的自动更新检查返回「已是最新版本」。



## 1.2.0 · 2026-11-29

这一版的目标是「不改变任何既有功能的前提下，把稳定性、安全性和响应速度补齐」，对应审查清单里的 P0 全部与 P2 主要项。

### 新增

- 崩溃自愈：监听渲染进程退出（`render-process-gone`）与首屏加载失败（`did-fail-load`），异常时自动重载；
  1 分钟内连崩 3 次则停止重载并提示，避免无限刷新。
- 错误日志：未捕获异常、未处理的 Promise 拒绝、preload 报错、启动失败都会写入
  `%APPDATA%\DSH 桌面控制台\logs\console-error.log`（超过 1 MB 自动轮转为 `.1`），启动失败时同时弹窗给出路径。
- 单实例、配置路径、状态探测的行为说明会在日志里留痕（例如「配置已迁移到 …」）。
- 窗口尺寸/位置记忆（`window-state.json`），换显示器后会校正回可见区域。
- 键盘快捷键：`Ctrl+F` 筛选、`Ctrl+L` 清空、`Ctrl+E` 导出、`Esc` 清空筛选。
- 日志计数改为「可见 / 总数」，筛选时能看出被过滤掉多少行。
- 工程化：`npm run check` / `npm test` / `npm run verify`、`scripts/smoke.mjs`（端到端冒烟）、
  `scripts/pack.mjs`（可复现打包）。

### 修复

- **旧 token 导致 401**：dsh 被外部重启后 PID 变化，但缓存的 token 仍被优先使用，「打开 Web 页面」会打开失效地址。
  现在 PID 变化即清空 token 并从日志重新提取，同时在日志里提示「已重置访问 token」。
- **命令结束后状态滞后**：原本探测命中「状态未变」后会节流 30 秒，导致刚点完启动仍显示「未运行」。
  现在命令退出、切回窗口、保存配置后都会强制核验一次。
- **配置两份分叉**：打包版原来按「安装目录是否可写」决定配置位置，管理员运行与非管理员运行会各写一份。
  现在固定 `%APPDATA%\DSH 桌面控制台\config.json`，首次启动自动迁移旧文件；`--portable` 才回到 exe 同目录。
- **`flush()` 丢定时器句柄**：手动刷新后原定时器无法清理，会让进程白等一个周期（测试里表现为 100 秒不退出）。
- 安装包不再内置 `config.json`，避免把开发机的绝对路径分发给别人（打包脚本会主动剔除）。

### 安全加固

- 拦截界面跳转、新窗口与 webview 附加请求（`will-navigate` / `setWindowOpenHandler` / `will-attach-webview`），
  拖入文件不会再让渲染进程离开本页面。
- 全部 IPC 接口校验调用来源，非本应用主框架的调用一律拒绝并留痕。
- 更新链路：远程清单必须是 https（本机回环可用 http），其 `downloadUrl` 只接受 https 且拒绝指向本地文件；
  清单 `notes` 会过滤控制字符后截断，避免把转义序列塞进弹窗。

### 性能

- 探测节拍自适应：未运行时 1 秒、运行中 2 秒（原固定 1 秒）；`netstat`/`tasklist` 核验的 30 秒节流改为 10 秒 TTL，
  且关键动作后强制刷新。
- 日志筛选不再重建 DOM：预先存小写文本，筛选只切换 `hidden`；界面日志上限从 4000 行降到 2000 行。
- token 扫描从「主线程同步读 1 MB × N 文件」改为异步读取，并按 `mtime`/`size` 缓存结果。
- 主进程从单文件 1261 行拆成 `main.js` + 8 个 `lib/` 模块，纯逻辑可单测。

### 验证

- `npm run check`：11 个 JS 文件语法检查通过。
- `npm test`：40 项用例通过（配置归一化与迁移、版本比较、更新地址白名单、日志缓冲与洪水丢弃、GBK/UTF-8 跨块解码），耗时 1.8 s。
- `node scripts/smoke.mjs`（源码态）：版本 1.2.0、检测到 dsh 运行中（真实端口探测）、桥接口可用、
  日志行数与 DOM 行数一致（21/21）、`saveConfig` 成功、`Ctrl+F` 生效。
- `SMOKE_EXE=… node scripts/smoke.mjs`（打包产物）：版本 1.2.0、配置落在临时 userData 而非安装目录、日志渲染与桥接口正常。
- `node scripts/pack.mjs`：产出 `dist/DSH 桌面控制台-1.2.0/`，356.8 MB，目录内不含 `config.json`。

## 1.1.0

- 初始版本：Electron 三层架构、端口探测、命令执行与取消、日志跟随与分级着色、token 提取、更新检测。
