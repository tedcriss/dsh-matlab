# 设计说明：dsh-matlab

> 目标一句话：**让 DSH 用上 MATLAB 的能力，同时让 DSH 里不存在第二份 MATLAB 能力。**

本文记录这个插件为什么长成现在这样。实现细节在看代码时才是必要的；这里只保留取舍、边界和对错标准。

---

## 1. 问题与约束

三方各自都已经把该做的事做完了：

| 一方 | 已经提供的东西 |
| --- | --- |
| MathWorks | `matlab-mcp-server`：一个 stdio MCP 服务，负责启动/复用 MATLAB 并暴露 5 个工具与 2 个资源；`matlab-agentic-toolkit`：24 个技能组、158 个 `SKILL.md`；`simulink-agentic-toolkit`：15 个技能组、56 个 `SKILL.md`，以及自己的 `tools/tools.json` 扩展。两个工具包都声明**同一个** MCP 服务，各自带 `manifest.yaml` |
| DSH | `@deepseek-ai/dsh-mcp-client`：把任意 MCP 服务的工具注册进 `ctx.tools`，命名 `mcp__<server>__<tool>`；`@deepseek-ai/dsh-skill-filesystem`：扫描若干目录，把 `<root>/<skill>/SKILL.md` 变成会话技能目录 |
| 用户 | 一个已安装的 MATLAB；依赖由插件自己装在 `$DSH_HOME/matlab` |

所以缺口不是“能力”，而是**接线**：

1. DSH 的 MCP 桥需要一个具体的 `command` / `args`，这些值取决于本机 MATLAB 装在哪、会话怎么连；
2. DSH 的技能提供方需要具体的目录列表，这些目录取决于工具包装在哪、用户要哪几组；
3. 失败要能被解释，而不是“工具没出现”。

设计约束由此确定：

- **不重写协议、不包装工具**：任何“自己实现一个 `evaluate_matlab_code`”的方案都等于制造第二份真相，版本、参数、行为都会漂移；
- **不复制内容**：技能文件一旦被拷贝进插件，MathWorks 更新就与用户脱节；参考路径才是可持续的；
- **不改写 MathWorks 的安装**：`setupAgenticToolkit` 是官方安装权威，插件只读它的产物；
- **失败要说清原因**：连接类插件的价值一半在于诊断。

## 2. 核心设计：三件事，两份配置

插件只做 **发现（discover）→ 校验（probe）→ 挂载（mount）**，最终产出两份配置交给 DSH 现有的两个插件：

```
                        ┌─────────────────────────────────────────────┐
  插件数据目录 ───────┐  │ matlab-agentic（本插件）                     │
  注册表 / PATH      ├─▶│  discover matlabRoot + binary + toolkit      │
  环境变量            │  │  probe: 一次 stdio MCP 握手                   │
                     │  │  build args: 翻译成 MATLAB 官方 CLI           │
  manifest.yaml ─────┘  └───────────────┬─────────────────────────────┘
                                        │ ctx.plugin(child, config)
                    ┌───────────────────┴────────────────────┐
                    ▼                                        ▼
   dsh-skill-filesystem                           dsh-mcp-client
   providerName: 'matlab'                         transport: 'stdio'
   includeDefaultRoots: false                     command: <binary>
   customSkillDirs: [<group1>, <group2>…]         args: [--matlab-session-mode=…, --matlab-root=…, …]
```

两个挂载点都是**现成的 DSH 官方插件**，因此：

- 工具的命名、超时、重连、错误映射、图片结果处理全部沿用 `dsh-mcp-client` 的既有语义（包括“同名 server 互斥”“启动失败保留上一代工具集”等）；
- 技能的发现、frontmatter 解析、按需加载正文、热更新全部沿用 `dsh-skill-filesystem` 的既有语义；
- 本插件被卸载/热替换时，两个子插件随 Cordis fiber 一起销毁，不留下半挂载状态。

### 为什么技能用 `customSkillDirs` 而不是拷贝或软链

MathWorks 给 Amp 的做法就是“把 `skills-catalog/<group>` 逐个加到 `amp.skills.path`”；DSH 的 `customSkillDirs` 是同一个概念。于是：

- 一组技能 = 一个根目录，`<root>/<skill>/SKILL.md` 正好是 DSH 的目录包形态，无需转换；
- `includeDefaultRoots: false` 让这个 provider **只**拥有 MATLAB 技能，项目技能与用户技能仍由 profile 里原有的 filesystem provider 负责，优先级（100/200 项目 → 300 自定义）不变；
- `watch: true` 让 `setupAgenticToolkit("update")` 之后的更新自动进入下一次技能目录。

### 为什么是“每组一个根”而不是“整个 skills-catalog 一个根”

DSH 的 filesystem provider 只扫描一层（`<root>/<name>/SKILL.md`），而 MathWorks 的目录是两层（`skills-catalog/<group>/<skill>/SKILL.md`）。把组目录作为根，既满足 DSH 的一层扫描，又保持了 MathWorks 的分组语义——**分组是用户按需加载的单位**，MathWorks 明确建议只装需要的组，否则技能触发准确率下降。

## 3. 连接性职责的边界

明确列出“插件应该管”和“插件不应该管”，是实现不再膨胀的关键。

| 属于插件 | 理由 |
| --- | --- |
| 发现 MATLAB 安装位置 | 没有别人能做：MCP 服务只接受一个 `--matlab-root` |
| 发现/获取 `matlab-mcp-server` 二进制 | 同上；只认插件自己的副本，不在外部目录里找 |
| 发现工具包 checkout、读 `manifest.yaml` | 组名、必需组、扩展工具文件都是 MathWorks 的数据，必须读而不是硬编码 |
| 把设置翻译成 MATLAB 官方 CLI 并守规则 | 例如 `--matlab-session-mode=existing` 不能与 `--matlab-root` 同时出现 |
| 一次 MCP 握手探测 | 把“工具没出现”变成“服务能起但 initialize 被拒” |
| 提供状态与日志 | 连接类插件的可运维性 |
| 给不可用的 OS 临时目录兜底 `--log-folder` | 实测：某些 Windows 上服务默认日志目录创建失败，服务直接退出 |

| 不属于插件 | 理由 / 替代 |
| --- | --- |
| 运行 MATLAB 代码、解析代码、跑测试 | 这是 `matlab-mcp-server` 的职责 |
| 打包/复制 `SKILL.md` | 参考 MathWorks 的 checkout，保持原件 |
| 读取 `~/.matlab/agentic-toolkits` 或任何外部安装副本 | 依赖只属于插件；外部副本会制造第二份、版本可能不同的事实 |
| 自己实现 MATLAB 工具（哪怕“更方便”） | 会出现第二份语义 |
| 管理 MATLAB 许可证、启动 MATLAB 桌面 | 属于 MATLAB 自身与 MCP 服务 |
| 覆盖其他插件的技能根或工具名 | 技能限 `matlab-core` 等组；工具限 `mcp__matlab__*` |

## 4. 关键决策与理由

### 4.1 复用 DSH 的 MCP 桥，而不是自己开一条连接

`dsh-mcp-client` 已经把协议版本协商、工具集原子换代、重连退避、调用取消、图片结果落盘、超时等等都实现并测试过。插件里若直接 `@modelcontextprotocol/client` 自建连接，就等于把这些语义复制一份并独立演化。**代价**是插件依赖该官方包的存在与版本（见 §6 兼容性），**收益**是所有行为与 profile 中其他 MCP 服务保持一致。

### 4.2 用 `ctx.plugin()` 挂子插件，而不是往 `cordis.patch.yml` 里写死静态配置

静态 YAML 无法表达“本机 MATLAB 装在哪”。DSH 的 loader 支持 `!!js` 表达式，但把发现逻辑写进 YAML 会让它无法测试、无法诊断、也无法在 Windows 注册表里查。所以配置在 `apply()` 里计算，再以子插件形式挂载；这同时获得与 HMR、fiber 销毁、服务注入的一致性。

### 4.3 默认加载全部技能组，收窄是显式选择

默认值取“全部组”（`skillGroups: []` 或 `['*']`）而不是厂商的 `required` 标记：用户要的是“装上就能用全部 MATLAB 知识”，而不是先读文档才知道要开哪些组。MathWorks 安装器本身也默认勾选全部 24 组，这个默认与厂商的默认行为一致。

代价是明确的、可量化的：158 条目录项常驻约 **8,000 tokens**（按 DSH 的 500 字符描述截断实测），而只留 `matlab-core` 约 575 tokens；技能越多，触发准确率也会下降——MathWorks 自己的建议是“只装需要的”。因此把收窄做成一行配置，并在 README 的表里给出各组的技能数与 token 量级，让用户在“全量便利”和“上下文成本”之间自己选：

```yaml
- id: matlab-agentic
  config:
    skillGroups: [matlab-core, signal-processing]
```

`required` 标记现在有两层含义：默认选择仍是全部；用户收窄时，必需组却是**不能排除**的。页面把必需组的勾选框锁定为已选且禁用，“全不选”也保留它们；Host 侧的 `selectSkillGroups` 会在保存的名单缺少必需组时补回，并且按工具包顺序输出。这样厂商“每个用户都需要”的声明不会被一份旧名单或页面 bug 绕过。

插件会自己安装官方工具包的最新 Release（当前为 `MATK-2026.11.a`，24 组 / 158 技能），所以“技能文件缺失”不会发生；差异只在挂载多少。

选择单位是“组”，因为 MathWorks 的布局是 `skills-catalog/<group>/<skill>/SKILL.md`，而 DSH 的 provider 以目录为根——只有把组目录当根才能同时满足两者，也正好保留了“组”这个厂商给出的按需加载单位。细到单个技能时，插件支持自建裁剪目录（`skills-catalog/<技能名>` 用软链指向真实技能），此时技能名就是组名；读取器必须跟随符号链接与目录联接，否则 Windows 的 junction 会被 `Dirent.isDirectory()` 判为 false 而静默丢弃。真正需要额外一步才能得到的能力有两项：`sessionMode: existing` 所需的 MATLAB add-on（`matlab-mcp-server --setup-matlab`）与 Simulink 工具包（自行解压后设 `toolkitRoots`）。

### 4.4 依赖只从插件数据目录来

`$DSH_HOME/matlab` 是依赖的唯一位置：`bin/` 放 MCP Server，`toolkits/` 放解压出来的工具包（带一个记录 Release Tag 的 `.dsh-matlab-release.json`），`logs/` 放服务日志。插件**不读取** `~/.matlab/agentic-toolkits`（MathWorks 安装器的目录），也不读它的 `config.json`——那份记录里的 `matlab.root` 曾经是 MATLAB 版本的首选提示，但它同时让“二进制与工具包从哪来”有了两个答案，版本一旦不同就会出现“DSH 里跑的到底是哪一份”。MATLAB 自身的发现顺序因此收敛为：显式配置 → 环境变量 → `PATH` → Windows 注册表 → 平台安装目录（取最新版本）。

