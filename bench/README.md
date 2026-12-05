# CU Lab bench

A test app plus five benches, so a change to the plugin can be measured before anyone tries it on a real app.

**CU Lab** (`lab/`) is a local web page opened in its own Chromium `--app` window, with a throwaway profile. Like QQ NT, WeChat and other Electron apps, it is a Chromium window. It has:

- tabs, rail icons and a feed with avatars, names, times, small "查看全文" links and 16 px icons
- buttons from 80 down to 14 px
- a checkbox, radio buttons and a text field
- a double-click target, a right-click menu, a modal dialog and a scrolling list
- a slider, a delayed load, and a popup window of its own

A second page, `lab/chat.html` ("CU Lab 助手"), is for waiting: an AI-chat style answer that thinks, then streams (optionally with a pause mid-answer), and an order button that covers the page with a loading spinner. It also has a dashboard whose cards fill in one by one behind skeleton placeholders, shimmering or static. The bench sets the timings through `/cfg`, so one page covers answers that finish in 1 s or in 7 s.

A third page, `lab/work.html` ("CU Lab 工作台"), has everyday chores: a shipping form with multi-line fields, a list of 60 notices to scroll through, and a "已复制 · 撤销" toast that hides itself after a few seconds.

A fourth page, `lab/user.html` ("CU Lab 用户窗口"), stands in for the app the user is working in while the plugin works in the background.

Every event the page sees is reported to the bench: where the pointer landed, which target it hit, whether the input was trusted, and page state such as "expanded" or "selected". Results are graded from that record, not from what the tool says it did.

## Live bench: the plugin pipeline, no model

```powershell
node bench/live.mjs                    # all scenarios
node bench/live.mjs --only feed,read   # some of them
node bench/live.mjs --uia              # with uiaPointClick on, to compare
node bench/live.mjs --trace $env:TEMP\cu-trace.log   # also log every helper call
```

This bench drives the real stack: the C# helper, the koffi fast path, the overlay, `Computer` and the tools. It clicks each target at the screenshot coordinate a model would use. For each case it reports:

- the target it hit
- how far from the centre it landed, in physical px
- `toInput`: the time from the tool call until the press reached the page
- `total`: the tool's total time, including settle and screenshot

Three cases (`偏左 btn-14`, `偏下 btn-14`, `偏上 btn-24`) aim a few pixels off a small button on purpose, the way a model reading a downscaled screenshot misses: they pass only if the click is snapped onto the button. They leave the landing error out of the median.

Two more (`远偏 label 确定`, `远偏 label 表单`) aim 50 to 90 px off a button and a tab, with the `label` the model would pass: they pass only if the click is moved onto the control with that name.

It takes about a minute.

## Wait bench: how soon a finished page is handed back

```powershell
node bench/waits.mjs                   # 10 cases
node bench/waits.mjs --rounds 2 --only chat-pause,load-7
```

Per case it clicks the trigger the way a model would, then keeps calling `wait` (5 s, the usual model choice) until a call ends after the page reported "done". It reports:

- `done`: when the page finished, from the click
- `lag`: from "done" to the end of the first call that could show the finished page
- `calls`: tool calls used. Each extra one costs the model a round trip.
- `early`: calls that said "settled" while the page was still changing

The cases are loads of 1.5, 4 and 7 s, streamed answers of 1, 3 and 6 s, a sparse stream, a stream with a 1.5 s pause, and three skeleton dashboards. `--gap 1500` pauses between calls like a model reading the screenshot, so changes that land between two calls are covered too. Two more check that a small looping animation elsewhere (like a GIF) neither holds a click up nor hides the end of a load. It takes about 2 minutes.

## Interrupted-wait bench: the user steps in while the agent waits

```powershell
node bench/interrupt.mjs                       # both legs, all cases
node bench/interrupt.mjs --leg browser --only type-late,reload
node bench/interrupt.mjs --only focus,close    # only the unrecovered ones
```

A streamed answer (5 s) runs on `chat.html` while the agent waits, once through `computer wait` and once through `browser wait` on the off-screen agent browser. Meanwhile a "user" interferes: real input with no plugin marker on the computer leg, the same actions on the tab on the browser leg. The cases are none, a 1.5 s pause in the answer, clicks, typing, scrolling, a reload (the answer resumes), off to another window and back, and typing on past the end of the answer. Per case it reports `ready` (the later of answer done and user done), `lag` (from ready to the wait handing back), `calls` and `early`, as in the wait bench.

Then the unrecovered ones, reported under `closed`:

- `close-tab`: the user closes the tab. Does the wait say so at once (`react`, `told`), does the next read refuse, and can the agent reopen it?
- `focus-steal`: the user switches to another window and stays there. Does the wait name it (`told`), and is the next blind click held (`clickedBlind: false`)?
- `close-window`: the user closes the app (Alt+F4) mid-wait. Same checks. It runs last because it ends the lab window.

