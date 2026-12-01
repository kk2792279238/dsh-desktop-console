# DSH 桌面控制台

本地 dsh 的图形启停面板：深色终端风独立窗口，实时看日志，一键启停/重启/打开 Web 页面。

它不自己瞎猜怎么启动 dsh，而是**调用仓库里已有的 `launcher.ps1`**（也就是你桌面那个旧快捷方式背后的脚本），
所以构建检查、看门狗、整棵进程树的清理都和原来一致。

## 两种用法

| 方式 | 入口 | 说明 |
| --- | --- | --- |
| **安装版（推荐）** | 安装器 `dsh-desktop-console-<版本>-setup.exe` | 带卸载项、开始菜单与桌面快捷方式，支持覆盖升级；配置在 `%APPDATA%\DSH 桌面控制台\config.json` |
| 免安装 | `release/win-unpacked/DSH 桌面控制台.exe` | 解压即用，不加注册表、不建快捷方式；配置同样落在 `%APPDATA%` |
| 源码版 | 本目录 `启动控制器.bat` 或 `npm start` | 需要 Node.js 22.12 或更高版本；改了代码想立刻生效时用这个 |

默认安装到 `C:\Program Files\dsh-desktop-console`（electron-builder 对 perMachine 安装用 ASCII 目录名，
避免中文路径在脚本/CI 里出问题），安装后整目录约 357 MB（Electron 运行时占绝大部分），安装包 105 MB。

**配置只有一个位置**：`%APPDATA%\DSH 桌面控制台\config.json`。以前「管理员运行就写进 Program Files、普通用户运行就写进 AppData」
会产生两份互相打架的配置，现在统一到 AppData；首次启动时如果发现 exe 旁边有旧 `config.json`，会自动复制过去，不会丢配置。
确实需要绿色便携（配置跟着 U 盘走）时，用 `DSH 桌面控制台.exe --portable` 启动，此时才读写 exe 同目录（且要求该目录可写）。

源码版（`npm start` / `启动控制器.bat`）仍然读写本目录的 `config.json`，改代码时不用来回切换路径。

## 直接开始

双击 **DSH 桌面控制台** 快捷方式（安装版会建在桌面与开始菜单），或者直接运行
`release/win-unpacked/DSH 桌面控制台.exe`（免安装）。源码版则双击本目录的 `启动控制器.bat`；
首次会执行 `npm install`（需要联网，Electron 运行时约 350MB）。

打开后状态栏会立刻显示真实状态——**即使 dsh 是在别处（命令行、旧快捷方式、开机自启）启动的**，
它也能通过 `127.0.0.1:3080` 的监听者找到进程并显示 PID。

## 按钮做了什么

| 按钮 | 实际执行 |
| --- | --- |
| 启动 | `launcher.ps1 -Headless`：必要时先 `pnpm run build`，再后台静默起 node，等待端口就绪 |
| 停止 | `launcher.ps1 -Headless -Stop`：taskkill 整棵 dsh 进程树 + 残留看门狗，确认 3080 释放 |
| 重启 | `launcher.ps1 -Headless -Restart`：先停再起 |
| 取消命令 | 终止当前仍在执行的启动/停止/重启进程树（会二次确认） |
| 打开 Web 页面 | 优先从日志里取本次实例的 `?token=...` 地址并用系统浏览器打开 |
| 复制访问地址 | 把带 token 的地址写入剪贴板；找不到 token 时复制裸地址 |
| 检测更新 | 读取配置里的更新源清单，比较**控制台自身**版本；有新版时可下载安装（SHA-256 校验） |
| 更新 dsh | 比较 dsh 仓库的上游 `dsh-v*` 标签；确认后 stash 本地改动 → fetch → checkout → `pnpm install`，失败自动回滚 |

「检测更新」「更新 dsh」不再占主按钮位，统一收在右上角 `···` 菜单里——它们一个月点一次，不该和启停抢注意力。