代价是用户不能再指望安装器替 DSH 准备依赖；回报是“缺了就下载、要更新就更新”只有一个答案，而且删掉 `$DSH_HOME/matlab` 就能干净地重来。显式的 `mcpServerPath` / `toolkitRoots` 仍是用户自己的选择，不算自动发现。

### 4.5 插件数据目录作为默认日志目录

实测在 Windows 上，服务默认在 `%TEMP%` 下创建日志子目录会失败并直接退出（`Failed to create subdirectory in "…\Temp"`），即使该目录对当前用户可写。`--log-folder` 指向插件数据目录（`$DSH_HOME/matlab/logs`）即可正常工作。这是一个纯粹的连接性修复，也顺带让 MATLAB 日志可发现。

### 4.6 探测用一次独立进程，而不是复用 MCP 桥的状态

探测的语义是“这个命令 + 这些参数能不能完成 initialize，并暴露出哪些工具”。它不启动 MATLAB（`initialize-matlab-on-startup` 默认 false），耗时约 0.2–1 秒，失败时能给出 stderr 尾部。即使探测失败，默认仍会挂载 MCP 桥（`failOnStartupError: false`），让“能连但探测协议不兼容”不阻断使用；要严格失败则打开该开关。

### 4.7 缺失时自动准备，但绝不占用启动

`autoProvision: true` 时：二进制缺失 → 从 GitHub Release 下载（先试现名 `matlab-mcp-server-<os>-<arch>`，再试旧名 `matlab-mcp-core-server-<matlabarch>`）；工具包缺失 → 下载它最新 Release 的源码包（`archive/refs/tags/<tag>.tar.gz`，3.4 MB）并解压到插件数据目录。已存在任何官方产物时绝不下载，避免留下第二份、可能过期的副本。

**工具包为什么是 Release 源码包而不是仓库**：MathWorks 的 Release 页面本身不带资产，可下载内容就是 GitHub 为该 tag 生成的源码包。拉这个包是**一次 HTTP 响应**，而 `git clone` 要几百次往返、几个包体，还要本机有 `git`；同一台机器实测 3.36 MB 的包经 `gh-proxy.com` 2.4 秒装完（1433 个文件），克隆要 46 秒。更关键的是语义：发布包对应一个**官方 Tag**，所以“本地是什么版本”有确切答案，而不是“当时 `main` 是什么”。解压器只依赖 `node:zlib`，支持 ustar/pax 长路径、只接受落在目标目录内的路径，符号链接只在指向目录内部时才重建。

关键在于这两件事**不在激活路径上等**。DSH Desktop 会在宿主机 60 秒内没有启动完成时直接判失败（`Host startup exceeded 60 seconds`，见 2.0.22-next 的 `desktop-runtime`），而首次获取是 19.9 MB 下载加 3.4 MB 工具包——加速后仍可能合计 1～2 分钟（本机实测二进制 52 秒）。因此激活只做本地发现：已有产物就地挂载（毫秒级），缺失的那一半记进 `plan`，交由后台任务 `provision()` 完成后再挂载，`status.phase` 在期间为 `provisioning`。`provisionWaitMs`（默认 0）允许 profile 选择“最多等这么久”，但默认不赌网络。

代价说清楚：首次启动后的头一两分钟里，模型还看不到 MATLAB 工具与技能（日志与状态路由会明说“正在后台获取”），第二次启动则完全不再联网。这个取舍是正确的，因为另一种结果——宿主机起不来——连“稍后可用”都换不到。

### 4.8 配置先生成表单，再补一页专用设置页

插件声明了 schemastery `Config`，其中用户会反复调整的字段标了 `.volatile()`，因此可以直接通过 profile 的 `cordis.patch.yml` 或 DSH 自带的配置表单修改；诊断信息通过 `/plugin/matlab/status` 提供。这一层永远够用，也是任何 profile 的最小可用面。

在此基础上才有的“设置 → MATLAB”一页（§4.11）是**可选的表现层**：它只读取同一份配置与状态，写入也走 DSH 的 `settings.update`，所以页面消失（宿主没有 `settings` 服务、客户端 bundle 未加载）不会让配置失去写法。反过来，只有当页面能证明自己“只是另一种写法”时才值得存在——技能组有 24 个、依赖要看两侧 Tag 并做下载/清空，这两件事在表单里确实难读，页面才有理由。

### 4.9 `apply` 必须 resolve 为 `undefined`（真实事故）

首版 `apply` 把状态对象 `return` 了出去，线上表现是：

```
matlab-agentic: connected; tools appear as mcp__matlab__<tool>
[error] TypeError: Invalid effect            ← Fiber._reload
[error] mcp-client(matlab): tool registration failed ... cannot create effect on inactive context
```

Cordis 的 `Fiber._execute` 会校验插件激活的**返回值**：函数算 disposer、null/undefined 算无副作用、thenable 会继续等待、可迭代对象逐个收集 disposer，**其余一律 `TypeError: Invalid effect`** 并卸载该 fiber。插件“连接成功”之后再抛错，子插件随之失去活跃上下文，工具一个都没注册上。

因此契约是：**`apply` 只做副作用，不返回值**。诊断状态由内部 `activate()` 返回（供测试与状态路由使用），`apply` 丢弃它。这条约束已由 `test/cordis-contract.integration.test.js` 用真实 Cordis 覆盖，并保留了一个反向对照用例（返回值的插件必须被 `Invalid effect` 拒绝），防止测试本身失真。

### 4.10 沿用 DSH 的 GitHub 加速，且首次获取不阻塞启动

首版把“下载慢”当成网络环境问题推给用户（README 只写“设 `HTTPS_PROXY`”），结果是在中国大陆的机器上，首次启动要在 DSH 启动路径里直连 GitHub 下载 19.9 MB 的二进制。实测（2026-11-10，同一分钟）：**直连 7 KB/s，经 DSH 市场用的公共前缀 250 KB/s**，直连需要几十分钟——这一次的直接后果有日志为证：

```text
14:45:24.798 matlab-agentic: cloning https://github.com/matlab/matlab-agentic-toolkit.git
14:46:22.286 [desktop] host.start.failed durationMs 60019 {"message":"Host startup exceeded 60 seconds"}
```

所以这里有两件事，缺一不可：

1. **走 DSH 已经选好的加速线路**（快）；
2. **首次获取放到后台**（不占启动）——因为加速也保证不了 60 秒内完成，实测加速后二进制仍需 52 秒。

“给插件加一个代理服务器”是能工作的方案，但它会引入第二个事实来源：DSH 已经在**设置 → 插件 → 插件配置 → GitHub 加速**里管理区域、自定义前缀与回退顺序（`dshmarket` 的 `lib/regions.js`），运维还能用 `DSHM_GITHUB_PROXY` 覆盖。插件若自己存一份代理地址，用户就得在两处保持一致，而任何一处失效都会变成“插件坏了”。所以这里**不新增代理，只消费 DSH 已经做出的决定**，优先级从最具体到最一般：

1. 本插件的 `githubProxy`（profile 里能直接写，纯 CLI 或没有市场的 profile 也有说法）；
2. `DSHM_GITHUB_PROXY`（运维的环境覆盖，与 DSH 市场同名的变量）；
3. `<profile>/.dsh-market/state.json` 的 `githubProxy` 与 `region`——即市场设置里那份；profile 目录取自 `profileContext`（市场读的是同一个服务），其次 `DSH_PROFILE_DIR`/`DSH_PROFILE`，最后扫 `profiles/` 下最新的市场状态；
4. 区域缺省 `global`，也就是直连。

`githubProxy` 只接受 `https://` 前缀、不含凭据、查询串与锚点：下载下来的是随后要执行的程序，明文线路等于允许中间人替换它。环境变量里给错值时只告警并忽略（那是运维的设置）；配置里给错值则激活失败，并给出可用的写法——遵循 §5 的“配置错误立刻失败，运行时依赖缺失降级继续”。

线路的用法与公共反代一致：完整目标 URL 作为路径（`{prefix}/{url}`）。二进制的下载与工具包的发布包共享一张表，顺序是**加速线路在前、直连收尾**。这里与 DSH 市场的 git 线路（直连在前）刻意不同：市场只用 git 线路读 ref 广告；这里搬的是几 MB 的包体，慢的正是这一段；直连保底仍在，镜像整体失效时退化为“慢”而不是“启动不了”。加速线路之间的先后不再写死：每次下载前用 1 字节 Range GET 量一次（§4.14），快的排前。加速请求走插件自己的 `node:https` 传输，因为全局 `fetch` 在部分公共前缀上会停在响应头之前。

有界同样重要：`provisionTimeoutMs`（默认 600 秒）是单次首次准备的总预算，每条线路再加“无响应头 20 秒 / 无数据 30 秒即中止”的看门狗。Simulink 工具包的源码包约 21 MB，慢线路在 300 秒内往往只差最后几 MB；600 秒总预算让一条慢但持续有数据的线路跑完，而真正停住的线路仍会在 30 秒后被换掉。全部线路失败时后台任务把失败写进 `status.error` 与日志，下一次启动重新发现、重新尝试，而不是把启动挂住。

成功路径用实测确认过（同一台中国网络机器、全新 `DSH_HOME`、空安装根）：激活 **0.10 秒**返回 `phase: provisioning`；后台 `github: gh-proxy.com -> ghproxy.imciel.com -> fastgit.cc -> direct (region china)`，工具包的 `MATK-2026.12.a` 源码包经 `fastgit.cc` 下载解压后挂上 24 组 / 158 个技能，Simulink 工具包的 `SATK-2026.12.b` 源码包 21,046,975 字节经 `fastgit.cc` 下载解压出 2049 个文件，二进制 `v0.17.0` 的 20,062,048 字节经 `fastgit.cc` 装好并通过 Release 公布的 `sha256` 校验，真实 MCP 握手探测到 5 个工具 / 2 个资源，`phase: ready`。状态路由同时给出 `github.{region,proxy,routes,source}`、`server.route` 与 `toolkitRelease.tag`，所以“它到底走了哪条线路、本地是哪一版”不需要靠猜。

### 4.11 设置页与进度对话框：配置交回 DSH，界面只占槽位

**配置仍然只有一份。** 页面不写自己的 JSON：它把字段补丁 POST 给 `lib/api.js`，后者调用 `settings.update(profileEntryId, patch, revision)`——DSH 校验 schema、写 profile 补丁、再 reconcile Loader。因此页面能改的字段恰好是 schema 里 `.volatile()` 的那些（`settings.update` 拒绝非 volatile 字段，页面拿到 400），而 `cordis.patch.yml` 与页面互为两种写法；`revision` 用来发现“另一个窗口先改了”（409，页面重新载入）。全选技能组时写 `skillGroups: []`（=全部），厂商以后新增的组会自动纳入，不会因为页面存过一份旧名单而漏掉。