It takes about 3 minutes and moves the real mouse, only inside the lab windows.

## Work bench: chores beyond a single click

```powershell
node bench/work.mjs                    # type, scroll, toast
node bench/work.mjs --only type
```

- `type`: 148 characters of mixed Chinese and English, some multi-line, into four fields. It checks the saved values are exact and reports characters per second.
- `scroll`: finds "第 48 条通知" by scrolling 5 or 10 at a time, the way a model would. It counts the scroll calls, each of which is also a model round trip.
- `toast`: clicks "复制链接" and reports how much of the toast's 2 or 3 s life is left when the click returns, then whether "撤销" can still be clicked.

## Background bench: work mode "background"

```powershell
node bench/bg.mjs                      # background mode
node bench/bg.mjs --mode quiet         # the same cases in quiet mode
node bench/bg.mjs --hidden              # CU Lab on the hidden background desktop
```

It opens the lab, then the user window in front of it, covering its lower right. With the work mode set to background, it clicks tabs, small links, a checkbox, radio buttons, buttons, a modal, list items and a covered button, types into a field, scrolls the list and waits. Double and right clicks have no background route, so they must refuse with `NEEDS_FOREGROUND`. For each case it reports:

- whether the page saw the action
- `fg`: the foreground left the user window
- `real`: the plugin sent real pointer, keyboard or focus input. The bench records the helper commands the plugin sends, so the user's own mouse doesn't count.
- `flash`: Chromium brought its window forward on a background action (it does this whenever something in the page takes focus) and the helper gave the foreground back; how many ms it stayed in front. The helper watches for it with a foreground event hook, so this is usually one or two frames.

`--hidden` starts CU Lab on the helper's hidden background desktop, as `open_application` does in background mode, instead of behind the user window. Nothing there can come to the user's front, so `flash` stays 0 and `fg` only counts the lab itself coming forward (the user may switch windows meanwhile). The page origin comes from the page's UI Automation Document, since no pointer can hover it.

It takes about 30 seconds.

## Multi-technology matrix bench: Win32 / WinForms / WPF / Canvas / Chromium / WinUI / Electron / Qt / Office

```powershell
node bench/matrix.mjs --compile-only                            # compile-check the 4 C# 5 native targets
node bench/matrix.mjs                                           # run built-in Win32, WinForms, WPF, Canvas & Chromium
node bench/matrix.mjs --mode background                         # compare background coverage & foreground flash across stacks
node bench/matrix.mjs --include-external --qt-exe C:\path\qt.exe  # also probe installed WinUI / Electron / Qt / Office apps
```

This bench builds four self-contained C# 5 target apps under `bench/targets/` (pure Win32 `CreateWindowEx`, WinForms, WPF, and a zero-UIA GDI+ self-drawn Canvas) with the in-box `csc.exe`, combines them with Chromium CU Lab and optional external app probes, and outputs a technology × capability matrix (`bench/results/matrix-*.md` and `.json`) comparing UIA tree size, foreground click accuracy (median px error), OCR target lookup on self-drawn UIs, background pass rate, foreground steals (`fgStolen`), flash duration (`maxFlashMs`) and adaptive backend recommendations.

## Agent bench: a real model doing tasks

```powershell
node bench/agent.mjs                   # 15 tasks
node bench/agent.mjs --only popup,list
node bench/agent.mjs --only order,chat,chat-short   # the waiting tasks
node bench/agent.mjs --mode background              # 11 tasks in background mode
```

Each task runs through headless DSH with the `bench` profile (see AGENTS.md), on official DeepSeek Flash. The bench checks the outcome against the page's own record. For each task it reports success, wall time, model steps, tool calls, tool time, errors and tokens. The waiting tasks (`order`, `chat`, `chat-short`, `skeleton`) also report `react`: the time from the page finishing to the model's next action. `form-long`, `scroll-find` and `toast` run on the work page. With `--mode background` the bench switches the `bench` profile's work mode for the run (and puts it back after), opens the user window in front of the lab, and runs the 11 tasks that have a background route. Each row also reports `fg-away`: how often and how long the foreground left the user window. Each row in the results file keeps the page state and `exitAfterFinal`, the time DSH took to exit after its final answer.

The benches use the koffi fast path from the installed DSH CLI (`DSH_KOFFI_PATH`), like a real DSH does.

Results of all benches are saved to `bench/results/` (gitignored).

All benches take over the real mouse and keyboard, but only inside the lab windows (the background bench sends no real input, but calibrates once with the pointer). Keep your hands off the mouse while they run.
