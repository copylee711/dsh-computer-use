# CU Lab bench

A test app plus three benches, so a change to the plugin can be measured before anyone tries it on a real app.

**CU Lab** (`lab/`) is a local web page opened in its own Chromium `--app` window, with a throwaway profile. Like QQ NT, WeChat and other Electron apps, it is a Chromium window. It has:

- tabs, rail icons and a feed with avatars, names, times, small "查看全文" links and 16 px icons
- buttons from 80 down to 14 px
- a checkbox, radio buttons and a text field
- a double-click target, a right-click menu, a modal dialog and a scrolling list
- a slider, a delayed load, and a popup window of its own

A second page, `lab/chat.html` ("CU Lab 助手"), is for waiting: an AI-chat style answer that thinks, then streams (optionally with a pause mid-answer), and an order button that covers the page with a loading spinner. The bench sets the timings through `/cfg`, so one page covers answers that finish in 1 s or in 7 s.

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

The cases are loads of 1.5, 4 and 7 s, streamed answers of 1, 3 and 6 s, a sparse stream, and a stream with a 1.5 s pause. Two more check that a small looping animation elsewhere (like a GIF) neither holds a click up nor hides the end of a load. It takes about 2 minutes.

## Agent bench: a real model doing tasks

```powershell
node bench/agent.mjs                   # 11 tasks
node bench/agent.mjs --only popup,list
node bench/agent.mjs --only order,chat,chat-short   # the waiting tasks
```

Each task runs through headless DSH with the `bench` profile (see AGENTS.md), on official DeepSeek Flash. The bench checks the outcome against the page's own record. For each task it reports success, wall time, model steps, tool calls, tool time, errors and tokens. The waiting tasks (`order`, `chat`, `chat-short`) also report `react`: the time from the page finishing to the model's next action.

Results of all benches are saved to `bench/results/` (gitignored).

All benches take over the real mouse and keyboard, but only inside the lab window. Keep your hands off the mouse while they run.