**写路由必须是 `handler`，不能是 `resource`。** DSH 的 web carrier 把 `resource` 定义成 Fetch `Request → Response` 的只读形状，只放行 `GET`/`HEAD`；其它方法在函数运行前就被框架回 405（`Allow: GET, HEAD`）。首版把 `/config`、`/provision`、`/update` 也注册成 resource，于是页面上的保存、检查更新、安装依赖全部收到 405，而读状态却正常——这正是 1.0.1 修的回归。现在读路由仍是 resource，三个写路由改用 `handler(req, res)`：自己读有上限的 JSON body、校验 `content-type: application/json` 与同源 `Origin`，并用 JSON 回应每个结果（包括后台任务抛出的失败）。`test/api.test.js` 用一个复刻 carrier 方法规则的本地 HTTP server 覆盖这条边界，避免下次再靠“单元测试直接调 resource”把回归放过去。

**改完立刻生效，靠的是 Cordis 的 volatile 语义。** volatile 变更不重启插件，只把新值提交进运行中的引用并发 `loader/volatile-update`。插件监听该事件（120 ms 合并一次），dispose 掉两个子插件（技能目录、MCP 桥）再按新值重挂：技能组变 → 只换 `customSkillDirs`；MATLAB 参数、命名空间、超时变 → 重建 MCP 桥。重挂时还会重新解析 MATLAB 根与 GitHub 加速线路：前者决定新桥启动哪个 MATLAB，后者决定下一次下载走哪条线路；若沿用激活时的旧值，页面改了 `matlabRoot` / `githubProxy` 也要等重启才生效。不联网、不重启，日志一行 `settings applied`。若后台正在取依赖，重挂排队到取完（`remountRequested`）。

**保存后读回的是“存下来的配置”，不是“上次挂载的快照”。** volatile 值由 Loader 就地更新引用，但插件自己缓存的 `state.options` 要等 120 ms 后的重挂才刷新。页面保存后立即重读状态，如果读的是那份快照，控件会弹回保存前的值——关掉的技能组又被勾上，而下次进入页面才显示真实配置（1.1.9 修的正是这个时序）。状态路由因此每次用 `resolveOptions(state.config)` 现场投影已保存的值；`state.options` 只描述“正在运行的绑定”，不再回答“用户存了什么”。

**进度对话框只是一个槽位。** `shell.overlay` 是框架级浮动层（本身可点击穿透，占用者自己决定 pointer-events），正好放右下角提示；`settings.section` 是“设置里一页”的席位。两个注册都不替换宿主 UI：`id` 用自己的，`order` 只决定排序。组件是手写 React（`client/client.js`），只用 `--dsw-alias-*` 主题变量、不 import 任何客户端基础库——DSH 自己的插件文档说得很直白：基础库 API 会变，一个抛错组件会把整个槽位条目打空。

**“安装完成钩子”在这套框架里不存在。** 插件只有在第一次被 Loader 加载之后才有代码在跑；`pnpm add` 阶段没有任何监听者能接“装好了”。所以“装完就下”落到“首次激活就开始下”：激活只做本地发现（毫秒级），缺的那一半交给后台并立刻开始报进度，界面弹出对话框，宿主 60 秒上限不受影响。`provisionWaitMs` 留给愿意等的 profile。

**数据流很短。** 页面只读 `/plugin/matlab/{state,progress}`、只写 `/plugin/matlab/{config,provision,update,dependencies}` 六个同源 JSON 路由；没有 iframe、没有第二套 HTML、没有第二份校验。`phase/progress/groups/config` 就是插件内部那份真相的投影。

**空框要说清楚"留空会发生什么"。** `matlabRoot` 与 `mcpServerPath` 本来就能自动发现，页面又把发现结果当作空框的占位提示显示出来——用户看到的就是"留空会用这个"，而不是一个凭空的例子；发现不到时才退回示例路径。来自配置的值不算"发现"（`source === 'config'` 时不显示），否则用户刚清空自己的值就会看到它冒充自动发现结果。其余字段（起始目录、命名空间、超时、加速前缀等）放示例值；三处短枚举（启动方式、会话模式、下载区域）用段控，所有选项可见，不用先点开才知道有什么。

**一条设置页，两个入口。** `settings.section`（设置面板里的一页）与 `plugins.bundle.config`（插件管理器里该 bundle 的一页）渲染同一个 `SettingsPage`，只由 `view` 区分：前者自己画标题、一句话说明与版本标签；后者上方已经由插件页画过标题、版本与描述，因此直接从状态行开始，不再重复一遍。字段、读取、保存与依赖动作只有一份实现，两个入口不可能漂移。

**视觉语言抄自 DSH 自己的设置面。** 不再用卡片堆叠：一页由若干「分节」组成，节标题 14/20（500），节内每个字段是「标签在上、控件在下」，字段之间 0.5px 头发丝分隔；输入框 34px、12px 圆角、`--dsw-alias-bg-layer-3` 填充，聚焦只换边框色；开关是 36×20 胶囊，`role="switch"` + `aria-checked`，打开时走 `--dsw-alias-brand-primary`；短枚举换成段控（`role="radiogroup"`，方向键切换，指示块按 `--mp-seg-count/index` 位移）；按钮沿用 ghost / outline / primary 三档与 28/32px 两个高度；只读状态用胶囊标签的 outline / neutral / warn 三档。颜色只走 `--dsw-alias-*`，别名集之外的令牌都带字面回退，深色模式因此不需要另写一套。控件仍是手写 React：DSH 的插件文档明确禁止 import 客户端基础库（API 会变，一个抛错组件会把整个槽位打空），但标记、尺寸与行为照抄 primitives 的 `src/*.tsx` 与 `*.module.css`，类名换成 `mp-` 前缀。

**提示只留必要的。** 早先每个字段下面都有一行灰字说明，页面上半屏几乎全是它；现在说明条目几乎全部删除，靠标签与占位符自解释——「根目录 / 可执行文件」的空框里显示自动发现到的真实路径（发现不到才退回示例），「调用超时（ms）」把单位放进标签，短枚举把语义放进选项文字。留下的文字只有三处确实需要：只读 profile 的提示、检查/下载的结果行，以及清空依赖前的确认框（带 Escape 关闭与默认聚焦「取消」）。

**保存条固定在滚动容器底部，并补满它下面那片内边距。** 页面比设置面板的视口高（状态行 + 依赖表 + 最多 24 个技能组），滚到底才能保存等于让人找不到保存。因此保存行 `position:sticky; bottom:0`：在设置面板里横向外扩 -24px 盖住面板的左右内边距，插件页不额外加内边距，外扩量为 0；底色由 `--mp-canvas` 跟随两个入口各自的画布色（`bg-layer-2` / `bg-base`）。两个宿主的滚动容器都在**底部留了内边距**（设置面板 24px、插件页 48px），而 sticky 只钉到滚动容器的内容盒：行下面那片内边距仍然露着，表单继续从里面滚过去，于是看起来像“保存栏下方漏出了底层页面”。现在保存行在挂载时找到最近的滚动容器，量出“容器底边 − 行底边”写进 `--mp-footer-lip`，再用一条同色投影把这片补满；行回到自己的流位置（页面末尾）时 lip 归零，同色投影不会盖住后面的“包含的组件 / 来源信息”等分节。数值不再写死：宿主改内边距、窗口缩放、移动端 16px 布局都由同一次测量与 `ResizeObserver` 跟进，插件页与设置面板共用一套。

**只发改动过的字段。** 表单曾经把整份草稿都 POST 回去，而 Host 投影到页面上的值不总是原样：`githubProxy` 在页面上只显示解析后的**第一个**前缀（`lib/options.js` 把逗号列表解析成 `githubProxies`），于是只改一个技能组再保存，也会把用户另外两行加速线路覆盖掉。现在 `fieldPatch()` 逐字段与初始草稿比较，只把真正改过的键放进 patch；数字框空着表示"沿用已存的毫秒数"，因此不发 0、也不在用户背后替换成旧值。保存失败时草稿保留（失败原因通常是 Host 拒绝了某个值，或另一个窗口先改了），只刷新 `revision` 让重试可用；保存成功才重新载入以清掉 dirty。

**"空技能组"存不下来，所以页面不给这个状态。** Host 把 `skillGroups: []` 读作"全部"，因此"一个都不选"没有可表达的值。页面因此在只剩最后一个勾选时忽略这次取消，"清空"在没有必需组时不可用；目录还没读出来（`groups` 为空）时，`skillGroups` 根本不出现在 patch 里——否则在删除依赖后保存一次，就会把用户更窄的选择重置成"全部"。

**依赖进度也画在页内。** 首次下载的进度原本只由 `shell.overlay` 的浮动提示报告，而设置面板的遮罩 `z-index: 1000` 盖在框架浮动层（`z-index: 20`）之上：从设置页点"下载最新依赖"，用户只能看到按钮文字变一下。现在依赖节用状态里已有的 `progress` 直接画一条进度（阶段、字节、线路），下载期间本来就在轮询 `/state`，不额外加请求；浮动提示留给设置页关着时的后台准备，并提升到 `z-index: 1100`。轮询本身也改成自持的下一次定时器：一次请求失败不会再让页面停在"正在准备依赖"。

**确认框按 Modal 的规矩来。** 清空依赖是破坏性动作，因此确认框带遮罩、`role="dialog"` + `aria-modal`、开场聚焦"取消"、Tab 在卡片内循环、Escape 走 `stopImmediatePropagation`（不然设置面板会一起关掉）、关闭后把焦点还给触发按钮；删除失败的原因显示在卡片里而不是遮罩后面。表格换成真正的 `<table>`：三列都有 `scope`，报错行 `colSpan=3`，读屏器不会读到一张列数不一致的表。

### 4.12 依赖：本地检查 + 在线检查 + 三个动作

依赖装好之后不会自己变新，而“每次启动都检查”又会把网络探测塞回启动路径。所以只有**本地检查**是自动的：进入设置页读的就是激活时已经解析好的状态，不额外联网。对官方的检查是**用户发起**的动作：点“检查更新”才做两次很小的只读探测，一个字节的业务数据都不下载。

依赖是一张三列表（模块 / 本地 Tag / 最新 Tag），节头右侧放三个动作：本地列来自 `--version` 里的 `vX.Y.Z` 与安装目录里 `.dsh-matlab-release.json` 记的 Tag（旧版 `git clone` 的副本没有这个文件，显示“未知”而不是编一个版本）；产物确实不存在才写“未安装”。首版把“还没比较”直接渲染成“未安装”，让一个已经挂载了 24 组技能的工具包看起来缺失，这是必须避免的误报：状态投影要么来自磁盘事实，要么明确说“尚未检查”。1.1.7 起同一张表取代了原来的“更新依赖”和“维护”两张卡，并给出三个动作：

