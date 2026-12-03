# Agent 工具

[返回功能介绍](../README.md) · [操作指南](usage.md) · [设置参考](settings.md)

| 工具 | 用途 |
| --- | --- |
| `computer` | 截图、点击、移动、拖动、滚动、输入（支持 `replace: true` 一键全选替换）、按键、等待和放大。 |
| `computer_batch` | 按顺序执行多个动作，遇错即停；中途换成别的前台窗口/对话框或浏览器跳转后，在下一个按坐标的鼠标动作前停下；`type` 读回后对不上也会停。并支持 `macro` + `params` 一键重放已保存的参数化动作宏。默认在末尾回传一张截图。 |
| `ui_elements` | 读取窗口的 UI Automation 控件，包括打开的菜单。传入 `marks: true` 输出 **Set-of-Marks 编号标图**（可用 `target: "#12"` 直接定位）；传入 `text: true` 读取窗口文字（自动兜底 CDP / Windows OCR）；传入 `ocr: true` 调用 Windows 内置 OCR；传入 `cdp: true` 读取本机 Chromium 调试端口 DOM 元素。 |
| `open_application` | 按应用名或 exe 路径启动应用（已索引开始菜单、桌面快捷方式、注册表 `App Paths` 与卸载表），或聚焦已有窗口并从系统托盘恢复应用。打开 HTTP(S) 地址时，优先在当前已核验且获准的 Chrome 窗口中开新标签。 |

要沿用当前 Chrome，先按应用名聚焦它，再将网址传给 `open_application`。如果同一窗口里有本轮记录的 DSH Web 标签，插件只会操作新开的工作标签页面，标签栏、整窗快捷键和原 DSH 标签仍受保护。
| `show_user` | 在用户屏幕上手绘一圈并写一句提示（`target` 控件名或 `#编号`、`region` 区域或 `coordinate` 坐标）。`wait: true` 时暂停并等用户点 ▶ 继续，返回新截图和用户做过的操作；用于密码、验证码、需要用户决定的选项，或指给用户看某个东西。`choices`（2–8 个控件名、`#编号` 或 `x1,y1,x2,y2`）把候选全部圈出编号，用户点一个，返回选中的是哪个（或用户写的备注）。卡片和光晕都关闭、或设置里关掉了「需要你动手时暂停等待」时不会等待，会提示改在对话里问。用户用禁区笔圈出的区域在本轮内不能点击、拖拽、滚动，也不能向区域内获得焦点的控件发送按键；区域跟随它所在的窗口移动。用户选完后会再找一次所选控件，已消失或移动时在结果里提醒先截图。 |
| `browser` | 在后台标签页里处理网页（AI 自己的浏览器，或装扩展后用你的浏览器）：`open` 打开、`snapshot` 列出编号控件、`click` / `type` / `key` / `scroll` / `select` 按编号或坐标操作、`navigate`（含 back / forward / reload）、`read` 读正文、`screenshot` 截图、`dialog` 处理弹窗、`show` 把页面给用户看、`tabs` 列出、`close` 关闭。不动用户的鼠标、键盘和前台窗口；拒绝往密码框输入。详见[后台浏览器与扩展](browser.md)。 |
| `windows` | 列出、聚焦、最小化、最大化、还原或关闭窗口。`tidy` 将原本最小化或在托盘的窗口放回原状态，并列出本轮打开的窗口。 |
| `clipboard` | 读写剪贴板文本。 |
| `switch_display` | 列出显示器，或切换截图和坐标所用的屏幕。启用自动截图且模型支持图片时，切换后附上新屏幕截图。 |
| `request_access` / `list_granted_applications` | 申请目标应用的权限及查询授权状态。后台模式下，操作返回 `NEEDS_FOREGROUND` 后可以传 `foreground: true`，在 DeepSeek Harness 里请用户允许本轮使用前台（切到协作模式）。 |
| `app_skill` | 通过 `list`、`read`、`append`、`write` 管理应用操作笔记（上限 4000 字），并通过 `save_macro`、`list_macros`、`delete_macro` 管理可重放的参数化动作宏。 |

## 按名称或坐标定位

