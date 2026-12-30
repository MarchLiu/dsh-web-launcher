# @mars.liu/dsh-web-launcher

从 DSH Desktop 内管理**独立的 CLI `dsh web` 服务**（即 `~/.dsh` 下、通常监听
`127.0.0.1:3080` 的那个 web GUI），提供启动 / 停止 / 重启 / 状态 / 日志，并在面板
上**始终保留当前访问地址**（含 `?token=`），方便随时重新进入。

支持 **macOS / Linux / Windows**：启动命令、PATH、环境变量、停止方式、进程与端口探测
全部按平台选择（见「配置：平台默认值 + 安装覆盖」），任何安装都可以用自己的配置或
`DSH_WEB_MANAGER_*` 环境变量覆盖这些默认值。

## 安装

在 DSH Desktop 的设置 → Plugins 中按 npm 包名安装
`@mars.liu/dsh-web-launcher`，或让 Desktop 里的 agent 用 `plugin_manager`
的 `install_bundle` 安装该包名。

## 能力

| 入口 | 说明 |
|---|---|
| Agent 工具 `dsh_web` | `status` / `start` / `stop` / `restart` / `logs` / `check-update`，返回 JSON |
| 侧边栏面板图标 + 中央面板 | 实时状态、常驻访问地址卡片（复制 / 打开）、按钮操作、日志查看器（过滤 / 自动刷新）、降级提示 |
| HTTP API（仅本机同源） | `/dsh-web-manager/api/{health,status,logs,start,stop,restart,check-update}` |

## 更新检查（check-update）

面板按钮「检查更新」与 `dsh_web` 的 `check-update` 动作比较**实际生效的 dsh CLI**
与 npm registry 上的最新版本，给出三态结论：

| 状态 | 徽标 | 含义 |
|---|---|---|
| `up-to-date` | 绿色「已是最新」 | 当前版本不低于 registry 的 `dist-tags.latest` |
| `update-available` | 琥珀色「有新版本」 | registry 上有更新版本，卡片给出 `npm install -g @deepseek-ai/dsh@latest` |
| `check-failed` / `unknown-current` | 灰色「检查失败 / 版本未知」 | 网络/registry 失败，或无法解析本地版本——不影响服务运行 |

- **版本从生效的可执行文件解析**：优先取 spawn 命令里的 `dsh` 路径，再按隔离环境
  PATH 跑 `which dsh`，最后看监听进程的命令行；对 Homebrew 软链
  （`/opt/homebrew/bin/dsh -> …/@deepseek-ai/dsh/lib/bin.js`）先 `realpath` 再向上找
  所属包的 `package.json` 读版本，读不到才回退 `<exe> --version` 的输出。所以哪怕
  web 进程 PATH 指向别处，也不会拿 Desktop 自己的 dsh 版本充数。
- **缓存 5 分钟**：结果按目标缓存（`cached: true` 表示命中），面板冷启动复用缓存，
  避免每次 status 都打 registry；面板按钮与 `force=true` 强制刷新。检查失败的结果
  同样被缓存——狂点按钮不会对失联的网络形成重试风暴。
- **注册表可配**：`npmPackage`（默认 `@deepseek-ai/dsh`）与 `npmRegistry`、
  `registryTimeoutMs` 可在 config 中覆盖，方便私有 mirror。

结果字段：`state`、`currentVersion`、`latestVersion`、`updateAvailable`、
`executable` / `packageDir`（解析到的二进制与包目录）、`checkedAt`、`cached`、
`error`。`status` 里也会附带最近一次缓存结果的摘要（`update` 字段，未检查过为 null）。

注意：升级 CLI 后必须**重启**托管进程才会生效——这正是面板把重启按钮放在旁边的原因。

## 入口地址（重入）

面板顶部有一张常驻的访问地址卡片：URL 可点击、可一键复制，右侧按钮直接打开
Web UI。它不会因为日志变长、Desktop 重启或服务停止而消失。