「停止」「重启」只在配置了对应命令时可用；没配置时按钮会置灰，避免点了没反应。

## 界面怎么分组

窗口固定三段，从上到下按「看状态 → 做操作 → 读日志」排列：

| 段 | 内容 | 取舍 |
| --- | --- | --- |
| 状态栏 | 品牌、运行状态胶囊、PID、已运行时长、Web 地址与监听徽标 | 一眼判断「现在能不能用」，不夹杂任何按钮 |
| 操作栏 | 启动/停止/重启 成组 · 打开 Web/复制地址 · 开机自启开关 · `···` 菜单 | 主操作靠左、次操作居中、开关与低频操作靠右 |
| 配置行 | 只显示「启动命令 · 工作目录」摘要，点「修改」才展开 | 常驻高度从 3 行降到 1 行（32px），日志多出约 90px |
| 日志 | 筛选、时间戳、自动滚动、行数、导出、清空合并成一条工具栏 | 日志工具不再分散在上下两条栏 |

配置抽屉按「启动与停止 / 路径 / Web 与更新 / dsh 更新」四列分组，保存按钮就在抽屉里；
收起抽屉会放弃未保存的改动，避免界面上留着看起来已生效的值。`Ctrl+Enter` 保存，`Esc` 收起。

## 开机自启

操作栏右侧的开关控制「登录 Windows 时是否自动启动控制台」：

- **开**（绿色 + 「开」）：向 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 写入一条登录项，
  命令是 `"<安装目录>\DSH 桌面控制台.exe" --autostart`。登录后控制台自动打开，等首屏和端口探测完成后
  自动执行一次启动命令，也就是**开机后 dsh 自己就绪**。
- **关**（灰色 + 「关」）：删除该登录项，之后只在你手动打开时才会启动。
- **失败/不可用**（红色或「不可用」）：开发模式（`npm start`）下开关是禁用的——那时写登录项会指向
  `electron.exe`，开机只会弹个空壳；系统侧被组策略/安全软件拦截时状态显示为红色，并在提示条说明原因。

自启状态**只以系统登录项为准**，不额外存进 `config.json`：注册表被清理掉时开关会立刻回到「关」，
不会出现「配置说开着、其实没人启动」的两套真相。指向的 exe 被移动/卸载时开关会提示失效，重开一次即可修复。


## 状态判定

每秒探测一次 `127.0.0.1:3080`：

- 有人在听，且进程名是 `node.exe` → **运行中**（绿点），并从 `netstat` 反查 PID
- 有人在听，但进程名不是 `node.exe` → **端口被占用**（黄点），启动/停止/重启禁用，避免误杀别的程序
- 没人听 → **未运行**（灰点）

「观测时长」从控制台首次探测到该服务开始计时，不是进程的真实启动时间；控制台重启后会重新计时。
「启动」在运行中或端口被占用时是禁用的（避免 EADDRINUSE）。

## ⚠️ 注意

**点「停止」会真的结束正在运行的 dsh**——如果你此刻正在用 Web 界面（包括这个会话），会一起断掉。
这是它的本职功能，不是 bug。命令执行期间「停止」「重启」会被禁用；关闭窗口时如果还有命令在跑，会弹确认框。

## 日志怎么看

启动/停止命令的输出会按内容自动上色：

| 样子 | 含义 |
| --- | --- |
| 红色 | 真报错（`Error:`、`错误`、`失败`、`EADDRINUSE` 等） |
| 黄色 | 预警（`Warning`、`ExperimentalWarning`、`deprecated`） |
| 蓝色 | `[控制台]` 自己的动作（正在执行哪条命令、检测到 PID 等） |
| 浅蓝 | 命令自己打印的行（如 launcher 的 `[dsh] ...`） |
| 灰色 | 普通 stderr 信息（版本横幅、模型列表之类） |
| 暗灰 + `无害` | 已知无影响的 PowerShell 噪音（例如杀进程时对方已自行退出） |