- **检查更新**：只读探测。MCP Server 与工具包都看 `releases/latest`——与安装时 `releases/latest/download/…` 指向同一个 release；某条线路拒绝或限流 `api.github.com` 时，退到发布页本身（`og:url` 里的 tag 就是 `releases/latest` 指向的那个），所以限流不会让检查整体失败。最新列**即使与本地相同也写出官方 Tag**：用户问的是“官方现在是哪一版”，不是“要不要更新”。
- **下载最新依赖**：只在两种情况下可点——本地缺少任一产物，或检查后发现官方 Tag 与本地不同。它**先检查再决定动哪个**：缺失的安装、Tag 不同的替换、已经最新的不碰；每次替换都是“先下载校验、后停旧就位”，任何一步失败或取消都不会让磁盘上的旧版本消失（§4.18）。全部最新时它直接回答 `upToDate`，不发下载请求。
- **清空本地依赖**：删除 `$DSH_HOME/matlab` 下插件安装的二进制与工具包，删前必须过一层二次确认（破坏性动作不能一点就走）。它只动插件自己的文件：`mcpServerPath` 与 `toolkitRoots` 指向的目录从不参与删除，`toolkitRoots` 里的工具包也不参与版本比较——那是用户的目录，不是插件的安装。

比较规则：MCP Server 是 semver（逐段数值比较，镜像晚同步不会触发“降级”）；工具包是月度发布 Tag（`MATK-2026.11.a`），相等即最新，不做数值比较。

真正的替换必须**先停下在跑的那一半**：Windows 不允许替换被进程打开的可执行文件，技能监视器也不该看着目录在自己脚下被重写。工具包先解压到 `<install>.incoming`，**只有完整解压成功**才 `rm` 旧目录并 `rename` 就位（失败时 `.incoming` 被清掉）；二进制走“临时文件 + 原子改名”。更新失败时状态是 `failed` 并写明原因，插件随后用磁盘上的旧副本把技能与 MCP 桥重新挂回来（`recoverAfterFailedUpdate`），所以一次失败的更新不会把可用能力弄没。

整条链路都没有后台轮询或自动更新：静默替换用户正在依赖的工具属于越权（§4.8 的“配置与页面分工”在这里同样适用——每一件影响运行中能力的事都应该由用户按下按钮）。

### 4.13 让 MATLAB 显示 “DeepSeek”：一个只改一条消息的 stdio 桥

MATLAB 把连接方当作一个“客户端”来命名：命令窗口打印“<名字> is connected to MATLAB…”。（桌面标题追加的是固定后缀 `| Agent Connected`，与名字无关。）名字来自 MCP `initialize` 请求的 `clientInfo`——MathWorks 的 `connectionindicator.clientName` 先取 `Title`，为空才取 `Name`。

DSH 的 `@deepseek-ai/dsh-mcp-client` 把 `{ name: "dsh-mcp-client", version: "0.0.1" }` 写死在 `new Client(...)` 里，既不发 `title`，也没有任何配置字段可以覆盖；而 `matlab-mcp-server` 只认 MCP 协议里的这一处。于是插件在两者之间放了一个极小的 stdio 桥（`lib/mcp-bridge.js`）：

- 客户端→服务端方向按行解析，只把 `method === "initialize"` 的那一条的 `params.clientInfo.title` 补成 `agentName`；其余行原样返回（不做 JSON 往返），无法理解的输入也不会被改写；
- 服务端→客户端方向完全不过解析，直接 pipe，所以 MATLAB 代码输出了换行、非 JSON 噪声或大块内容都不受影响；
- 写入尊重子进程的回压（`write()` 返回 false 时暂停 stdin），`end` 时补发没有换行的最后一行并关闭子进程，SIGTERM/SIGINT 转发给服务端；
- 桥本身用 `process.execPath` 启动：宿主是 Electron 时配 `ELECTRON_RUN_AS_NODE=1`（已实测该二进制在 node 模式下运行本桥正常），是纯 node 时该变量无副作用，因此不依赖 PATH 上有没有 node；
- 启动探测也走同一个桥，避免“探测进程先连上 MATLAB、显示成另一个名字”的不一致。

为什么不去打 dsh-mcp-client 的猴子补丁、也不 fork 那个包：那会让插件与另一个包的内部实现绑死，一次升级就可能静默失效；而这条消息是插件**唯一**需要影响的东西，改写点就应该恰好这么小。代价是 stdio 路径上多一个 Node 进程，但它只做行切分与一次 JSON 解析，延迟可忽略，且失败会在连接阶段立刻暴露（探测先替用户发现）。

实测：真实二进制经真实桥初始化后，服务端日志记录 `"client-name":"dsh-matlab","client-title":"DeepSeek"`，即 `connectionindicator` 会采用 DeepSeek。

**同一个桥还负责“按对话的工作区目录”。** `useWorkspaceFolder` 打开后，MATLAB 的当前文件夹应当跟着**发起调用的那个对话**走，而一个 MATLAB 会话只有一个当前文件夹——它不能是服务端启动参数（那样只对第一个对话成立）。MathWorks 的 `evaluate_matlab_code` 恰好有一个 `project_path` 参数，语义就是“执行前把当前文件夹设到这里”，所以文件夹应该**随调用传递**：

- 宿主在 `tools/pre-execute` 里看到真正发起调用的 agent（`exec.agent.session`），用 DSH 的 `workingDirectory.get(session)` 取该对话的目录，写进一个很小的记录文件（`$DSH_HOME/matlab/workspace-folder.json`）；
- 桥在每条 `tools/call` 上读这条记录，只在工具是 `evaluate_matlab_code`、且模型没有自己给 `project_path` 时补上它；其它工具（`run_matlab_file` 等）的 schema 没有这个参数，模型自己提供文件夹时也以模型为准；
- 同步写文件是刻意的：`pre-execute` 返回 `next()` 之前记录必须落盘，异步写会与紧接着的调用抢跑。写失败只是丢掉一次提示，绝不阻断工具调用；
- 后写覆盖先写，这与设定本身的语义一致：**一个 MATLAB 只有一份当前文件夹**，两个对话同时调用时，谁最后调用，文件夹就属于谁。

为什么不在 `tools/pre-execute` 里直接改参数：DSH 在 `createExecution` 里就把 `arguments` 深冻结了，`pre-execute` 只能回答 allow/ask/deny；参数只能在传输层改，而这正好是这座桥已经存在的位置。翻车面也小：记录文件缺失或损坏时，桥原样转发调用。

### 4.14 安装本身：Release 包、热挂载、量出来的线路

商店里的 `url:` 是仓库，市场会先把仓库当成 `github:` 源：pnpm 解析 ref、下载整个仓库的 codeload 包、再按源安装——慢的是这几步，出错的也是这几步。1.2.0 起条目改写 `tarball:`：

```yaml
tarball: https://github.com/tedcriss/dsh-matlab/releases/latest/download/dsh-matlab.tgz
```

市场的 `installTargetFor` 对带 `tarball` 的条目直接 `pnpm add <that URL>`，于是安装变成“一个约 100 KB 的 `.tgz`”，且这个 URL 形态（`releases/latest/download/<不含版本号的文件名>`）正好是市场自己识别“可随 Release 更新”的那一种：它会去 `raw.githubusercontent.com/<repo>/<tag>/package.json` 核对版本，再把下一次安装指到 `releases/download/<tag>/<同一个文件名>`。所以资产名必须**不带版本号**，否则 `latest/download` 在下一个 Release 就 404——这既是商店规范，也是更新的前提。

资产名从历史的 `dsh-plugin-matlab.tgz` 迁到与仓库同名的 `dsh-matlab.tgz`（1.2.15 起两个名字同时发布、字节相同）。迁移只是换一个商店地址，但 `latest/download` 的文件名是照字面取的，两个渠道必须同时可下载，否则切换当天一定会有一半用户拿到 404——所以 `scripts/release.mjs` 与 CI 都发两份，而不是改一次地址就完事。

包内只放运行期文件（`lib/`、`client/`、`locale/`、`icon.svg`、`cordis.patch.yml`、`screenshots.json`）。`assets/cover.png` 与 `assets/settings.png` 留在仓库里给商店截图用，不进包——约 800 KB 的封面与 700 KB 的设置长截图对安装没有任何作用，却正好落在 Windows 查毒最愿意盯的那段时间里；包越小，被占用打断的窗口越小。README 里的截图引用因此改成绝对 URL，GitHub 与 npm 渲染都能取到。

**激活不再等诊断。** 之前 `--version` 与一次性 MCP 握手各要起一个服务进程，二者都在激活路径上；市场给热挂载的预算是 10 秒（`HOT_MOUNT_TIMEOUT_MS`），一个冷机器上加上查毒扫描就可能超时，超时后市场只能告诉你“重启后生效”。现在激活只做“本地发现 → 挂组件 → 返回”，版本与探测交给 `collectDiagnostics()` 在后台跑，结果写回 `status.server.version` / `status.probe`，`status.diagnostics` 从 `pending` 变 `done`。`failOnStartupError` 是唯一例外：那个开关的语义就是“探测失败就别激活”，所以它仍然同步等待并可能拒绝激活。

**“允许覆盖旧版本的文件”落在两处，各有各的理由。** 一是工具包：`installToolkit` 以前遇到已存在的目录就整份复用——哪怕它的 `.dsh-matlab-release.json` 记的是另一个 Release。那等于让“安装最新”在磁盘上留着一份旧目录；现在只有**同一个 tag** 才复用（两个窗口同时装同一版是正常竞态），不同 tag 或没有标记的目录（旧版 `git clone` 的产物）会在完整下载、解压之后被整体替换，旧版本独有的文件不会留在旁边。二是二进制：MathWorks 改过资产名，`matlab-mcp-server-<platform>-<arch>` 与旧的 `matlab-mcp-core-server-<arch>` 会在同一个 `bin/` 里并存；下载成功后把旧名字与 `*.download` 残留一起删掉，才是“这个插件只运行一个服务进程”。

**线路顺序是量出来的。** 区域决定候选前缀，但哪个前缀在这台机器的网络上最快，不是一个能写死的常量（公共前缀的可用性会变，而且同一前缀对 `HEAD` 与包体的响应也可能不同）。`rankRoutes()` 在真正下载前对候选加速线路各发一个 **1 字节的 Range GET**（`Range: bytes=0-0`，测完立即取消包体），把测到的线路按耗时排前、没测到的保持原序、直连永远收尾；一次下载的测量成本上限 4 秒，探测失败只是“保持原序”，不会把安装变成失败。`githubProxy` 也可以写多个前缀（逗号或空白分隔），它们和区域候选一起参与这次测量——这就是“自动选择加速线路”，而不是让用户抄一条他认为快的地址。

