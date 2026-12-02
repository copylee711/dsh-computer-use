# dsh-computer-use

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)
[![npm](https://img.shields.io/npm/v/@copylee/dsh-computer-use)](https://www.npmjs.com/package/@copylee/dsh-computer-use)

在 DeepSeek Harness 里交代一个任务，让模型用你已经安装的 Windows 应用完成它。它可以打开应用、读界面、点击和输入，也可以在操作后检查结果。你可以在屏幕上看着它做，随时暂停或接手。

> **可以这样说**：「打开记事本，把下面三条待办写进去，保存到桌面，最后告诉我文件名。」

![Computer Use 按控件名填写测试报名表，暂停后继续提交，进度卡片显示完成结果](assets/demo-form.gif)

*演示 1：按控件名填写表单，中途按 Esc 暂停，继续后提交并读出确认文字（右下角迷你进度卡片实时展示思考与操作时间线）。*

## 典型场景与核心特色

### 1. Codex 风格协作光标 + Set-of-Marks 编号标图（密集同名按钮精准定位）

面对表格、后台系统里多个同名「编辑 / 通过」按钮，调用 `ui_elements({ marks: true })` 为每个交互控件叠加编号角标（`#1`、`#2`…），模型按 `#编号` 直接精准操作；操作时 Codex 风格指针沿缓动曲线滑行到落点，点击后按手势变色带细微涟漪，并优先走后台 UIA 语义触发（可选物理点击后毫秒级还原真实鼠标）。

![Set-of-Marks 编号标图与 Codex 协作光标滑行点击演示](assets/demo-codex-cursor-som.gif)

### 2. 零依赖 Windows 原生 OCR + 参数化宏一键重放（Canvas / 自绘界面）

遇到无障碍树为空或稀疏的 Canvas、图表、游戏或自绘客户端，自动回退 Windows 内置 `Windows.Media.Ocr`（无需额外安装运行库）识别中英文文字与可点击坐标；日常重复步骤可通过 `app_skill save_macro` 保存为带参数的动作宏，配合 `type({ replace: true })` 一键重放，大幅减少调用轮次与 token 消耗。

![Windows 原生 OCR 识别自绘界面与参数化宏一键重放演示](assets/demo-ocr-canvas.gif)

### 3. 安全护栏与防误点（密码框硬保护 + 窗口遮挡 `WINDOW_CHANGED`）

同时检测 UIA `IsPassword` 与 Win32 `ES_PASSWORD` 结构位：密码框内容自动脱敏为 `[password]` 且拒绝自动输入，始终交由本人填写；坐标点击前自动核对前台窗口位移/缩放与弹窗遮挡，遇到突发通知弹窗时返回 `WINDOW_CHANGED` 中止盲点。

![密码框硬保护与窗口遮挡 WINDOW_CHANGED 防误点演示](assets/demo-safety-guards.gif)

## 可以用它做什么

| 场景 | 可以交给 DSH 的任务 |
| --- | --- |
| 浏览器 | 用当前已打开的 Chrome，在同一窗口的新标签打开网址，填写表单并检查确认提示；开启本地调试端口时支持轻量 CDP 网页元素读取。 |
| 办公软件 | 在 Word、WPS 或记事本中输入和整理内容（支持流式段落粘贴与 `replace: true` 一键替换），按指定位置保存，再确认文件名。 |
| 桌面与自绘应用 | 打开计算器、微信、文件资源管理器或 Canvas/自绘软件（自动索引开始菜单/注册表并支持系统托盘唤醒），结合 UIA、编号标图与 Windows 原生 OCR 完成任务。 |

## 一次操作是怎么完成的

- **多通道看清界面。** 支持窗口截图（画面未变自动去重、紧凑/标准清晰度分档）、Windows UI Automation 控件树、**Set-of-Marks 编号标图**、**Windows 内置 OCR** 以及可选本地 **Chromium CDP** 网页通道；截图坐标自动换算 DPI 缩放与多显示器偏移。
- **连续完成几步，可复用为宏。** 「填字段 → 提交 → 等成功提示」可放入同一个 `computer_batch`；跑通的固定流程还能存为参数化动作宏一键重放。
- **应用经验自动沉淀。** 内置 Word、Excel、Chrome、微信等应用技能笔记，打开对应应用时自动附带；输入框内也可直接 `@` 引用运行中的 Windows 窗口。

## 操控期间，你仍然掌握主动权

- **三档会话启用方式**：在 **设置 → 电脑控制** 可选「按会话开启（默认关闭）」「新会话默认开启」或「总是开启（隐藏输入框左下角「电脑控制」胶囊）」；也支持 `/cu on|off|toggle|status|reset|stop|revoke <应用>` 快捷控制。
- **可见、可停、可接管**：开始操控后，屏幕四周亮起橙色光晕，迷你卡片上方显示思考内容、下方保留操作时间线；按 **Esc** 暂停/继续，点 **停止** 结束本轮，或直接在卡片上打字纠偏。
- **内置安全边界与排障**：默认按应用授权，自动拦截密码管理器、密码框与命令解释器启动（`cmd`/`powershell`/`mshta` 等）；设置页提供**一键检查更新**（并发探测 npmjs 与 npmmirror）及**一键导出脱敏诊断报告**。

正文一开始输出，就回到 DSH 对话阅读。可查看[暂停时的卡片](assets/demo-paused.png)和[任务结束的画面](assets/demo-complete.png)。授权范围、截图和剪贴板的处理规则见[数据与权限](docs/privacy.md)。

## 安装并试一次

需要 **Windows 10 2004+ 或 Windows 11**，以及 **DeepSeek Harness 0.2.0-rc.2 或更新版本**。在 DSH 桌面版的 **插件 → 添加插件** 中输入 `@copylee/dsh-computer-use`，安装后启用。

第一次可以试试「打开计算器，算 1234 × 5678，然后读出结果」。支持图片输入的模型可以看截图；纯文本模型可以读取应用提供的无障碍控件和窗口文字。游戏、画布和部分自绘界面可能需要截图定位。Web GUI 安装方式和常见问题见[安装与排障](docs/getting-started.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [安装与排障](docs/getting-started.md) | 桌面版与 Web 安装、第一次操作和常见问题 |
| [操作指南](docs/usage.md) | 示例任务、授权、暂停与接管、应用技能 |
| [设置参考](docs/settings.md) | 截图、输入方式、浮层和 Web GUI 地址 |
| [Agent 工具](docs/tools.md) | 工具清单、控件定位、批量动作与文字结果 |
| [数据与权限](docs/privacy.md) | 模型可见数据、截图缓存、剪贴板与 Windows 限制 |
| [开发与验证](docs/development.md) | 架构、构建、Windows 冒烟测试和本地联调 |

[MIT License](LICENSE)