- 顶部工具条支持子串筛选、时间戳开关（只影响显示）和一键导出（导出时自动把 `token=` 打码）。
- 日志里的 `?token=...` 会显示成 `token=***`，截图或粘贴日志前不必再手动处理；需要真实地址时用「复制访问地址」。
- 自动滚动只在你已经位于底部时生效，向上翻看时不会被新日志拽回底部。
- 中文乱码已处理：PowerShell 5.1 被重定向时按系统 OEM 代码页（中文 Windows 是 GBK）输出，
  现在会先按 UTF-8 校验，不合法就自动改按 GBK 解码，跨数据块的半个汉字也不会被劈开。

## 想换成别的项目？

界面上「启动命令 / 工作目录」是给任意命令用的，展开「高级」还能配「停止命令 / 重启命令 / Web 地址 / 更新源 / 日志文件」。
比如换成一个普通 Node 服务：

- 启动命令：`node server.js`
- 停止命令：留空则「停止」按钮置灰；需要停止时请配置停止命令，或手动结束对应进程
- Web 地址：`http://127.0.0.1:3000`（状态探测和打开页面都用它）
- 日志文件：留空即不 tail，只显示命令自身的 stdout/stderr

保存后写入当前配置文件（源码版是本目录的 `config.json`，打包版是 `%APPDATA%\DSH 桌面控制台\config.json`），下次打开沿用。
配置文件也支持 `env` 字段（`KEY=VALUE` 对象），用于给启动命令注入环境变量，目前需要手动编辑 JSON。

## 检测更新

`updateFeed` 支持两种写法：

| 写法 | 说明 |
| --- | --- |
| `github:kk2792279238/dsh-desktop-console` | 直接读 GitHub Releases 的最新版本（推荐；私有仓库需要令牌） |
| `https://…/update.json`、`file://…`、本地路径 | 读取自定义清单，相对路径按 `config.json` 所在目录解析 |

### GitHub 源

私有仓库的 Release 要认证。令牌只从两处读取，**不会**写进 `config.json`（配置文件会被复制、备份、转发）：

1. 环境变量 `DSH_GITHUB_TOKEN`（或 `GITHUB_TOKEN`）；
2. `%APPDATA%\DSH 桌面控制台\github-token.txt`，文件内只放一行令牌。

读的是 `releases/latest`，所以预发布版本不会被当成更新。启动 8 秒后会自动静默检查一次，有新版才写日志。

### 自定义清单

```json
{
  "version": "1.3.0",
  "notes": "这一版修了哪些问题",
  "downloadUrl": "https://example.com/dsh-desktop-console-1.3.0-setup.exe",
  "sha256": "64 位十六进制哈希",
  "size": 104857600
}
```

- `version` 必填，支持 `1.3.0`、`v1.3.0`、`1.3.0-rc.1` 这类写法。
- `downloadUrl` 必填才会提示下载；远程清单里的地址必须是 https（本机回环可用 http），指向本地文件会被拒绝。
- **`sha256` 决定能不能一键装**：有哈希才走「下载 → 校验 → 静默安装 → 自动重启」；
  没有哈希、或校验不通过，只打开下载页，不会执行任何 exe。
- 安装包上限 512 MB，超过直接拒收。

`node scripts/release.mjs` 会自动生成带 `sha256` / `size` 的 `update.json`，不需要手写。

## 更新 dsh 本体

「检测更新」管的是**控制台自己**的安装包；「更新 dsh」管的是**dsh 源码仓库**。两者是两条完全独立的链路。

前置条件只有一个：配置里的「dsh 仓库目录」（留空则用工作目录）必须是一个带 `origin` 的 git 仓库。

点「更新 dsh」会先做只读检测，然后告诉你：