至于插件包自己的目录被 Windows 拒绝改名（`ERR_PNPM_EPERM`），那是 pnpm 的整目录替换与杀毒/索引扫描撞车，不是本插件运行期持有的句柄：包内没有原生模块、没有安装期脚本，二进制与技能都在 `$DSH_HOME/matlab`。能做的只有把要替换的东西变少（上面的包裁剪），并把恢复路径写清楚：市场会把 `package.json` 与 `pnpm-lock.yaml` 恢复原样，退出 DSH 再装一次即可。

### 4.15 Linux：软链、没有显示器、以及“桌面”这个词

插件的连接逻辑本来是平台无关的，但有两处把 Windows 的默认值当成了普适事实，到了 Linux 服务器上就变成错的：

**PATH 上的 `matlab` 常常不在安装目录里。** Windows 装完 MATLAB 后 `where matlab` 直接给出 `<root>\bin\matlab.exe`，所以“往上两级就是安装根”成立。Linux 上管理员更愿意把启动器放进 `PATH`：`/usr/local/bin/matlab → /usr/local/MATLAB/R2025b/bin/matlab`。按链接位置往上两级得到的是 `/usr/local`——它确实是个目录，也确实是 `bin` 的父目录，于是旧逻辑把它当成安装根交给 `--matlab-root`，服务再去猜。现在发现阶段先 `realpath()` 解开软链，并要求结果目录具备 MATLAB 自身的布局（`bin/` **且** `toolbox/`）；不满足就当作“PATH 没有告诉我们”，继续走平台安装目录。这条判断比“目录存在”严格，正是它把 `/usr/local` 挡在外面。

**“桌面”是一扇只在有屏幕的机器上存在的窗口。** `--matlab-display-mode` 默认 `desktop` 在 Windows/macOS 上是对的：用户与 MATLAB 共用一个屏幕。DSH 的网页版通常跑在服务器上，那里没有 `DISPLAY`，而厂商只在桌面存在时才把连接方名字写进窗口标题（`nodesktop` 下服务直接跳过这句问候，源码里写作 `skipping MCP connection title: MATLAB desktop not shown`）。所以默认值随平台走：Linux 用 `nodesktop`，把 MATLAB 当纯计算后端；需要那句问候时显式设回 `desktop` 并保证有 `DISPLAY`。这个默认在 schema 构造时决定（`DEFAULT_DISPLAY_MODE`），因为它描述的是**这台主机是什么**，不是某次调用要怎么做。

这两处都不改变“插件不实现 MATLAB 能力”的边界：它们只影响**哪一份安装**被命名、**用哪种启动形态**去命名它。

### 4.16 面向 DSH 0.3.0：声明的契约、沿用的字段、不变的那部分

DSH 0.3.0 换掉了若干插件可见面（执行环境改名 `exec-host`、Session 投影与状态迁到 `ctx.sessionData`、`sessionActivities` 改名等），本插件一个都没用到；`docs/upgrade-guide/v0.2.3-alpha.4/` 的 22 条与 `v0.3.0-alpha.1/` 的 1 条逐条核对后，没有一条落在本插件触碰的接口上。真正的变化是**声明方式**、**可选字段**，以及两个市场改从 npm 取版本与下载量，所以这次更新做五件事：

**1）声明支持的 DSH 版本。** 之前只有 `peerDependencies: "*"`，DSH 要靠“每个 `@deepseek-ai/dsh*` peer 都匹配”才放行；`*` 在 node-semver 里并不匹配预发布版，能装上只是因为依赖是 optional 的、真正的解析在安装范围里。现在 `package.json` 写 `engines.dsh: ">=0.2.3-alpha.4 <0.4.0-0"`：带 `engines.dsh` 时 DSH 只看这一条，peer 全部忽略；上下界都实测过（`0.2.3-alpha.4` 本机、`0.3.0-rc.1` 远端）。上界写 `-0` 是因为 DSH 用 `includePrerelease` 匹配，`<0.4.0` 会把 `0.4.0-rc.1` 也放进来——那不是“兼容 0.3.x”，那是猜。

**2）把 `dsh-mcp-client` 新露出的连接字段接出来。** 两个字段都只加在配置面，不改挂载逻辑：`toolLoading`（`eager` 默认 / `on-demand`，模型用 `mcp__matlab__load_tools` 按需加载工具定义）与 `startupTimeoutMs`（一次连接尝试的总预算，`0` 表示不设，因为开了 `initializeMatlabOnStartup` 时首次拉起 MATLAB 可能远超任何合理值）。两者在 0.2.3-alpha.4 的 schema 里就已存在，所以同一份代码在两个版本上行为一致；`startupTimeoutMs` 为 `0` 时**不下发该字段**，而不是下发非法的 `0`。

**3）路由显式写明访问策略。** `webServer.register` 的 `auth` 默认就是 `required`（没有 peer 的请求在进入 handler 之前就被拒），但默认值不是承诺：现在每条路由都写 `auth: 'required'`。这不是新增检查，而是把“这些路由只服务本 profile 的浏览器页面”从“框架恰好这样”变成“插件自己声明的”。实测：未认证 `GET /plugin/matlab/status` 与 `POST /plugin/matlab/config` 均为 401，带 browser peer 的同一请求为 200。

**4）一次 Release 发两个资产名。** 商店条目要从 `dsh-plugin-matlab.tgz` 迁到仓库同名的 `dsh-matlab.tgz`，而 `releases/latest/download/<name>` 的文件名是照字面取的，迁移期两个地址都必须可下载。发布 workflow 打一次包、复制成两个名字、两个都上传、两个都校验，并顺带检查包结构（必需文件、不夹带 `assets/`/`test/`/`scripts/`、512 KB 上限）。

**5）同一版本发布到 npm，且发布只有一个执行者。** 这不是“多一个渠道”的锦上添花：DSH 的两个市场都从 npm 读这件插件——dshmarket 的卡片版本与近 30 天下载量来自目录 feed，而 feed 只对**已发布到 npm** 的条目取这两个数；Desktop 的社区市场只在 npm `latest` 指向一个声明了 `dsh.bundle` 的包时才给“安装”按钮。

发布路径最终收成一条：**手动触发 `.github/workflows/release.yml`**（`gh workflow run release.yml -f version=X`），由它写版本号、推 bump commit、打标签、建 Release、发 npm、三处自检。之前的 `scripts/release.mjs` 本地发布已删除——它和 tag 触发的 CI 会各自 `pack` 一份，两个打包器的 tar 元数据不同，一次并发就把同一个版本发成了两份字节（v1.2.16 实测踩到，见 §5 的资产覆盖事故）。现在只有 CI 打包，所以“两个资产名同字节”“npm 包与 Release 同源”这两条不再依赖时序。

顺带记两条在 Windows 上做本地发布时踩过的坑，留作以后写类似脚本的参考：`npm.cmd` 在 Node 里不能无 shell spawn（CVE-2024-27980），要发布就得用 `node + npm-cli.js`；新包名首次发布会先挂一个 `0.0.0-stage` 占位（实测 95 秒后真版本才挂上），任何“发布后立刻校验”都必须轮询而不是只读一次。

下面这些看起来能“更贴合 0.3.0”，但刻意没做：

- **不改行 id**：`cordis.patch.yml` 里的 `matlab-agentic` 保持原样。0.3.0 只在 Creator 生成插件时要求 `<包名>:<id>` 形态，运行期没有这种校验；而现有 profile 的 `- id: matlab-agentic` 覆盖与设置命名空间都绑在这个 id 上，改名等于让所有已部署的配置静默失效。
- **不改成 `mcp-manager` 行**：`ctx.mcpManager.register()` 能把服务器接进 DSH 自己的 MCP 管理面，但本插件的 `command`/`args` 来自**运行期解析**（下载到的二进制路径 + 命名桥），而且它有自己的依赖进度、线路与状态面。为了一个 UI 归属去重排生命周期，风险大于收益。
- **不新增 `guidance` 提示段**：DSH 文档明确不鼓励插件往系统提示里加段落；MATLAB 的能力描述应当由 MathWorks 的工具与技能本身承担。
- **不复制 `working-directory-context`**：`dsh-base` 已经挂载它；插件只是通过 `ctx.workingDirectory.get(session)` 读目录（§4.13）。

### 4.17 第二个工具包：Simulink

MathWorks 把 MATLAB 与 Simulink 的技能包分成两个仓库，却让两者声明**同一个** MCP 服务（`matlab/matlab-mcp-server`）：技能不同，工具相同。所以这里不引入第二种连接，只把“一个工具包”推广成“一组工具包”，边界仍是“发现 → 校验 → 挂载”：

- **按类型（`kind`）建模。** `provision.js` 的 `TOOLKIT_SOURCES` 是唯一来源（`matlab` = `MATLAB Agentic Toolkit`，`simulink` = `Simulink Agentic Toolkit`），`TOOLKIT_KINDS` 决定安装、更新检查、删除与页面的顺序。`toolkit.js` 从 `manifest.yaml` 的 `display-name` 与目录名判定 `kind`，因此未来多一个工具包只需要加一条 source，页面与更新逻辑不用改。
- **缺什么补什么。** 激活时按 `kind` 判断缺哪个工具包，只下载缺的那些；已有 MATLAB 技能包的 profile 升级上来时，只会补 Simulink 那一份。`toolkitRoots` 非空表示用户自己提供目录，此时激活不再自动下载（设置页仍可手动安装），避免同一 `kind` 出现两份目录。
- **重挂载要带全。** 后台安装完成后重新发现的是**全部**来源（显式目录 + 插件数据目录），而不是只用刚装好那一个目录；否则补装 Simulink 会把已挂载的 MATLAB 技能目录挤掉。这条在测试里固定下来（“installing the missing toolkit keeps the catalog already on disk”）。
- **组名会重名，选择必须带类型。** 两个工具包各有 `aerospace`、`code-generation`、`control-systems`、`rf-and-mixed-signal`、`signal-processing` 五个同名组。`skillGroups` 因此写 `kind:name`（`simulink:signal-processing`）；裸组名继续接受，含义是“匹配所有工具包里的同名组”，也就是旧版本的语义。页面的开关直接提交 `id`，所以两个模块的“全选 / 清空”互不影响；必需组（Simulink 的 `model-based-design-core`）仍由 Host 强制补回。
- **一个服务器，两个扩展文件。** 两个工具包的 `mcp-server-extensions` 都进同一个 `--extension-file` 列表，所以 MCP 桥只连一次；技能目录则是每一组一个 root（§2 的理由不变）。
- **依赖表按行拆开。** 设置页的“依赖”从两行变三行（MCP Server / MATLAB / Simulink），检查更新与下载都按 `kind` 独立执行；“清空本地依赖”删除两个工具包目录与二进制。
- **每个仓库一个总开关，监视器只有一个。** 页面模块顶部是 `disableMatlabSkills` / `disableSimulinkSkills`：关闭后**该仓库提供的一切都不加载**——该 `kind` 的任何组都不挂载（必需组也不挂载），它的 `tools.json` 也不再作为 `--extension-file` 传给 MCP Server；MCP Server 本身、依赖表与磁盘上的文件不变，所以关掉再打开不需要重新下载。组选择仍由 `skillGroups` 单独解析，所以“关闭 → 打开”不会丢用户的逐组勾选；页面用解析结果画开关，关闭时**保留原来的勾选、只把开关置灰禁用**——用户看到的是“这些东西暂时不加载”，而不是“选择被清空了”。监视器属于技能提供方，一个 provider 同时拥有两个工具包的目录，因此它是“技能目录”一节里的一个开关（两个模块共用），而不是每模块各一个——复制成两个只会是同一值的两个控件。