- **找得到**：启动日志里的 `?token=` 行可能被大量输出挤到很远处（旧实现只看最后
  300 行，服务跑一阵后地址就丢了）。现在从日志末尾按 1 MB → 4 MB → 16 MB 逐步扩大
  扫描窗口，找到为止。
- **是真的**：候选地址必须与配置的 host/port 一致，并且真的被服务接受——`dsh web`
  对有效 token 返回 `303`（并下发会话 cookie），对过期 token 返回 `401`。一次有效交换
  会让服务端登记一次浏览器登录，所以每个「服务器进程 + 地址」只在发现时验证一次并
  缓存结果；后续状态轮询不再重复交换，重启换了 pid/token 才会重新验证。这样既能发现
  重启后的新地址，也不会让服务端凭据账本随轮询增长。
- **记得住**：验证通过的地址写入
  `~/.dsh/run/dsh-web-manager-<port>.entry.json`（`entryFile` 可配置）。Desktop 重启、
  日志轮转、服务停止后都还能读到；它不是 pid 文件，**不参与进程身份判断**。
- **状态诚实**：卡片徽标区分「有效」（绿色）、「未验证」（琥珀，服务在监听但地址尚未
  被确认）、「已离线」（灰色，保留上次地址供参考）。服务停止时仍显示上次地址，但会
  明确提示该 token 已失效，重新启动后会换成新地址。

`status` / `start` / `restart` 的结果新增四个字段：

| 字段 | 含义 |
|---|---|
| `readyUrl` | 当前（或最近一次）访问地址，含 `?token=` |
| `readyUrlLive` | 该地址是否已被当前监听的服务器验证通过（每个进程只验证一次） |
| `readyUrlSource` | `entry`（来自记忆文件）或 `log`（本轮从日志发现） |
| `readyUrlAt` | 该地址被首次记录的时间（ISO 字符串） |

## 状态颜色

侧边栏图标、面板状态点和状态徽标按同一状态着色，扫一眼就能区分：

| 状态 | 颜色 | 判定 |
|---|---|---|
| 运行中 | 绿色 | 端口有监听，且是本插件拉起的进程或可识别的 `dsh web` |
| 已停止 | 灰色 | 没有监听，也没有失败记录 |
| 启动失败 | 红色 | 最近一次 `start` 没成功（`profile-missing` / `spawn-failed` / `ready-timeout` / 进程启动后退出等），或自己拉起的进程已退出 |
| 外部进程 / 执行中 | 琥珀色 | 端口被外部 `dsh web` 占用，或按钮操作正在进行 |

`status` 里新增两个字段：`state`（`running` / `stopped` / `failed` / `foreign`）和
`failure`（失败原因、详情、退出码）。失败记录保存在 Host 进程内存中，所以一次失败的
`start` 即使没有留下任何进程，面板也会保持红色并显示原因；再次启动成功、观察到服务已
在运行、或按下停止（包括本来就没在运行）都会清除它。Desktop 重启后内存记录不保留，
此时没有监听就显示为「已停止」。

## 环境隔离（与 Desktop）

spawn 出的 web 进程：

- `detached`（POSIX 上是 setsid，Windows 上是新进程组 + 隐藏控制台
  `windowsHide`），Desktop 退出、插件重载都不会杀掉它；