- 上游最新的 `dsh-v*` 标签（按语义版本比较，`0.2.10` 不会排到 `0.2.9` 前面）
- 本地当前版本、提交号、是否 detached HEAD
- 本地有多少文件未提交 —— 这些会先 `git stash` 暂存，更新后自动重新应用

确认后执行：

```
git stash push -m dsh-console-update-<时间>   # 仅在本地有改动时
git fetch origin --tags
git checkout --detach dsh-v<目标版本>
pnpm install --frozen-lockfile
git stash apply → 成功则 drop，冲突则保留
```

任一步失败都会回滚到更新前的提交并恢复改动。**stash 恢复冲突时不会删 stash**，日志里会给出
`git stash show -p` 的查看命令 —— 宁可留一份让你决定，也不会把唯一一份改动丢掉。

两点要知道：

- 更新完需要点「重启」才生效（不会自动重启，避免打断正在跑的任务）。首次启动时 launcher 会因为
  构建产物版本不符而自动 `pnpm run build`，耗时比平时长。
- `--frozen-lockfile` 意味着上游 tag 里 lockfile 与 `package.json` 不一致时直接失败回滚，
  不会「静默装上另一套依赖」。

### 代理

git 走 https 访问 GitHub，网络受限时会失败。控制台按下面的顺序寻找出口，**任一可用就继续**：

1. 高级设置里的「git 代理」：`http://127.0.0.1:7897`、`127.0.0.1:7897`（自动补协议头）或 `direct`（强制直连）
2. 环境变量 `HTTPS_PROXY` / `HTTP_PROXY`
3. 留空时探测本机常见端口（7897、7890、10809、1080）
4. 以上都不通就直接连——代理挂了不会再让整个检查失败

注意 git 的 URL 级配置（`http.https://github.com.proxy`）优先级高于 `http.proxy`，
控制台会把这些键一并覆盖成选定的出口，所以你在「git 代理」里填的值一定生效。

## 目录结构

```
main.js               主进程编排：窗口 / 状态机 / 命令执行 / IPC / 更新
preload.js            contextBridge 安全桥
lib/util.js           纯函数：地址解析、token 打码、版本比较
lib/config.js         配置默认值、校验、原子写入、路径解析与迁移
lib/logbuf.js         日志环形缓冲与批量推送
lib/tailer.js         日志文件跟随（增量读取、断行处理）
lib/text-decoder.js   UTF-8 / GBK 流式解码
lib/probe.js          端口探测、PID 反查、进程名解析
lib/updater.js        更新源解析（GitHub Releases / 清单）、版本比对、下载地址白名单
lib/installer.js      下载安装包、SHA-256 校验、生成「退出后静默安装并重启」脚本
lib/dsh-update.js     dsh 仓库上游标签检测、本地改动统计、更新计划与回滚依据（只读状态 + 纯函数）
lib/autostart.js      开机自启：系统登录项读写、状态归一（含失效判定）、开发态拒绝
lib/window-state.js   窗口尺寸/位置记忆
renderer/             界面结构、样式与交互逻辑
test/                 单元测试（node --test）
scripts/release.mjs   一条命令：校验 → 构建 → 校验 exe 版本 → 生成 update.json →（可选）发 Release
scripts/smoke.mjs     端到端冒烟：真实启动应用并检查桥接口/日志/配置
scripts/verify-dsh-update.mjs  受控验证 dsh 更新：临时上游仓库跑「成功」与「失败回滚」两条路径
electron-builder.yml  打包与安装器配置（asar、NSIS、图标、产物命名）
build/                构建资源：app.ico、installer.nsh（升级时清理旧版残留）
.github/workflows/    打 tag 时在 windows-latest 上构建并存档产物
release/              构建产物（setup.exe / win-unpacked / update.json），不入库
config.json           你的配置（源码版默认在这里；安装版在 %APPDATA%）
update.json           本次版本的更新清单（由 release.mjs 生成）
启动控制器.bat        双击即用（源码态）
```

## 快捷键