- `target: "保存"` 按可见名称匹配。`target: "按钮:保存"` 同时限定控件类型。
- `target: "id:NavTasksButton"` 或 `target: "#NavTasksButton"` 使用 `ui_elements` 返回的 AutomationId。多个控件匹配时，使用候选信息进一步区分。
- 普通单击优先使用控件支持的 UIA Invoke，输入优先使用 UIA 聚焦。控件明确缺少对应能力时才回退到重新定位后的坐标；语义动作的结果不明时，应先查看界面。
- 坐标以最新的全屏截图像素为基准。插件换算物理坐标、DPI 缩放和多显示器偏移。`zoom` 的局部截图有自己的坐标范围，不能直接作为后续点击坐标。

## 批量动作和条件等待

下面的批次填好字段、提交并等待成功提示，最后读出窗口文字。

```json
{
  "actions": [
    { "action": "type", "target": "输入框:报名姓名", "text": "演示访客" },
    { "action": "type", "target": "输入框:预约场次", "text": "周六上午" },
    { "action": "left_click", "target": "按钮:提交报名" },
    { "action": "wait", "until": "target:报名成功" }
  ],
  "finish": "text"
}
```

`wait` 可以等 `window:另存为`、`target:保存` 或 `text:报名成功`，也可以用 `gone: true` 等目标消失。如果画面和窗口文字连续 6 秒没有任何变化（等窗口时为 15 秒），条件却还没满足，等待会提前结束并附上截图，告诉模型页面多半已经完成、这个条件可能永远不会成立（例如等一个页面上常驻的按钮文字消失）。文字等待读取开始等待时的窗口，可用时也核对浏览器标签。它依赖应用提供的文字信息。`computer_batch.finish` 支持 `screenshot`、`text` 和 `none`。单独调用 `ui_elements({ text: true })` 默认读取窗口文字的末尾 4000 字。控件列表每行最多 300 字、总共最多约 1.2 万字，超出部分提示用 `query` / `role` / `hwnd` / `max` 缩小范围。

`type` 结束后会读回焦点输入框（UI Automation ValuePattern，不读密码框）：内容对得上标注 Verified，对不上标注 Unconfirmed，读不到（富文本编辑器等）则不标注。

`computer` 支持的动作包括 `screenshot`、`zoom`、`cursor_position`、`left_click`、`double_click`、`triple_click`、`right_click`、`middle_click`、`mouse_move`、`left_click_drag`、`left_mouse_down`、`left_mouse_up`、`scroll`、`type`、`key`、`hold_key` 和 `wait`。

## 截图预算与点击反馈

- 显式 `screenshot` 与 `zoom` 会复用画面未变去重（全屏与局部放大各自独立比较），避免重复传输完全相同的画面；确需强制抓图时可传 `force: true`。
- `computer` 与 `computer_batch` 支持 `detail: "low" | "high"`，用于按需选择紧凑确认图或标准清晰度图，且后续点击坐标自动与最新全屏截图尺寸对齐。
- 开启光晕与提示条时，操作期间会以 Codex 风格协作光标（柔和光晕 + 矢量指针 + 贴边防裁切名牌）标识位置；点击前亮起橙色光标（不进入截图），落点后按手势切换颜色（左键蓝、双击紫、右键绿、中键青、三击橙）并附细微涟漪，在约 4 秒内允许进入截图；2 分钟内连续点击同一区域（±24 px）达 3 次及以上时，工具结果会追加重复点击提醒。
- 当窗口无障碍树为空或较稀疏（≤ 20 个控件，如画布、游戏或自绘界面）时，`target` 定位与 `ui_elements({ text: true })` 会自动调用 Windows 内置 OCR 兜底。
- 在对话中可通过 `/cu on`、`/cu off`、`/cu toggle`、`/cu status`、`/cu reset`、`/cu stop`（立即中止当前操控）与 `/cu revoke <应用或all>`（撤销本会话应用授权）快捷控制；在输入框敲 `@` 也可直接引用当前运行中的 Windows 应用窗口；设置页「运行状态」提供「检查更新」（并发探测 npmjs 与 npmmirror）与「导出诊断报告」按钮。