- 环境变量**逐项构造**，`process.env` 不会被整体继承——`DSH_PROFILE` /
  `DSH_SESSION_ID` / `DSH_WEB_URL` / `DSH_SHELL` / `NODE_COMPILE_CACHE` / Desktop
  的 bin 目录一概不带。按平台下发：
  - 两个平台都有：`HOME`、`PATH`、`DSH_HOME`、`LANG`、`TERM`；
  - macOS / Linux 额外只有 `SHELL`（默认 `/bin/zsh`、`/bin/bash`）；
  - Windows 额外有 `USERPROFILE`、`SystemRoot`、`ComSpec`、`PATHEXT`、`TEMP`/`TMP`、
    `APPDATA`、`LOCALAPPDATA`、`USERNAME`、`ProgramFiles` 一族（缺了这些，Node 子进程
    找不到系统工具），并且**不下发 `SHELL`**。
  只有两项是**派生**而来的，别当成硬隔离：
  - `PATH` = `pathPrefix` + 从 Desktop 的 PATH 里剔除 `dsh-desktop` / `desktop.app`
    段后的剩余部分（去重后拼接，分隔符按平台 `;` / `:`，所以 Homebrew、pnpm 等用户
    路径仍在）；
  - `LANG` 沿用 Desktop 的取值（缺失时 `en_US.UTF-8`）；`TERM` 固定。
  面板上会展示实际下发的 env key 列表与实际 PATH 头三段；
- `cwd` 为 web profile 目录，**必须已存在**：缺失时 `start` 直接返回
  `profile-missing`，不会替你新建一个空 profile 把失败推迟到不可读的启动错误；
  stdout/stderr 追加到日志文件；
- 只会停「自己拉起的进程」或命令行确实匹配 `dsh web` 的外部监听进程：macOS / Linux
  用 `SIGTERM` → `SIGKILL`，Windows 用 `taskkill /T` → `taskkill /T /F`（无窗口的控制台
  进程不会被优雅关闭，所以 Windows 的默认 grace 只有 3 秒）；`stop` 结果里的
  `killMethod` 会说明实际用了哪一种。

## 进程识别与接管（安全边界）

`looksLikeDshWeb()` 按 **argv** 判断，不是「同时出现 dsh 和 web」的宽松匹配：

- 某个 token 的 basename 必须是 `dsh` / `dsh.js` / `dsh.cjs` / `dsh.mjs`，或 Windows 的
  npm shim（`dsh.cmd` / `dsh.ps1` / `dsh.exe` / `dsh.bat`）；**或者**是
  `bin.js` / `bin.cjs` / `bin.mjs` —— 后者必须位于 `…/node_modules/@deepseek-ai/dsh/`
  或 `…/@deepseek-ai/dsh/lib/` 下，因为 Windows 上 npm 安装的启动行是
  `node …\@deepseek-ai\dsh\lib\bin.js web --no-open`，命令行里没有 `dsh` 这个词；
- 它之后第一个非 flag 参数必须是 `web`。

于是 `dsh web --no-open`、`node …/bin/dsh web`、`node …/dsh.js --verbose web`、
`node …\@deepseek-ai\dsh\lib\bin.js web`、`dsh.cmd web` 通过；而
`dsh-desktop … web`、`dsh-web-manager … web`、`node …\dsh-web-launcher\index.js web`、
任意目录下的 `bin.js`、`dsh serve --name web` 以及 Desktop 自身进程都不会被误杀。
**宁可拒绝接管（false negative），也不误杀**
——外部进程接管被拒只是少一个便利，误杀是事故。

自己拉起的进程另有两重身份证据，因此不受上面这条限制：

- pid 文件里的 pid 仍存活；
- 该 pid 就是目标端口的监听者（pid 记录 + 端口归属）。

所以即使启动命令的 argv 特殊到 `looksLikeDshWeb` 不认，也不会被当成外部进程。
反过来，外部进程若写成 `dsh --log-level debug web`（`dsh` 后跟带值的全局 flag），
会被判为不匹配而**拒绝接管**；需要时先手动停掉那个实例。

## 降级与失败路径

- **进程/端口探测不可用**（缺失 / 被沙箱拒绝 / 超时）：macOS 和 Linux 上是 `ps` 与
  `lsof`（回退 `ss`、`netstat`），Windows 上是 PowerShell 的 `Win32_Process` 查询与
  `netstat -ano`（回退 `Get-NetTCPConnection`）。缺哪个能力就只降级哪个：
  `degraded: ['process-inspection']` / `['port-inspection']`，`status` 不会整个 500，
  面板显示黄色提示条；此时接管外部进程一律拒绝（fail closed），启动/停止自有进程仍可用。
