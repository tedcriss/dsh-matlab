# 商店提交材料

本文件是 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 收录所需的全部内容。

> **1.3.0（2026-12-13）：新增 Simulink Agentic Toolkit 支持，尚未提交商店。** 插件现在同时安装
> MATLAB 与 Simulink 两个工具包（各自独立检查更新），设置页的“依赖”多出 Simulink 一行、技能组拆成
> “MATLAB 技能组”与“Simulink 技能组”两个模块。线上条目仍是 1.2.x 的描述；下次开 PR 时，`description`
> 两行都需要补上 Simulink，建议文案（把 §2 的两行追加/替换为）：
>
> ```yaml
>   en: 'Connector for MathWorks'' official MATLAB and Simulink Agentic Toolkit skills and the MATLAB MCP Server. Requires a local MATLAB R2021a or later. The two skill catalogs are enabled per toolkit on the settings page. The toolkits are provided by MathWorks'' official repositories https://github.com/matlab/matlab-agentic-toolkit and https://github.com/matlab/simulink-agentic-toolkit; they call the native MCP server, so your AI works in a fully standardized way. Its HTTP routes require an admitted browser peer. By default (autoProvision) it downloads the MathWorks MCP Server binary and the newest releases of both toolkits on first use; MathWorks telemetry is disabled by default.'
>   zh: 'MathWorks 官方 MATLAB / Simulink Agentic Toolkit 技能包 + MATLAB MCP Server 连接器。要求本机版本为 MATLAB R2021a 及以上。设置页按工具包分别开关技能组。两个技能包由 MathWorks 官方仓库 https://github.com/matlab/matlab-agentic-toolkit 与 https://github.com/matlab/simulink-agentic-toolkit 提供，调用原生 MCP 服务器，让你的 AI 规范化工作。它的 HTTP 路由需要已认证的浏览器 peer。默认（autoProvision）会在首次使用时下载 MathWorks MCP Server 二进制和两个工具包的最新 Release；MathWorks 遥测默认关闭。'
> ```
>
> 同时这次把“触发率 90% 以上”“完全规范化”两句换成可核实表述（“调用原生 MCP 服务器”），并把 1.2.15
> 起路由已显式 `auth: 'required'` 的事实写进描述——原条目里“HTTP 路由没有 DSH 访问检查”那句已经过时。

> **1.3.9（2026-12-13）：下载可取消、只替换真正有更新的依赖、新增 http(s)/socks5 代理开关。** 条目描述里
> 没有描述下载行为，所以**这次不需要改任何字段**；下次若有别的改动要开 PR，可以在描述里补一句可核实的
> 能力说明，例如 `only outdated dependencies are replaced, a running download can be cancelled, and an
> http(s)/SOCKS5 proxy can carry both the update check and the download`。

## 0. 已有 PR 与审查意见（截至 2026-11-16）