限制：`manifest.yaml` 里没有类型字段，`kind` 只能从 `display-name` 与目录名推断；用户自建的裁剪目录因此可能落进 `other`，页面会为它单独显示一个模块，而不是把它当成 MATLAB 的技能组。

### 4.18 只替换有更新的、先下载后替换、随时可以取消

依赖的安装路径原本是“缺什么装什么”，而“下载最新依赖”是**先清后下**：停掉两个挂载、删掉三份产物、再按首次安装的路径重新下载。这条路径能工作，但它把三件事绑在了一起，每一件单独看都站不住：

1. **它替换了不需要更新的东西**。按钮的语义是“最新”，不是“重来”：一份已经是指定 Tag 的工具包与一个已经是最新 Release 的二进制，重新下载只会带来一次风险，而不会带来任何新内容。更糟的是，为了这份不需要的下载，正在服务的 MCP 桥与技能目录被停了一次。
2. **它先删后下**。删掉之后如果下载失败（线路抖动、镜像 502、用户点了取消），磁盘上就只剩一个失败状态，`recoverAfterFailedUpdate` 再把它从“已经删掉的”地方挂回来——它挂得回来的前提只是“其实什么都没删成”，这不是一个可以依赖的性质。
3. **没有取消**。`provisionTimeoutMs` 是唯一的中止方式，而它把“这个镜像太慢，我想换一条”变成了“等十分钟”。

现在的模型是**一个计划（plan）**：`{ install: { toolkits, server }, update: { toolkits, server } }`，三种入口只是构造不同的计划：

| 入口 | install | update |
| --- | --- | --- |
| 激活时的后台准备 | 缺失的（按 `kind` 分别判断） | 无 |
| 检查更新后替换 | 无 | 检查发现的 `outdated` |
| 下载最新依赖 | 缺失的 | 检查发现的 `outdated`（都没有则**不发请求**，回 `upToDate`） |

`applyPlan()` 按“工具包 → 挂技能目录 → 服务器 → 挂 MCP 桥”的顺序执行：技能目录的 `--extension-file` 必须先进同一个连接，所以目录要先挂。每个步骤的顺序是固定的：

```
下载并校验完整副本（*.incoming 解压 / *.download 边写边算 sha256）
  → beforeReplace()：停掉正在从它运行的那一半
  → 删旧、就位（Windows 上目标可能还被占用：有界重试）
```

`beforeReplace` 是这条边界的唯一用途：`installToolkit`/`updateToolkit` 与 `*McpServer` 都只在**完整副本已经就位之后**才回调它，`activate.js` 在这里 `disposeChild`。因此：

- **取消**（`POST /plugin/matlab/cancel`）只是把这次作业的 `AbortController` 拉掉。信号一路传到 `fetch`、看门狗与解压，`finally` 删掉 `*.incoming`/`*.download`，**已安装的版本与正在运行的连接一个都没动**。作业以 `stage: 'cancelled'` 结束、`phase` 回到 `ready`：那是一次选择，不是一次失败。
- **失败**同理：只有 `jobSwaps > 0`（已经停过某一半）时才需要从磁盘重挂，`remountFromDisk` 承担这件事。
- 取消与失败都不会让页面误报“已是最新”：`upToDate` 只在检查真的比过、且每一项都相等时返回。

为了“先下载后替换”在 Windows 上真的成立，替换本身要容忍“刚被关掉的进程还没放手”：`lib/fs-replace.js` 对 `EPERM`/`EBUSY`/`EACCES` 做约 2 秒的有界重试，其余错误立即上报。这比“多删一点东西让替换更容易成功”更诚实：占用是暂时的，权限不是。

### 4.19 代理是一种传输，不是第二种加速

中国大陆的慢与“这个网络只能走代理”是两个问题，解法也不能叠加：

- **加速前缀**替换的是**去向**——把 `github.com/…` 变成 `https://gh-proxy.com/https://github.com/…`，包体由镜像取回；
- **代理**替换的是**连接**——目标仍是 `github.com`，请求经由 `CONNECT` 隧道或 SOCKS5 转出去。

所以 `useProxy` 打开时，`resolveGithubAcceleration` 直接返回 `routes: [null]`（并把 `trafficProxy` 报给状态路由），区域、`githubProxy`、`DSHM_GITHUB_PROXY` 与市场状态全部不参与。页面对应地把“加速前缀 / 下载区域 / 当前线路”换成代理地址与“实际线路”。理由和 §4.10 里“不另建配置中心”一致：**同一个问题只能有一个答案**，否则用户要在两处保持一致，而任何一处失效都会表现成“插件坏了”。

实现上不自带依赖（运行时零依赖是这个插件的底线），`lib/proxy.js` 自己做两个握手：

- **HTTP(S) 代理**：`CONNECT host:port`，需要时带 `Proxy-Authorization: Basic …`；`https://` 代理先对代理本身做 TLS，再在隧道里对目标做第二层 TLS。
- **SOCKS5**（含 `socks5h://` 与 `socks://` 写法）：问候 → 可选用户名/密码 → `CONNECT`，**目标用域名（`0x03`）而不是本地解析出来的地址**——本地 DNS 往往正是需要绕开的东西。

隧道建好之后，请求本身交给 §4.10 那个 `node:https` 传输：`fetchWithSockets()` 接受一个“为这一跳打开 socket”的回调，重定向因此会自动为新目标重开隧道，而请求头、超时、看门狗、流式响应与摘要校验全部复用同一份代码。凭据只出现在代理握手时，状态路由与日志里只有 `scheme://host:port`。

代价与边界说清楚：代理只支持 `http`/`https`/`socks5` 三种，且不读 `HTTP_PROXY`/`HTTPS_PROXY` 环境变量（那是宿主的决定，插件不替它猜）；系统级代理仍由 DSH 自己的 `fetch` 承载，而本插件只在**用户显式打开开关**时才改用自己这条通道。

### 4.20 面向 DSH 0.4.0：放行声明、自带设置页的声明、以及卸载时的 Fiber 任务

DSH 0.4.0-rc.1 上，`blsc-beijing` 的 `web` profile 启动日志给出的唯一一条与插件有关的错误是：

```
dsh: skipping profile bundle "dsh-matlab": Error: Plugin dsh-matlab@1.3.9 is incompatible with dsh 0.4.0-rc.1: requirements {"engines.dsh":">=0.2.3-alpha.4 <0.4.0-0"}
```

0.3.0 时代把上界有针对性地写成 `<0.4.0-0`，所以 0.4 的候选版被拒绝，bundle 根本没加载。逐个核对 `v0.3.0-rc.4`、`v0.4.0-alpha.1`、`v0.4.0-alpha.2`、`v0.4.0-alpha.3` 四组 upgrade guide 后，没有一条落在本插件使用的表面上：`dsh-mcp-client` 的 `StdioConfig`、`dsh-skill-filesystem` 的 `Config`、`settings.describe/update`、`webServer.register` 的 `resource`/`handler`、`loader/volatile-update`、`tools/pre-execute` 与五个客户端槽位都保持原名与形状；被移除的 `dsh-agent-tool-presentation`、workflow/Ralph、旧 Forge、compaction、Session 投影、workspace 存储与 execution-host 接口本插件都没有用。因此这次不是迁移，而是把支持范围扩到 0.4，并把两个 0.4 已稳定、但之前没用上的官方面接进来。

**1）声明范围改为 `>=0.2.3-alpha.4 <0.5.0-0`。** 下界仍是最后实测过的 0.2.3-alpha.4；上界用 `-0` 排掉 0.5 的预发布。范围扩展的依据是 0.4.0-rc.1 的真实运行：Linux `blsc-beijing` 上用 `web-matlab-dev` profile 挂本地 checkout，`/plugin/matlab/status` 返回 `phase: ready`，`MATK-2026.12.a` + `SATK-2026.12.b` 两个工具包、所选 15 组 114 个技能、`matlab-mcp-server v0.17.0`、探测 7 个工具 / 2 个资源，MCP 桥子进程也确实拉起。`/plugin/matlab/config` 的一次保存（revision 0 → 1）完成重挂后仍是 `ready`，技能数不变。

**2）自带设置页的插件要显式关掉 schema 生成页。** 0.4.0 的 `settings.describe()` 给每个条目带 `autoGenerate`，官方 `dsh-settings` 文档要求“自带设置页的插件”在 `ctx.inject(['settings'], ...)` 的子 fiber 里以 effect 注册 `settings.configure({ auto: false }, ctx.fiber)`。本插件早就有专用页（§4.11），却没声明这一句——在会按 schema 生成页面的客户端上会多出一份重复入口。现在 `configureSettingsPresentation(ctx)` 按官方写法在 settings 服务出现时注册，服务晚到或更换也会重新挂；旧 DSH 的 `settings` 没有 `configure` 时什么也不做。实测 0.4.0 上条目描述从默认的 true 变为 `autoGenerate: false`，保存仍走同样的 `settings.update`。

**3）后台任务交给 Cordis 4.3 的 `Fiber.signal` / `Fiber.task`。** 0.4.0 同步了 Cordis 上游的 fiber 任务能力：`fiber.signal` 在卸载开始时 abort，`fiber.task(callback)` 让卸载等待任务 settle。之前（§9）后台下载只靠 `void` 跑着，卸载后继续写盘，并在已经 inactive 的 ctx 上挂子插件；现在 `beginJob` 把 `applyPlan` 放进 `fiber.task`，把 signal 的 abort 转发到同一个 `AbortController`，`applyPlan` 在卸载路径上不再 `remountFromDisk` / `remount`，`mountShutdown` 同时清掉待触发的重挂定时器。`probeMcpServer` 也接受 `signal`：卸载时 kill 探测子进程，已 aborted 的 signal 连进程都不再 spawn（探测本来就是后台诊断）。旧版 Cordis 没有这两个成员，代码用 `typeof` 判断后走原路径，0.3.x 的行为不变。