- **快速失败**：profile 缺失 → `profile-missing`；命令不存在或被拒 →
  `spawn-failed`（`error` 事件一到就返回，不再空等 90s 就绪窗口，并清掉无效 pid 记录）。
- **pid 文件写不进去**：只降级为「无法标记 managed」，不影响已经起来的服务。

## 配置：平台默认值 + 安装覆盖

三层，优先级从高到低：**插件 `config`（`cordis.patch.yml`）> `DSH_WEB_MANAGER_*` 环境变量 >
平台默认值**。某层给出一个值，它就是最终值——包括 `''`（例如 `pathPrefix: ''` 表示不加前缀）
和 `false`；只有类型不对时才会落到下一层。`status.config.sources` 逐字段回报谁赢了
（`config` / `env` / `platform`），面板「启动命令」那一行后面也会标注来源。

### 平台默认值

|  | macOS | Linux | Windows |
|---|---|---|---|
| 启动命令 | 探测 `/opt/homebrew/bin/node` + `/opt/homebrew/bin/dsh`，再回退 `/usr/local/bin`、`process.execPath` | 探测 `/usr/local/bin`、`/usr/bin`，再回退 `process.execPath` | `%ProgramFiles%\nodejs\node.exe` + `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\lib\bin.js` |
| `pathPrefix` | 命令里 node 所在的目录（homebrew → `/opt/homebrew/bin`） | `/usr/local/bin` | node 所在目录（通常 `C:\Program Files\nodejs`） |
| 都没探测到时 | `dsh web --no-open`（走 PATH） | 同左 | 同左 |
| `shell` | `/bin/zsh` | `/bin/bash` | 不下发（用 `ComSpec`） |
| PATH 分隔符 | `:` | `:` | `;` |
| 优雅停止窗口 `graceMs` | 12000 | 12000 | 3000 |
| 停止手段 | `SIGTERM` → `SIGKILL` | 同左 | `taskkill /T` → `taskkill /T /F` |
| 进程命令行 | `ps -p <pid> -o command=` | 同左 | PowerShell `Get-CimInstance Win32_Process`（缓存 15s） |
| 端口监听者 | `lsof` → `ss` → `netstat` | 同左 | `netstat -ano` → `Get-NetTCPConnection` |
| `entryFile` 权限 | `chmod 0600` | 同左 | `icacls /inheritance:r /grant:r <user>:F`（尽力而为） |

两个容易踩的点：Electron 里 `process.execPath` 是 Desktop 二进制而不是 node，所以 Electron
运行时不会拿它拼启动命令；Windows 的 npm shim（`dsh.cmd`）不能直接 spawn，所以默认命令显式
写成 `node …\@deepseek-ai\dsh\lib\bin.js` 形式。

### 插件 `config`（`cordis.patch.yml` 的 `config` 字段，全部可选）

```yaml
    name: dsh web                     # 面板/结果里显示的名字
    host: 127.0.0.1                   # 探测与监听判定的地址
    port: 3080
    dshHome: ~/.dsh                   # 默认取宿主自己的 DSH_HOME，再回退 ~/.dsh
    profileDir: ~/.dsh/profiles/web   # 必须已存在
    logFile: ~/.dsh/logs/dsh-web-3080.log
    pidFile: ~/.dsh/run/dsh-web-manager-3080.pid
    entryFile: ~/.dsh/run/dsh-web-manager-3080.entry.json  # 记住最近验证过的入口地址
    command: ['C:\Program Files\nodejs\node.exe', 'C:\Users\me\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js', web, --no-open]
    pathPrefix: ''                    # '' 是有效覆盖：不加前缀
    shell: /bin/zsh                   # 仅 POSIX 生效
    extraEnv: {}                      # 额外注入的环境变量（字符串值），与 env 层按 key 合并
    allowForeignTakeover: true
    readyTimeoutMs: 90000
    graceMs: 3000                     # 优雅停止窗口，超时后强杀
    npmPackage: '@deepseek-ai/dsh'    # 更新检查比较的包名
    npmRegistry: https://registry.npmjs.org  # 更新检查的 registry，可换私有 mirror
    registryTimeoutMs: 8000           # registry 探测超时（毫秒）
```