| 按键 | 作用 |
| --- | --- |
| `Ctrl + F` | 聚焦日志筛选框 |
| `Ctrl + L` | 清空日志 |
| `Ctrl + E` | 导出日志 |
| `Ctrl + Enter` | 配置抽屉打开时保存配置 |
| `Esc` | 依次关闭 `···` 菜单 / 配置抽屉；都没开时清空筛选框 |

## 自检、测试与打包

```bash
npm run check     # 全部 JS 语法检查
npm test          # 单元测试
npm run verify    # 上面两步一起跑
node scripts/smoke.mjs                                          # 端到端：真实窗口 + 桥接口 + 日志 + 快捷键
SMOKE_EXE="release/win-unpacked/DSH 桌面控制台.exe" node scripts/smoke.mjs   # 对打包产物做同样检查

npm run build            # 安装包 + update.json → release/dsh-desktop-console-<version>-setup.exe
                         # 旧 win-unpacked 无法清理时自动改用独立输出目录，安装包仍复制到 release/
node scripts/verify-dsh-update.mjs   # 受控验证 dsh 更新链路（成功 + 失败回滚，14 项断言）
npm run build:publish    # 构建后上传 GitHub Release（需要 GITHUB_TOKEN）
node scripts/release.mjs --skip-tests --skip-build   # 只按现有产物重算 update.json
```

打包流程自带这些校验：`package.json` 版本必须在 `CHANGELOG.md` 里有对应小节；构建后读 exe 的资源版本，
必须等于 `package.json`；`app.asar` 必须存在且没有裸露的 `resources/app`；上传后用 GitHub 返回的
`digest` 与本地 sha256 交叉校验。

冒烟与 dsh 更新验证都用临时 `--user-data-dir` 和独立测试配置，不会写项目 `config.json` 或正式安装配置；
`DSH_TEST_CONFIG_PATH` 仅对源码测试生效，安装版会忽略。跑完自动结束测试进程。

### 代码签名（可选）

不配置证书时安装包没有签名，首次运行可能被 SmartScreen 拦一下。两种做法：

```powershell
# 1) 自签名（只对信任了你证书的机器有效）
powershell -ExecutionPolicy Bypass -File scripts/make-signing-cert.ps1
$env:CSC_LINK = "build\signing\codesign.pfx"; $env:CSC_KEY_PASSWORD = "dsh-console-local"
npm run build

# 2) 商业证书：把 .pfx 路径与密码设成同样的 CSC_LINK / CSC_KEY_PASSWORD 即可
```

## 已知限制

- 端口占用识别只按进程名 `node.exe` 判断；如果另一个 Node 程序占用了同一端口，仍可能被当作 dsh。
- 更新能自动安装的前提是清单/Release 提供了 `sha256`，且仓库可访问（私有仓库要配令牌）；
  否则只提示版本并打开下载页。安装过程会提权（NSIS 装到 Program Files），需要点一次 UAC。
- 未配置代码签名证书时，安装包在别的机器上仍会被 SmartScreen 提示「未知发布者」。
- dsh 更新依赖本机 `pnpm` 在 `PATH` 里；没有 pnpm 会在安装依赖那步失败并自动回滚（不影响仓库）。
- dsh 更新只跟随 `dsh-v*` 标签，不跟 master 分支的最新提交；想跟分支请手动 `git pull`。
- 本地改动与上游新版本冲突时，改动会保留在 `stash@{0}` 而不是自动合并 —— 冲突怎么解属于你的判断，控制台不替你决定。
- 状态探测只看 TCP 端口是否可连接，不代表 HTTP 一定通过鉴权（dsh 的根路径在没有 token 时返回 401）。
- 界面日志上限 2000 行（原来是 4000），超出后丢弃最早的；需要完整历史请用「导出日志」或查看原始日志文件。
- 没有托盘图标与开机自启；关窗即退出（dsh 本身不受影响）。