刻意没跟进的 0.4 新能力：多目录 Workspace、会话全文搜索、辅助模型、Session/PTC 与 execution-host 接口都与“把 MathWorks 的 MCP 工具和技能挂进 DSH”无关；execution host 下 DSH 对未声明 `host` 的 MCP 工具本来就会在策略前报 `HOST_UNSUPPORTED`，插件不改写这个语义。也不把 `workingDirectory.get(session)` 换成新的 `host(session)`：后者是另一个执行主机上的目录，而 MATLAB MCP Server 是本机子进程，传过去只会给它一个它看不到的路径。

## 5. 失败模式

每条失败都有确定的归属和可读的后果：

| 失败点 | 行为 | 用户看到 |
| --- | --- | --- |
| 发布时两个资产名被并发写入不同字节 | workflow 不覆盖已存在资产（无 `--clobber`），改由先写入者胜出 | 曾经发生一次（v1.2.16：115,858 / 116,144），改用单一发布者后不再有时序窗口 |
| 找不到工具包 | `autoProvision` 为真则按 `kind` 安装缺失的最新 Release（`toolkitRoots` 非空时不动），否则告警继续 | 日志 + `status.toolkit` 缺一项；工具仍可用 |
| `skillGroups` 里有未知组 | **激活失败**（配置错误自包含，尽早失败） | 报错里列出所有可用组名 |
| 找不到 MATLAB | 告警继续，让 MCP 服务自己报错 | `status.matlab: undefined` + 服务 stderr |
| 二进制缺失 | 后台下载；本次启动的工具稍后挂载 | 日志 `downloading …`；`status.phase: provisioning` → `ready` |
| 二进制缺失且无法下载 | 后台任务失败，`status.error` 写明每条线路的原因 | 日志 + 状态路由；下次启动重试 |
| `autoProvision` 关闭且二进制缺失 | **激活失败**，报错给出三条可行建议 | 明确的下一步 |
| 一条加速线路失败 | 换下一条线路，记录失败原因 | 日志里逐条列出；`status.github.routes` 显示链条 |
| 首次准备花光预算（`provisionTimeoutMs`） | 后台任务失败，写明各线路原因与未尝试条数 | 启动已经完成，不受影响 |
| 加速前缀配置非法 | **激活失败**，给出 `https://gh-proxy.com` 这种写法 | 配置错误早失败 |
| `DSHM_GITHUB_PROXY` 非法 | 告警并忽略该变量，继续解析区域与市场前缀 | 日志一条 warning |
| 打开代理但地址为空/非法 | **激活失败**（页面保存时也会先拦下），给出 `http://127.0.0.1:8080` 这种写法 | 配置错误早失败 |
| 代理拒绝隧道或握手失败 | 该次下载失败并写明原因（`the proxy refused the tunnel …`）；不退回直连，因为用户已经声明了出口 | 页面显示检查/下载失败，改地址或关开关 |
| 设置页写非 volatile 字段 | 400，页面显示 DSH 的报错 | 只有 `.volatile()` 能从页面改 |
| 写路由误用 `resource` | 框架对非 GET/HEAD 直接 405，保存/检查/安装全部失效 | 1.0.1 起写路由用 `handler`，并用真 HTTP 测试锁住 |
| 两个窗口同时改配置 | 409，页面重新载入当前值 | revision 冲突 |
| profile 没有 `settings` 服务 | 503，页面提示改 `cordis.patch.yml` | 极简组合仍然可配置 |
| 后台准备期间改设置 | 重挂排队到准备完成，日志随后一行 `settings applied` | 不会出现两套挂载 |
| 检查更新时网络不可用 | 两项各自记录 `error`，页面显示检查失败 | 只读探测，不改变任何东西 |
| 命名桥无法启动 | 探测/连接失败，报错里带桥的路径与服务端 stderr | 不会假装连上 |
| 更新时下载中断 | 状态 `failed`，磁盘上的旧副本下次启动仍可使用 | 日志写明原因 |
| 检查后发现没有更新 | `started: false, upToDate: true` | 页面显示“已是最新” |
| 下载被取消 | 作业以 `stage: 'cancelled'` 结束，`*.incoming`/`*.download` 删除，已安装的版本与连接不动 | 页面提示“下载已取消，未完成的文件已删除” |
| 取消时正好在替换 | `beforeReplace` 已跑过（`jobSwaps > 0`），`remountFromDisk` 把磁盘上的版本重新挂回来 | 能力不丢，日志写明重挂 |
| 替换时目标仍被占用（Windows） | `fs-replace` 对 `EPERM`/`EBUSY` 重试约 2 秒，之后按失败上报 | 失败原因就是系统的原因，不伪装成功 |
| 探测失败 | 告警；`failOnStartupError` 为真则失败 | `status.probe.error` + stderr |
| MCP 桥连接失败 | 记录 `phase: "failed"` 与原因；不中断 profile | 错误日志 + 状态路由 |
| 技能注册服务不存在 | 告警跳过技能，工具照常 | 日志说明 profile 未加载 skills |
| `apply` 返回了非 `undefined` 值 | **fiber 卸载**，`TypeError: Invalid effect` | 见 §4.9；已修复并有回归测试 |

“配置错误立刻失败、运行时依赖缺失降级继续”这条线是刻意划的：前者用户能立刻修，后者可能只是暂时没装。

## 6. 兼容性与版本

- 插件对 DSH 侧只依赖两个公开包：`@deepseek-ai/dsh-mcp-client` 的 `StdioConfig`（`transport/serverName/command/args/env/cwd/toolCallTimeoutMs/toolLoading/startupTimeoutMs/failOnStartupError`）与 `@deepseek-ai/dsh-skill-filesystem` 的 `Config`（`providerName/includeDefaultRoots/customSkillDirs/watch`）。二者都是稳定文档化字段；
- 从 DSH 0.4.0 起，插件还按官方范式接了三个**可选**面：用 `settings.configure({ auto: false }, ctx.fiber)` 声明自带设置页（settings 服务没有 `configure` 时跳过）；用 Cordis 4.3 的 `Fiber.signal` / `Fiber.task` 在卸载时中止并等待后台下载（旧版 Cordis 没有这两个成员时回退到原路径）；`probeMcpServer` 接受 fiber signal 以在卸载时结束探测子进程。这三项都有测试，见 §4.20；
- 支持的 DSH 版本写在 `engines.dsh`（`>=0.2.3-alpha.4 <0.5.0-0`），见 §4.16 与 §4.20；已实测的运行时是 `0.2.3-alpha.4`（Windows，MATLAB R2023b）、`0.3.0-rc.1`（Linux，MATLAB R2025b）与 `0.4.0-rc.1`（Linux，MATLAB R2025b），都能激活到 `phase: ready` 并跑通真实 MCP 调用；
- 插件自身的版本只在 `package.json` 里写一次：`lib/version.js` 读它，MCP 探测的 `clientInfo` 与状态路由的 `plugin`/`version` 都取自那里，发版时不必改第二处；
- `peerDependencies` 用 `*`：真实的解析由 DSH 运行时的安装范围（installation scope）提供，写死小版本反而会在 DSH 升级时阻止加载；
- MATLAB 侧只依赖**文档化的 CLI 与文件格式**：`--matlab-*` 参数、`bin/` 布局、Release 资产名、`manifest.yaml` 的 `skill-groups` / `mcp-server-extensions`、`skills-catalog/<group>/<skill>/SKILL.md`。这些是 MathWorks 公开契约，插件不含版本号判断，因此新版工具包无需改插件；
- `manifest.yaml` 的解析是**目标式**的：只抽两个 section，读不懂就回退到扫描 `skills-catalog/` 目录，永远不因为格式演进把技能丢掉。

## 7. 安全

- 子进程只用 argv 传递参数，不拼接 shell 字符串；`shell: false`；
- 下载只从 MathWorks 的 GitHub（Release 资产或该 tag 的源码包），经可选的反代前缀（仅 `https://`、无凭据/查询串）。**二进制按 GitHub Release API 为每个资产公布的 `sha256` 摘要校验**：摘要优先直连 `api.github.com` 读取（镜像不能同时充当包体与摘要的唯一来源），下载中边写临时文件边算哈希，不一致即删临时文件、拒绝安装并换线路；直连 API 不可达时退回加速线路读取摘要（弱于直连，但仍能发现截断与损坏），联网条件连摘要都取不到时才在日志注明“本次未校验”并继续。字节数与 Release 公布值（或响应 `content-length`）不一致同样视为截断并拒绝；先写临时文件再原子改名并置可执行位，同时保留体积下限与文件头检查（Windows 要求 `MZ`，POSIX 接受 ELF/Mach-O 或 `#!` 脚本），防止镜像的 HTML 错误页被当成程序。工具包没有可核对的上游 `digest`（GitHub 按 tag 动态生成源码包），因此校验“完整且结构正确”：`content-length`、gzip CRC、tar 头校验和，**拒绝任何绝对路径、`..` 段或指向目标目录之外的符号链接**，只解压到一个空的暂存目录，完整成功后才替换旧目录——公共反代在上游失效时常用自家 HTML 错误页冒充 200，不能把它当程序或技能装上；
- 解压后不执行任何来自工具包的内容：技能是 `SKILL.md` 文本，`tools/tools.json` 只是 MCP 工具定义；插件本身只运行 MathWorks 的 `matlab-mcp-server` 二进制；
- **越界判断在 1.2.1 修正过一次**：原先用 `resolve(path).slice(resolve(root).length)` 比较，目标路径比安装根短时会切出空串，于是被判为“目录内”，`../../outside` 这样的符号链接会被真的创建。现在改用 `path.relative()`：`..` 段、绝对路径与跨盘符都算外部；`test/archive.test.js` 增加了“深根 + 短目标”的用例复现该形态（Linux CI 先发现了它，Windows 上恰好没触发）；
- 不读取、不写入 MATLAB 许可证或凭据；`dsh-mcp-client` 默认会清理名字含 `KEY/PASSWORD/SECRET/TOKEN` 的环境变量，插件只补充 `WINDIR`（Windows 上 MATLAB 必需）；
- 状态路由只读、无副作用，且仅在 profile 里有 `ctx.webServer` 时注册；写路由使用 carrier 的 `handler`，校验同源与 `application/json`，body 上限 256 KiB；
- MathWorks 遥测默认关闭（`disableTelemetry: true`，透传 `--disable-telemetry=true`）；只有用户显式取消勾选才会向 MathWorks 发送使用数据。插件自身不收集、不上报任何遥测；
- 工具调用本身的高风险（执行任意 MATLAB 代码）由 DSH 既有的权限与审批机制在 `tools/pre-execute` 上治理，插件不另开审批通道，也不弱化它。

