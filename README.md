<p align="center"><img src="assets/icon.svg" width="96" height="96" alt="dsh-computer-use 图标"></p>

<h1 align="center">dsh-computer-use</h1>

<p align="center">
  <a href="https://awesome-dsh-plugin.com"><img src="https://awesome-dsh-plugin.com/badge.svg" alt="Awesome DSH Plugin"></a>
  <a href="https://www.npmjs.com/package/@copylee/dsh-computer-use"><img src="https://img.shields.io/npm/v/@copylee/dsh-computer-use" alt="npm"></a>
</p>

在 DeepSeek Harness 里交代一个任务，让模型用你已经安装的 Windows 应用完成它。它可以打开应用、读界面、点击和输入，也可以在操作后检查结果。你可以在屏幕上看着它做，随时暂停或接手。

> **可以这样说**：「打开记事本，把下面三条待办写进去，保存到桌面，最后告诉我文件名。」

![顶部进度胶囊实时显示思考和步骤，光标滑行点击填写报销单，提交后展开思考与步骤并交还控制](assets/demo-bar.gif)

*演示：模型填写一张报销单。顶部胶囊滚动显示思考（思考时图标冒出 … 气泡）和最近两步；光标沿缓动曲线滑到目标，点击时有涟漪动效；提交后自动等待页面、读出单号；点步骤即可展开完整思考与步骤，结束时交还电脑控制。画面由真实的 helper 渲染，镜头跟随鼠标。*

## 典型场景与核心特色

### 1. 协作式电脑控制：你圈给 AI 看，AI 圈给你看

光标还是那一个，但沟通不必只靠聊天框。AI 操作时你发现不对，点胶囊上的画笔（或先暂停再点），屏幕上直接圈出问题、写一句话，按 Enter 发送：AI 收到一张画上了你的编号标记的截图、每个标记在截图里的坐标、圈内读出的文字和你的备注，随即继续，并优先按你说的改。反过来，遇到只能由你完成的一步（密码、验证码、需要你拿主意的选项），AI 用 `show_user` 在屏幕上手绘一圈、旁边写好提示，胶囊转为「等你操作」，你处理完点 ▶ 继续，AI 拿到新截图接着做。

![AI 圈出密码框等你输入；你又圈出写错的邮箱并留言，AI 按圈画改正后登录](assets/demo-collab.gif)

*演示：AI 填好邮箱后圈出密码框、暂停等你输入；继续之后你发现邮箱后缀写错，用画笔圈出来写一句「邮箱后缀写错了，是 team.cn」，AI 收到圈画后先改邮箱再登录。*

### 2. 常驻 Codex 协作光标 + Set-of-Marks 编号标图（密集同名按钮精准定位）

面对表格、后台系统里多个同名「编辑 / 通过」按钮，调用 `ui_elements({ marks: true })` 为每个交互控件叠加编号角标（`#1`、`#2`…），模型按 `#编号` 直接精准操作（页面变更或执行动作后自动失效防误点）；进入操控模式后，Codex 风格光晕与徽章全程伴随指针无重影，点击后按手势变色带细微涟漪，并优先走后台 UIA 语义触发（三态防双点，超时绝不重复物理点击）。