只改「用哪个 node / 哪个 dsh」时写 `command` + `pathPrefix` 就够，其余默认值跟着命令推导；
只想挪端口或路径时只写那一项。

### 环境变量（给不便改 YAML 的安装方式）

| 变量 | 作用 |
|---|---|
| `DSH_WEB_MANAGER_COMMAND` | JSON 数组，如 `["C:\\Program Files\\nodejs\\node.exe","…\\@deepseek-ai\\dsh\\lib\\bin.js","web"]` |
| `DSH_WEB_MANAGER_PORT` / `DSH_WEB_MANAGER_HOST` / `DSH_WEB_MANAGER_NAME` | 端口、地址、显示名 |
| `DSH_WEB_MANAGER_DSH_HOME` / `DSH_WEB_MANAGER_PROFILE_DIR` / `DSH_WEB_MANAGER_LOG_FILE` / `DSH_WEB_MANAGER_PID_FILE` / `DSH_WEB_MANAGER_ENTRY_FILE` | 路径字段 |
| `DSH_WEB_MANAGER_PATH_PREFIX` / `DSH_WEB_MANAGER_SHELL` | PATH 前缀与 shell |
| `DSH_WEB_MANAGER_GRACE_MS` / `DSH_WEB_MANAGER_READY_TIMEOUT_MS` | 时间窗口 |
| `DSH_WEB_MANAGER_ALLOW_FOREIGN_TAKEOVER` | `0`/`false`/`no`/`off` 关闭接管 |
| `DSH_WEB_MANAGER_EXTRA_ENV` | JSON 对象 |
| `DSH_WEB_MANAGER_NPM_PACKAGE` / `DSH_WEB_MANAGER_NPM_REGISTRY` / `DSH_WEB_MANAGER_REGISTRY_TIMEOUT_MS` | 更新检查的包名、registry 与超时 |

环境变量里的空值按「未设置」处理（只有配置里的 `''` 才是有效的空覆盖）；JSON 解析失败会记一行
日志后忽略该变量。

## 面板文案

- 面板文案通过 `ctx.locale.register('dshWebManager', { en, zh })` **一次注册**：
  两种语言要么都进、要么都不进，不会出现只有一种语言时回退成 key；
- 字典同时内联在 `client.js`，locale 服务不可用时面板回退到英文而不是显示 key；
- `locale/*.json` 只承载插件市场列表用的标题/描述。

## 安全

写入接口仅接受：回环连接 + 回环 `Host` 头（防 DNS rebinding）+ 宿主 request gate，
POST 还要求来源受信：

- 无 `Origin`/`Referer`：Desktop 用的是 `dsh-desktop://harness/` 页面（opaque origin），
  `HarnessShell` 代理转发时会剥离来源头，这属于可信托管调用；
- `dsh-desktop:` 来源：Desktop 壳自身；
- `http(s)` 来源：必须与请求 `Host` 完全同源；
- 其余（如 `Origin: null`、跨站来源、其它本地端口）一律 403。

## 备注

- `dsh web` 每次启动的 `?token=` 会变化。状态与工具结果返回的是**经当前服务验证
  通过**的那一条；服务停止后仍保留最近一次地址（`readyUrlLive: false`），方便对照与
  重新启动，但旧 token 本身已失效。验证只在发现新地址时做一次，不会随状态轮询重复
  交换 token。
