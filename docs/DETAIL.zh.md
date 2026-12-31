# 让你的 AI，真正用上 MATLAB 与 Simulink

![MATLAB 与 Simulink 智能体工具包](https://raw.githubusercontent.com/tedcriss/dsh-matlab/main/assets/cover.png)

从一句需求，到编写代码、运行验证、分析数据和绘图，让 MATLAB 与 Simulink 成为你的 AI 助手随时可用的工作台。

## 为什么选它？

**当前 DSH 插件市场中，唯一同时接入 MathWorks 官方 MATLAB / Simulink 技能包与 MATLAB MCP Server 的插件。** 两套技能包提供专业工作方法，MCP 服务器让 AI 能在本机 MATLAB 中运行代码、检查问题、执行测试，形成从思路到结果的完整流程。

- **官方技能，专业加持**：MATLAB 技能覆盖信号处理、雷达、图像、AI、优化等领域；Simulink 技能覆盖基于模型的设计、验证、代码生成与物理建模。两者都来自 MathWorks 官方仓库。
- **技能按需开启**：设置页里 MATLAB 技能组与 Simulink 技能组各占一个模块，可以只保留与你的工作相关的组，减少上下文占用，让技能选择更聚焦。这也符合 [MathWorks 官方建议](https://github.com/matlab/matlab-agentic-toolkit#run-matlab-workflows-using-agent-skills) 的 Agent 使用方式。
- **少些配置，尽快开工**：自动发现本机 MATLAB。**Windows x64 与 Linux x64** 的发布包已内置官方 MCP Server 与两套技能包，安装后首次启用即可使用；以后每次启动 DSH 都会在挂载前比较版本，发现本地较旧就自动用包内副本覆盖更新（更新的本地版本保留），并在右下角提示依赖已自动更新。其他平台在首次运行时再下载同样的依赖。依赖仍可在设置页清空、检查与更新。
- **下载由你控制**：“下载最新依赖”只下载真正有更新的依赖，已经是最新 Release 的不会被重装；下载过程中可以随时取消，而且**新副本完整且校验通过之前不会替换**，所以取消或失败都不会弄坏正在使用的安装。下载设置只有三种模式：**直连**、**前缀加速**（一个 HTTPS 前缀）与**使用代理**（HTTP(S) / SOCKS5 地址）；页面只显示所选方式的字段，每种方式只走自己的一条路线、不会自动回退，出错时先显示原始错误，再在下方给出中文建议。
- **跨平台、跨版本**：Windows、macOS 与 Linux（无显示器时自动用 `nodesktop`）；支持 DSH 0.4.0-rc.1 起的 0.4.x（`engines.dsh` 已声明），已在 0.4.0-rc.1、0.4.0-rc.2 与 0.4.1-alpha.1 上验证并支持 Agent Mode，工具定义过多时还可切换为按需加载。
- **对话内快捷入口**：发送框左侧的 MATLAB 按钮可为一个新对话临时禁用/启用 MATLAB，也能一键重置 MCP 连接或直接打开插件详情页。逐对话开关只在发送第一条消息前可用：禁用后图标变灰，该对话不暴露任何 MathWorks 技能名称、MCP 工具/schema、按需工具目录、服务器说明或资源服务器名；system prompt 还会强制要求模型拒绝本对话中的一切 MATLAB/Simulink 操作，并说明必须新开启用 MATLAB 且未临时禁用的对话。其他对话与其他 MCP 服务器不受影响；重置只重建连接，不会删除 MATLAB、技能包或设置。

## 已安装？三步开始

1. **准备 MATLAB**：本机需已安装并可正常使用 MATLAB R2021a 或更新版本，以及任务所需的工具箱（用 Simulink 技能组时还需要 Simulink）。
2. **打开“设置 → MATLAB”**：确认依赖与连接状态（Windows x64 / Linux x64 的发布包会从本地提供依赖；其他平台在首次运行时下载）；若未找到 MATLAB，可手动指定安装目录。
3. **选择技能组并保存**：MATLAB 与 Simulink 的组默认全部开启，建议按工作需要精简；两套技能包各自的核心组为必需项。随后直接在对话中提出需求。

试着对 AI 说：

> 检查本机 MATLAB 版本和已安装的工具箱，然后生成一段含噪正弦信号，运行频谱分析并绘图，向我解释结果。

或者，用 Simulink：

> 用 Simulink 建一个带 PID 控制器的一阶对象模型，运行仿真并绘制阶跃响应。

**现在，把你手头的 MATLAB 任务交给它。**

[完整说明与常见问题](https://github.com/tedcriss/dsh-matlab#readme) · [反馈问题](https://github.com/tedcriss/dsh-matlab/issues)