![三行同名「编辑 / 通过」按钮经编号标图后按 #5、#6 精准点中第二行](assets/demo-codex-cursor-som.gif)

*演示：开启编号标图后，画面切到模型实际看到的标注截图，再按 `#5`「编辑」、`#6`「通过」只处理第 2 行。*

### 3. 零依赖 Windows 原生 OCR + 参数化宏一键重放（Canvas / 自绘界面）

遇到无障碍树为空或稀疏的 Canvas、图表、游戏或自绘客户端，自动回退 Windows 内置 `Windows.Media.Ocr`（无需额外安装运行库）识别中英文文字与可点击坐标；日常重复步骤可通过 `app_skill save_macro` 保存为带参数的动作宏，配合 `type({ replace: true })` 一键重放，大幅减少调用轮次与 token 消耗。

![Canvas 自绘界面控件树为空，Windows OCR 识别文字和坐标后改备注并确认审批，再存成宏](assets/demo-ocr-canvas.gif)

*演示：整页都是 Canvas，读不到控件。改用 Windows OCR 识别出 18 行文字和坐标，整段替换备注、点「确认审批」，最后把流程存成带参数的宏。*

### 4. 安全护栏与防误点（密码框硬保护 + 窗口遮挡 `WINDOW_CHANGED`）

同时检测 UIA `IsPassword` 与 Win32 `ES_PASSWORD` 结构位：密码框内容自动脱敏为 `[password]` 且拒绝自动输入，始终交由本人填写；坐标点击前自动核对前台窗口位移/缩放与弹窗遮挡，遇到突发通知弹窗时返回 `WINDOW_CHANGED` 中止盲点。

![点到密码框时自动暂停交给本人填写；登录按钮被突然弹出的窗口挡住时取消点击](assets/demo-safety-guards.gif)

*演示：点到密码框时识别出 `IsPassword`，胶囊转为暂停，由你本人输入；准备点「登录」时一个真实的置顶弹窗挡住了按钮，点击前核对目标窗口发现不对，取消点击，弹窗消失后再点。*

## 可以用它做什么

| 场景 | 可以交给 DSH 的任务 |
| --- | --- |
| 浏览器 | 用当前已打开的 Chrome，在同一窗口的新标签打开网址，填写表单并检查确认提示；开启本地调试端口时支持轻量 CDP 网页元素读取。 |
| 办公软件 | 在 Word、WPS 或记事本中输入和整理内容（支持流式段落粘贴与 `replace: true` 一键替换），按指定位置保存，再确认文件名。 |
| 桌面与自绘应用 | 打开计算器、微信、文件资源管理器或 Canvas/自绘软件（自动索引开始菜单/注册表并支持系统托盘唤醒），结合 UIA、编号标图与 Windows 原生 OCR 完成任务。 |

## 一次操作是怎么完成的

- **按需惰性感知 + 省 Token。** 支持窗口截图（画面未变自动去重、紧凑/标准清晰度分档）、Windows UI Automation 定向查询（`ui_elements({ query, role })`）与**增量 Diff（`diff: true`，重复观察最高省 94% 字符）**、**Set-of-Marks 编号标图**、**Windows 内置 OCR** 以及可选本地 **Chromium CDP** 严格单标签快车道。
- **确定性语义操作 + 参数化宏。** 支持 `ui_action` 幂等 UIA Pattern（`set_checked`、`expand`/`collapse`、`select`、`set_value`），「填字段 → 提交 → 等成功提示」可放入同一个 `computer_batch`；跑通的固定流程还能存为参数化动作宏一键重放。
- **生态协同与经验沉淀。** 内置 7 模块零依赖 C# Helper（系统自带 `csc.exe` ~350ms 编译）；检测到已安装 [`@copylee/dsh-office`](https://github.com/copylee711/dsh-office) 时自动协同路由 Word/Excel/PPT 到原生 COM 后台编辑；设置页「应用技能」支持折叠搜索与弹窗编辑，输入框支持 `@` 引用运行中窗口。

## 操控期间，你仍然掌握主动权

- **三档会话启用方式**：在 **设置 → 电脑控制** 可选「按会话开启（默认关闭）」「新会话默认开启」或「总是开启（隐藏输入框左下角「电脑控制」胶囊）」；也支持 `/cu on|off|toggle|status|reset|stop|revoke <应用>` 快捷控制。
- **圈画沟通**：胶囊上的画笔按钮（或 ⋯ 菜单里的「圈画屏幕告诉 AI」）打开画笔层，AI 自动暂停；圈出一处或几处、写一句备注，Enter 发送，Esc 取消，右键撤销上一笔。AI 需要你动手时，会在屏幕上圈出位置并写明要做什么，等你点继续。
- **实时接管感知 + 顶部进度胶囊**：开始操控后，屏幕四周亮起橙色光晕，屏幕顶部的进度胶囊滚动显示一行思考（思考时图标上冒出 … 气泡）和最近两步，⋯ 菜单收纳暂停、跳过等待、展开、输入新指令等操作（也可换成紧凑 / 标准 / 详情三档卡片）；简短中间回复留在胶囊内，持续输出的正文会在输出过程中切回 DSH；你随时可按 **Esc** 暂停，或直接用鼠标点击/滚轮/键盘接管——插件会自动将脱敏操作语义（控件名称、窗口、坐标，绝不记录密码与输入明文）实时同步给 AI，让它顺着你的意图继续。
- **多会话租约与纵深安全**：全工具覆盖单机桌面控制租约（防止多 Agent 并发互抢鼠标），统一拦截密码管理器、密码框（UIA `IsPassword` + Win32 `ES_PASSWORD`）、命令解释器启动及跨标签页 CDP 读取；内置 `pnpm run bench` 8 场景基准回归测试与一键导出脱敏诊断报告。

正文一开始输出，就回到 DSH 对话阅读。可查看[暂停时的胶囊](assets/demo-paused.png)和[任务结束的画面](assets/demo-complete.png)。授权范围、截图和剪贴板的处理规则见[数据与权限](docs/privacy.md)。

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