- CLI 通过 npm 升级会覆盖安装目录里的 `@deepseek-ai/dsh/...`（macOS 常见于
  `/opt/homebrew/lib/node_modules/`，Windows 是
  `%APPDATA%\npm\node_modules\@deepseek-ai\dsh\`）；本插件只负责拉起/停止，不修改
  DSH 自身文件。

## 开发工作流

本目录（`~/jobs/dsh-web-launcher`）是插件的**开发副本**。

安装方式有两种，行为不同：

- **插件市场/`install_bundle` 安装**：生成**不可变 generation 快照**，把目录内容复制进
  `profiles/.generations/live/<id>`，运行时从快照加载，不跟随本目录的变化——改完必须递增
  `version` 再重装；
- **`pnpm link` 安装**（本机 Windows 用的就是这种：`package.json` 里
  `"@mars.liu/dsh-web-launcher": "link:C:/…/jobs/dsh-web-launcher"`，`node_modules` 下是
  junction）：运行时直接读本目录，改完**只需重启 Desktop Host**，不用重装。

改完代码后的循环：

```bash
node scripts/verify.mjs            # 1. 离线自检（不用重启）
# 2. 快照安装时还要递增 package.json 的 version 并重装；link 安装跳过这步
# 3. 重启 Harness：菜单「重启」（Ctrl+Shift+R）或退出重开，加载新代码
```

`scripts/verify.mjs` 覆盖：工具/路由注册、请求栅栏的 8 种来源、`looksLikeDshWeb`
的接受/拒绝矩阵（含 macOS、Linux、Windows 的真实启动行）、入口地址的解析/验证/记忆
（假服务：日志超长、日志轮转、token 更换、停止后保留，以及轮询不重复交换 token）、平台默认值与三层配置覆盖
（config > env > platform，含 `''` 覆盖与环境变量层）、隔离环境的平台差异、
`ps`/`lsof`/`ss`/`netstat` 输出解析、快速失败（缺 profile、缺二进制）、启动失败 →
红色状态、停止清除失败、semver 比较（含 prerelease）、更新检查的失败降级与 TTL 缓存、
i18n 键一致性，以及针对真实端口的只读状态/日志。它**不**动线上进程。

为什么必须重启：宿主按 URL 缓存已加载的 ESM 模块，替换安装只会切换下一代的文件，
不会热替换正在运行的 Host 半；所以在重启之前，工具与面板跑的都是**上一代**代码。

## 已知限制

- **安装或升级本插件后，需要重启一次 DSH Desktop**：宿主进程会缓存已加载的插件模块，
  替换安装不会热替换已运行的 Host 半，重启后才加载新代码（面板路由与侧边栏图标随之生效）。
- 面板 API 只对回环 + 同源请求开放，因此经反向代理/远程域名访问 Desktop 时面板
  按钮不可用（工具不受影响）。
- 若 `entryFile` 所在目录不可写，面板仍会从日志实时解析并显示地址，只是无法跨日志
  轮转/Desktop 重启保留；外部进程若把 URL 打到别的日志，面板只能显示「暂无访问地址」。
- 外部进程接管要求 `dsh` 后的第一个非 flag 参数就是 `web`；带值的全局 flag 会被
  拒绝（见「进程识别与接管」）。
- Windows 没有真正的优雅停止：`taskkill /T` 对无窗口的控制台进程一般无效，所以默认
  3 秒后就 `/F` 强杀，`dsh web` 不会走 shutdown 钩子。需要它优雅退出时，请用 Ctrl+C
  手动停，或把 `graceMs` 调大并先自己发关闭信号。
- Windows 的进程命令行靠 PowerShell 的 WMI/CIM 查询（无 `ps`、`wmic` 已被移除），
  首次调用有几百毫秒开销——已做 15 秒缓存；若 PowerShell 被策略禁用，`status` 会显示
  `degraded: ['process-inspection']` 并拒绝接管外部进程。
- `entryFile` 在 Windows 上靠 `icacls` 收紧 ACL，失败只记日志不报错；若目录 ACL 不可改，
  token 仍以默认权限落盘，请自行确保 `~/.dsh/run` 只有本用户可读。