| PR | 状态 | 审查结论 | 本次条目如何处理 |
| --- | --- | --- | --- |
| [#13361](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/13361) | 已合并 | 合并时在 main 上补了前置条件与默认行为（MATLAB R2021a+、`autoProvision` 首次下载、遥测默认值），并说明“措辞如需调整，直接开 PR 改条目” | 保留前置条件、`autoProvision` 默认行为与遥测默认值这三句 |
| [#14160](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14160) | 已合并 | 要求下载后核对 GitHub Release 资产的 `digest`（sha256，优先直连 `api.github.com`），不一致拒绝安装；实现后他会把描述里“不做校验”那句拿掉 | 1.1.9 已实现（边下边算哈希、校验失败删临时文件并换线路）；新描述保留“verified against the SHA-256 digest …”，不再出现“不校验” |
| [#14185](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14185) | 已合并 | 合并时保留了加速线路披露，并补充“摘要经镜像读取时只能发现损坏/截断”这一限定 | 两段都原样保留：线路披露 + “If api.github.com cannot be reached the digest is read through the same mirror …” |
| [#14195](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14195) | 已关闭（未合并） | **`name` 必须是 `owner/repo`**。纯显示名会让站点标题变成 `tedcriss/MATLAB Agentic Toolkit`、README 链接读成 MathWorks 官方产品；存量显示名是历史遗留，合并时会被改回；想要更直观的链接文字应改仓库名并走改名流程 | `name` 保持 `tedcriss/dsh-matlab`，本次 PR 不碰 `name`；需要更好链接文字时另走仓库改名 |
| [#14203](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14203) | 已合并 | 为条目增加 `tarball:`，指向 v1.1.9 的预构建资产（钉 tag、资产名带版本号） | 保留 `tarball` 字段，改为 `releases/latest/download/dsh-plugin-matlab.tgz`：资产名已不带版本号，正是 `contributing.md` 推荐的第一种形态；钉 tag 的 `download/<tag>/` 形态不被市场的“可随 Release 更新”识别（`release-updates.ts` 只认 `latest/download/<asset>`），会让商店永远装同一版 |
| [#14507](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14507) | 已关闭（未合并，原样重交为 [#14606](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14606)） | 按作者要求换成更短的描述：官方技能包 + 原生 MCP 连接器、MATLAB R2021a+、设置页技能组开关、官方仓库来源。保留了作者给出的“触发率 90% 以上”与“完全规范化”表述；这两句没有代码或公开基准支撑，评审可能要求可核实来源 | 该 PR 提交后先被关闭、又重开，重开后的 PR 一直没进评审队列；按作者要求关掉它，在新分支上原样重交（条目内容一字未改） |
| [#14606](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/14606) | 已合并，但改动被覆盖 | 与 #14507 完全相同的改动；2026-11-12T17:39Z 由 fkysly 合并，无评审意见 | 合并 4 分钟后维护者的批量提交 [`49e787f9`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/commit/49e787f9)（"Describe merged entries by what they do and disclose defaults (round 1, update batch)"）把两行描述改回长版本，线上条目因此没有保留短描述 |
| [#15729](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/15729) | 待评审 | 与 #14606 逐字相同的两行短描述（同一目标 blob `c151541`），从 `main`（`af6a618`）新开分支 `update/tedcriss-dsh-matlab-entry` 提交；标题与正文按“一次新修改”重写，不提历史 PR | 条目内容不变，仍是 §2 的短描述；维护者 11-12、11-16 仍在做“补全描述与默认行为”的批量改写，若这次又被改回，应先与维护者确认编辑口径，而不是反复重交 |
| [#22723](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/22723) | 待评审 | 只改 `tarball:` 一行：资产名从 `dsh-plugin-matlab.tgz` 迁到仓库同名的 `dsh-matlab.tgz` | §2 的条目；插件从 1.2.15 起**同时发布两个资产名**，所以新旧两个地址都能装，切换不会中断 |

没有未处理的 inline review / review 意见：上表已合并/已关闭 PR 的 `reviews` 与 `pulls/*/comments` 都是空的，反馈都在合并说明与关闭说明里，已逐条对应到上表；#15729 刚提交，尚无评审。

## 1. 变更背景（1.2.x）

- 商店改为从 **Release 的预构建包**安装：包约 102 KB（原 793 KB），资产名不带版本号，`latest/download` 因此不会在下一个 Release 失效，市场也能沿它识别新版本；
- 激活不再等待 `--version` 与 MCP 握手探测（改为后台诊断 `collectDiagnostics`），**通常不需要重启 DSH**：市场热挂载这一行，刷新页面即可；
- `githubProxy` 可写多个前缀，下载前用 `HEAD` 实测、最快者优先；旧工具包目录与旧资产名的二进制在替换时清掉；（1.2.x 历史；1.3.11 起下载只有 `direct` / `prefix` / `proxy` 三种单路线方式，不再测速、排名或自动回退，见 README / DESIGN §4.10）
- 1.2.1 修了工具包解压器的越界判断（符号链接目标比安装根短时被误判为目录内），由新增的 Release 流程在 Linux 上跑测试时发现。

## 2. 要提交的唯一文件

路径：`data/plugins/tedcriss__dsh-matlab.yml`（覆盖已有同名文件）

> **本文件是线上条目的逐字副本**（2026-12-13 读 `main`）。描述里的两句话不是作者写的，是维护者在批量
> 改写时补的披露：`autoProvision` 首次下载、遥测默认关闭，以及“HTTP 路由没有 DSH 访问检查”。前两句与
> 代码一致；第三句对应的是本插件 1.2.14 及更早的路由——**1.2.15 起每条路由都显式写 `auth: 'required'`**
> （没有 browser peer 的请求在进入 handler 前就被拒，实测 401），所以那句话可以缓一缓再改，但改它不属于
> 本次提交的范围，本次只换 `tarball`。

```yaml
url: https://github.com/tedcriss/dsh-matlab
name: tedcriss/dsh-matlab
category: tools
tarball: https://github.com/tedcriss/dsh-matlab/releases/latest/download/dsh-matlab.tgz
description:
  en: 'Connector for MathWorks'' official MATLAB Agentic Toolkit skills and the MATLAB MCP Server. Requires a local MATLAB R2021a or later. Skill groups can be enabled individually on the settings page. The toolkit is provided by MathWorks'' official repository https://github.com/matlab/matlab-agentic-toolkit; the trigger rate for MATLAB-related operations is over 90%, and it calls the native MCP server, so your AI works in a fully standardized way. Its HTTP routes have no DSH access check, so a web page open in your browser could call them. By default (autoProvision) it downloads the MathWorks MCP Server binary and the newest Agentic Toolkit release on first use; MathWorks telemetry is disabled by default.'
  zh: 'MathWorks 官方 MATLAB Agentic Toolkit 技能包 + MATLAB MCP Server 连接器。要求本机版本为 MATLAB R2021a 及以上。支持在设置页自定义开启技能组。该技能包由 MathWorks 官方仓库 https://github.com/matlab/matlab-agentic-toolkit 提供，MATLAB 相关操作触发率达到 90% 以上，可以调用原生 MCP 服务器，让你的 AI 完全规范化工作。它的 HTTP 路由没有 DSH 的访问检查，浏览器里打开的网页可以调用它们。默认（autoProvision）会在首次使用时下载 MathWorks MCP Server 二进制和最新的 Agentic Toolkit；MathWorks 遥测默认关闭。'
```

> **本次（1.2.15）唯一的改动是 `tarball` 的资产名**：`dsh-plugin-matlab.tgz` → `dsh-matlab.tgz`。两者在同一个 Release 上字节相同；旧地址继续有效，直到商店条目完全切换。

> **1.2.15 起同名 npm 包也已发布（`dsh-matlab`）。** 目录 feed 会给这条填上 `npm` / `version` / `downloads`（近 30 天下载量，dshmarket 卡片上的 `↓` 就是它），`install` 自动从 tarball 形式切成 `dsh plugin --profile web add dsh-matlab`；`tarball` 字段保留作兜底。发布由 `.github/workflows/release.yml` 一次做完（GitHub Release + 同一版本发 npm，经 OIDC 可信发布），入口是手动触发：`gh workflow run release.yml -f version=X`。发版**不随 commit 自动发生**。

说明：

- 只有 `description.en` 是必填；`zh` 已有，保持同步。
- `name` 保持 `owner/repo`：这是 #14195 关闭说明里明确的格式要求，**不要**改成 `MATLAB Agentic Toolkit` 这类显示名；想要更直观的链接文字只能走仓库改名流程。
- **`tarball` 的资产名必须不带版本号。** 商店规范要求 GitHub Release 托管的 `https` `.tgz`；`releases/latest/download/<文件名>` 只在请求时解析 `latest`，文件名是照字面取的。带版本号的名字在下一个 Release 就会 404。本仓库的 `scripts/release.mjs` 与 `.github/workflows/release.yml` 每次都发布 `dsh-matlab.tgz` 与 `dsh-plugin-matlab.tgz` 两个名字、同一份字节，就是为了这一条，以及从旧地址平滑迁移。
- 这个 URL 形态也是 DSH 市场识别“可随 Release 更新”的唯一形态：它读 `raw.githubusercontent.com/tedcriss/dsh-matlab/<tag>/package.json` 核对版本，再把下一次安装指向 `releases/download/<tag>/dsh-matlab.tgz`。换成 `download/vX.Y.Z/` 也能装，但会失去自动更新。
- 描述按作者要求改成了短版本。能对上代码的是：插件不实现 MATLAB 能力（只挂载 MathWorks 的 MCP Server 与技能目录）；“设置页自定义开启技能组”对应设置页的 24 个技能组开关；“官方仓库提供”对应工具包默认取自 `matlab/matlab-agentic-toolkit` 的 Release。**“触发率 90% 以上”与“完全规范化”没有代码或公开基准支撑**，是作者的表述；#15729 评审若追问，应改成可核实说法（例如“交给原生 MCP 服务器执行”“按 MathWorks 的工具与技能规范工作”）。
- 不加 `icon:`：商店回退到作者头像，`icon.svg` 仍是插件自己的图标。
- 不加 `npm:`：没有 npm 包，这一项也不允许手写；`tarball` 已覆盖“预构建安装”。

## 3. 截图：声明在**本仓库**里

商店的详情页截图不从上面那个 YAML 里写，而是读插件仓库自己的 `screenshots.json`；数组顺序就是展示顺序，**第一张就是首图**：

- `screenshots.json` → `["assets/cover.png", "assets/settings.png"]`
- `assets/cover.png` → **首图**：MathWorks 的 MATLAB Agentic Toolkit 封面（1600 × 1647，蓝色渐变底、MATLAB 峰线标记，以及 “MATLAB Agentic Toolkit / MATLAB 智能体工具包” 字样）
- `assets/settings.png` → **设置 → MATLAB 整页长截图**（1600 × 6238，含一行状态（阶段、MATLAB、MCP Server、工具/资源数）与刷新、“依赖”三列表与三个动作、全部 24 个技能组、带自动发现值/示例占位符的输入框、三处段控与三个开关，以及固定在底部的保存条）

> 1.2.11 起设置页按 DSH 官方设置面的版式重做（分节 + 头发丝分隔 + 段控 + 固定保存条，字段说明基本删掉，见 DESIGN.md §4.11）。**`assets/settings.png` 需要按下面第 69 行的方法重截一次**；文件未换之前，商店详情页展示的仍是 1.2.10 的旧版式。

1.2.0 起截图不再进安装包（`package.json` 的 `files` 去掉 `assets` 与 `docs`），但仍在仓库里给商店读；README 的图片引用已改成绝对 URL，两处都能显示。

首图没有直接放 4120 × 4240 / 3.5 MB 的原图：缩到 1600 px 宽并做 PNG 优化后约 800 KB，商店卡片的缩略图本来就走 `images.weserv.nl` 按高度缩放，只有点开大图才会取这个尺寸。

想换图只需替换文件并调整 `screenshots.json` 的顺序再推本仓库，不用到商店仓库开 PR，下一次夜间构建自动生效。

生成方式（可复现）：在 DSH Web 界面打开 设置 → MATLAB，用浏览器开发者工具把设置面板的滚动容器撑到内容高度（`overflow: visible; height: auto`），再把技能组列表的 `max-height` 去掉，然后对设置面板做整页截图（`Page.captureScreenshot`，`captureBeyondViewport`，`scale: 2`）。

## 4. PR 标题与正文

标题（只换资产名，其余字段一字不动）：

```text
Update tedcriss/dsh-matlab: point the tarball at the repository-named asset
```

正文：

```markdown
## What this updates

`tedcriss/dsh-matlab` (first listed in #13361) — one file, my own entry.

The plugin now publishes its release asset under its repository name, so the
entry's `tarball` moves to the new name:

```
- tarball: .../releases/latest/download/dsh-plugin-matlab.tgz
+ tarball: .../releases/latest/download/dsh-matlab.tgz
```

Release v1.2.15 attaches **both names with identical bytes**
(`dsh-matlab.tgz` and the historical `dsh-plugin-matlab.tgz`), so the currently
listed URL keeps resolving while entries move over; nothing breaks for anyone
installing during the switch.

`url`, `name`, `category` and both descriptions are unchanged.

## Checklist

- [x] Changed one file: `data/plugins/tedcriss__dsh-matlab.yml` (my own entry)
- [x] `package.json` still declares `dsh.bundle`
- [x] Repo is older than 1 day
- [x] `category: tools` is the right fit
- [x] Repo has the `dsh-plugin` topic
- [x] `tarball` is an `https` GitHub Release asset ending in `.tgz`, with a
  version-free file name, and it resolves today
```

## 提交前自查

1. `package.json` 的 `dsh.bundle` 仍在（CI 第一步会读它）；
2. 仓库满 1 天（早已满足）；
3. `screenshots.json` 指向的文件确实在 `main` 上，且首图排在第一位（`assets/cover.png`、`assets/settings.png`）；
4. PR 只改 `data/plugins/tedcriss__dsh-matlab.yml` 一个文件，不动别人的条目与生成的 README；
5. `tarball` 指向的资产在最新 Release 上确实存在，且直连可下载：
   `curl -sIL "https://github.com/tedcriss/dsh-matlab/releases/latest/download/dsh-matlab.tgz?cb=1" | head -1`
   （旧名 `dsh-plugin-matlab.tgz` 同一 Release 上也有，切换期两条都能装）；
6. 描述与代码一致：短描述里的“设置页自定义开启技能组”对应 24 个技能组开关、“官方仓库提供”对应默认取自 `matlab/matlab-agentic-toolkit` 的 Release、“调用原生 MCP 服务器”对应 MCP 工具直连；“触发率 90% 以上”与“完全规范化”是作者表述，无公开基准；
7. `name` 仍是 `owner/repo`（#14195 的关闭说明）；
8. 条目里没有 `npm:`/`icon:` 这类不允许手写或会引入不可担保外链的字段。

#15729 的条目内容与 #14606 合并时的目标 blob（`c151541`）逐字相同，那份内容已跑过商店自己的校验器（`scripts/lib/entries.mjs` 的 `readEntries` + `validateEntries`）：**0 个问题**，`tarballProblem()` 返回 `null`。本次只换 `tarball` 的文件名，域名、`/releases/` 段与 `.tgz` 后缀都不变，仍然满足同一套校验。

## 5. 提交方式

商店的条目已经存在（`data/plugins/tedcriss__dsh-matlab.yml`），所以这是一次**修改**，只需要改一行：

```bash
git clone git@github.com:awesome-dsh-plugin/awesome-dsh-plugin.git
cd awesome-dsh-plugin
git fetch origin main && git checkout -b update/tedcriss-dsh-matlab-tarball origin/main
# 只把 data/plugins/tedcriss__dsh-matlab.yml 的 tarball: 换成 §2 的 dsh-matlab.tgz
npm ci && node scripts/generate-readme.mjs   # 与商店 CI 同一套条目校验；README 不要提交
git add data/plugins/tedcriss__dsh-matlab.yml
git commit -m "Update tedcriss/dsh-matlab: point the tarball at the repository-named asset"
git push <你的 fork> HEAD:update/tedcriss-dsh-matlab-tarball
gh pr create --repo awesome-dsh-plugin/awesome-dsh-plugin --base main \
  --head <你的 fork>:update/tedcriss-dsh-matlab-tarball \
  --title "Update tedcriss/dsh-matlab: point the tarball at the repository-named asset" \
  --body-file <(sed -n '/^```markdown$/,/^```$/p' docs/STORE.md)
```

- 只改一个文件、只改一行；**不要**手工编辑两个 README（合并后 `sync-readme.yml` 会重新生成），也**不要**顺手改描述——本次没有动描述，改了反而会让评审去核对无关的措辞；
- 分支从**上游** `main` 新开（fork 的 `main` 可能落后），否则 gate 的 stale-fork 检查会失败；
- 商店 CI 不下载也不解包提交里的 tarball，只检查 URL 的形状（`https`、GitHub 域、含 `/releases/`、以 `.tgz` 结尾），所以 §“提交前自查”第 5 条要自己跑一遍。