## 8. 验证标准

设计是否成立，用这几条判定（均已在本机实测通过）：

1. **真机握手**：插件自己下载到 `$DSH_HOME/matlab/bin` 的 `matlab-mcp-server.exe` v0.16.0，探测返回 5 个工具、2 个资源、协议 `2025-06-18`；
2. **真机发现**：`$DSH_HOME/matlab` 里取到二进制与含 24 组的工具包（`.dsh-matlab-release.json` 记录 `MATK-2026.11.a`），MATLAB 根由 环境变量 / PATH / 注册表 / 安装目录 发现（本机为 `R2023b`）；
3. **绑定正确**：默认选中全部 24 组（158 个技能），技能根为各 `skills-catalog/<group>` 目录；MCP 参数含 `--matlab-session-mode=auto --matlab-root=… --matlab-display-mode=desktop --log-folder=…`；
4. **规则正确**：`existing` 模式自动丢弃 `--matlab-root` / `--matlab-display-mode` / `--initial-working-folder` 并给出警告；
5. **失败可读**：未知技能组、缺失二进制、探测失败、桥连接失败各自有不同的、可操作的报告；
6. **技能格式兼容**：158 个 `SKILL.md` 的 `name` 全为 kebab-case 且与目录同名、`description` 齐全——这很关键，因为 DSH 的 filesystem provider 对不合格技能是**静默丢弃**，不会告诉模型“这个技能坏了”；
7. **配置契约**：用真实 schemastery 校验 `Config` 的默认值、枚举与类型拒绝路径；并验证 `.volatile()` 字段经 `resolveOptions` 解包后能取到用户设置（否则设置会被静默忽略）。
8. **首次获取走加速线路且不占启动**（本机实测）：激活 0.10 秒返回 `phase: provisioning`；后台 `github: gh-proxy.com -> ghfast.top -> direct (region china)`，19.9 MB 二进制经 `gh-proxy.com` 装好、`--version` 返回 `v0.16.0`，`MATK-2026.11.a` 源码包（3.36 MB / 1433 个文件）2.4 秒装完并挂上 24 组 / 158 个技能，真实 MCP 握手 5 工具 / 2 资源，随后 `phase: ready`；第二次启动 0 次下载、0 后台任务。
9. **设置页与进度对话框的宿主契约**：`test/api.test.js` 覆盖 `state/progress/config/provision/update/dependencies` 六条路由、写路由必须是 `handler`（并用本地 HTTP server 复刻 carrier 的 GET/HEAD 规则做真 POST）、非 volatile 拒绝、503 与 409 冲突、405/415/403、必需技能组无法被排除、遥测默认值，以及**保存后立即读回已保存值**（`state.config` 与滞后 120 ms 的 `state.options` 不一致时以已保存值为准）；`test/activate.test.js` 覆盖组清单投影、`loader/volatile-update` 触发的重挂（含 MATLAB 根与加速线路重解析）、下载进度的百分比、清空依赖（只删插件自己的产物并清空状态）与“先清后下”的下载顺序。真实浏览器里的渲染需要在重启后目视确认（插件代码无法在宿主运行期间重启宿主），这一条注明为“待目视”，不冒充已验证。
10. **下载校验**（本机实测，2026-11-11）：经 `gh-proxy.com` 下载 v0.16.0 二进制 19,905,376 字节，摘要 `7c70fdc6…d1883ea` 与 GitHub Release API 公布值一致（`verified: true`），下载 URL 被钉在 `releases/download/v0.16.0/…` 而不是跟随 `latest`；单元测试覆盖摘要不符、Release 公布字节数不足、响应 `content-length` 不足、无法读取元数据时降级为“未校验”、以及镜像代为转述摘要五条路径。工具包源码包（3,359,163 字节 / 1433 文件）经同一前缀安装成功，`content-length` 缺失时结构与 CRC 校验仍通过。
11. **跨 DSH 版本与跨平台**（2026-12-13 实测）：`0.3.0-rc.1`（Linux，MATLAB R2025b）上以 Release 包安装后启动 `web` profile，`/plugin/matlab/status` 返回 `phase: ready`、24 个技能组、工具包 `MATK-2026.11.b`、服务 `matlab-mcp-server v0.16.2`、探测 5 工具 + 2 资源；同一版本在 `0.2.3-alpha.4`（Windows，MATLAB R2023b）上激活并完成真实 MATLAB 调用。未认证请求在两边都是 401（§4.16 第 3 点）。
12. **代理、取消与“只换有更新的”**（2026-12-13 实测）：经 `http://192.168.6.1:38151` 与 `socks5://192.168.6.1:38152` 各下载一次 v0.17.0 二进制（20,062,048 字节，`verified: true`，SHA-256 与 Release 公布值一致），并经同一代理安装 MATLAB 工具包（1600 个文件）；同一代理下 `releases/latest` 探测与 Release 资产列表都能读到（`source: api`）。`test/proxy.test.js` 用进程内的 CONNECT 代理与 SOCKS5 代理覆盖握手、认证、重定向重开隧道、拒绝隧道与中途 abort；`test/provision.test.js` / `test/release.test.js` 覆盖“取消后 `*.incoming`/`*.download` 被删除且旧版本完好”“`beforeReplace` 只在校验通过后调用”“回调拒绝替换时旧版本存活”；`test/activate.test.js` 覆盖“只替换 outdated 的那一个”“缺什么装什么”“全都最新时 `upToDate` 且不发请求”与取消路由的 202/409；`test/client-page.test.js` 覆盖代理开关隐藏加速配置、地址为空时保存被拦下、以及依赖节里的取消按钮会发到宿主。
13. **DSH 0.4.0-rc.1 兼容与卸载生命周期**（2026-12-28 实测，Linux `blsc-beijing`）：用本地 checkout 建 `web-matlab-dev` profile，`/plugin/matlab/status` 为 `phase: ready`，两个工具包 `MATK-2026.12.a` / `SATK-2026.12.b`、15 组 114 个技能、服务 `matlab-mcp-server v0.17.0`、探测 7 工具 + 2 资源，MCP 桥与服务器子进程都在；一条 `/plugin/matlab/config` 保存（revision 0 → 1）后的重挂仍为 `ready` 且技能数不变；实机日志确认 `fiber.task`、`fiber.signal` 与 `settings.configure` 存在并生效，设置描述符的 `autoGenerate` 为 `false`。`node --test` 共 254 项，251 通过、0 失败、3 跳过（需真实 MATLAB MCP Server 或 devDependency 的集成项）。0.4.0 的新增卸载语义由 `test/activate.test.js` 的“Cordis fiber task”用例与 `test/probe.test.js` 的 abort 用例固定。

## 9. 已知限制与后续方向

- **Workspace 级隔离**：目前是 profile 级单例（`serverName: matlab`）。若将来 DSK 支持按 Agent/workspace 覆写插件配置，同一 profile 里跑两个独立 MATLAB 会话才可实现（`dsh-mcp-client` 本身支持按 scope 复用命名空间）。
- **不使用 MCP 资源注入**：`guidelines://coding` 等资源已可被模型通过 MCP 资源工具按需读取，但不会自动进入系统提示。自动注入属于 DSH 的资源策略问题，不在这里私开通道。
- **不管理 MATLAB 安装本身**：`matlab-install-products` 技能可以让 Agent 参与安装，但安装过程仍归 MATLAB。
- **Simulink 只是顺带支持**：检测到 Simulink 工具包时会加载其技能组与 `tools/tools.json` 扩展；未做针对 Simulink 的专门验证（本机未安装 Simulink）。
- **加速路线跟随 DSH，不另建配置中心**：插件读 DSH 市场持久化的区域与前缀，也接受 `DSHM_GITHUB_PROXY` 与自己的 `githubProxy`（见 §4.10）。若 DSH 将来改变市场状态的存放位置或字段名，插件会退化为“直连 + 配置前缀可用”，不会因此无法启动；反过来说，插件不会把自己的线路写回市场状态，两边的写入权仍归 DSH。
- **代理只认显式开关**（§4.19）：`useProxy` 打开时用 `proxyUrl` 指定的 http(s)/socks5 代理；插件**不读** `HTTP_PROXY`/`HTTPS_PROXY`，也不探测系统代理——那是宿主的领域，插件只在用户明确要求时改用自己的通道。三种协议之外的代理（socks4、PAC 脚本）不支持。
- **首次启动有一段“工具还没出现”的窗口**：获取在后台（本机实测二进制 52 秒、工具包 2.4 秒），期间模型看不到 MATLAB 工具与技能，`status.phase` 为 `provisioning`。这是为了不越过 DSH Desktop 的 60 秒启动上限（§4.7）；想让首次启动等到完成，用 `provisionWaitMs`（但必须 ≤ 60 秒）。若将来 DSH 提供“安装期预置”或“就绪前阻塞但不判失败”的机制，这一段应该交给它。
- **后台挂载依赖 Cordis 的延迟 `ctx.plugin`**：DSH 0.4.0 起用 `Fiber.task` / `Fiber.signal` 在卸载时中止并等待后台下载（§4.20），任务不会再在 inactive ctx 上挂子插件；没有这两个成员的老 Cordis 仍是原行为——后台挂载会以 “inactive context” 失败并被记录为 `status.error`，但不会污染进程。成功路径已由 `test/activate.test.js` 的“never holds activation”用例覆盖。
- **设置页的字段集合等于 volatile 集合**：想从页面改一个字段，就得把它标成 `.volatile()`，代价是该字段的变更不再走“重启插件”的默认语义，而由本插件自己重挂（§4.11）。这是有意的交换：页面要即时生效，就必须自己承担重挂的正确性，而重挂路径有测试覆盖；若将来某个字段需要“重启才生效”的语义，就别把它放进页面。
- **进度对话框可以取消**（§4.18）：取消只中止这一次传输，删掉未完成的临时文件，已安装的版本与正在运行的连接都不动；关掉对话框仍然只是隐藏，后台继续。
- **stdio 路径上多一个桥进程**（§4.13）：只改 initialize，其余透传；如果将来 DSH 的 MCP 客户端支持 `clientInfo.title`，这个桥应当直接删掉。
- **更新只由用户触发**：没有后台轮询、没有自动更新（§4.12）。想“始终最新”的部署可以自己跑一次 HTTP 调用 `POST /plugin/matlab/dependencies`（`{"action":"download"}`），但插件不会替人决定；清空依赖同理，必须用户确认。
- **外部安装器不再参与**：`~/.matlab/agentic-toolkits` 与它的 `config.json` 都不再被读取（§4.4），所以安装器里选的 MATLAB 版本偏好不再影响 DSH；多版本共存时请显式设 `matlabRoot`。
