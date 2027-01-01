# 伏序 VoltHelm · Electron

Electron and React provide six pages and a diagnostic window. The [Rust M6 host](../rust/host/README.md) is the only backend for development and releases. Historical sources are not build or recovery options.

See the [root README](../README.md) for the overall architecture, features, safety model and verification commands.

## Dashboard and device settings

The Dashboard shows voltage, current, power, temperature, accumulated Wh and Ah, output and fault status, CV/CC mode, protection limits and a rolling 60-second trend. It also provides output, standby, recording and emergency-stop controls.

- **Gauge:** Drag the voltage or current grip to preview a change. Hold `Shift` to snap to integers or press `Esc` to cancel. Releasing a changed, valid grip submits once, without a second Apply click. The other value comes from the confirmed setpoint, not an unsaved draft. The power ring is read-only.
- **Numeric inputs:** Apply submits both fields. Restore discards unapplied edits. A pending or unconfirmed request is not a confirmed device setting.
- **Local presets:** The ten editable shortcuts are independent of DP200 M0–M9. Saving updates local settings; applying an enabled shortcut changes voltage and current without toggling output.
- **Protection limits:** Click a value on the Dashboard to edit one limit at a time. Enter or Save submits the selected field; Esc or Cancel restores the snapshot. Turning output off never submits an existing draft. OVP accepts writes up to 30 V even when the device reports 30.500 V; editing OCP preserves that reading.
- **Device → 设备设置:** The React panel reads DP200 settings and preset groups once live data is available. Rereading replaces drafts. The Dashboard uses the active group's OVP/OCP and system OPP/OTP; an unknown group does not mean protection is off.

Brightness, screen timeout and key volume can be saved with output on. System protection, preset changes, startup auto-output and panel lock require output off. Faults make settings read-only. Only known inactive groups allow voltage/current edits. Browsing or saving a group does not activate it. Save startup auto-output and panel lock separately; auto-output can energize the load at the next power-up.

## Automation and sequence files

- Edit a sequence, voltage/current sweep or timer. Sequence groups repeat before advancing; the outer loop repeats the group list. Fold, duplicate, delete or reorder groups and steps. Drag a step onto another group header to append it. Blank voltage/current fields retain their values; output can hold, turn on or turn off. A timer does not turn output on.
- **Local storage:** `renderer/src/automation/library.ts` keeps a recovery copy per program type and up to 32 named sequences in `localStorage`. Save under a new name, overwrite, load or delete a library entry. Deleting an entry keeps the current draft. Restoring a program does not send or run it.
- **JSON files:** Only sequences support import/export. Import accepts UTF-8 JSON up to 8 MiB, either PascalCase `Version: 2` with `Groups` or unversioned `Steps` converted to one group. It validates the file and replaces the editor draft only. For old files, a missing or null step/group name gets a placeholder; absent nullable voltage, current and output mean hold. This does not relax host request validation. Export downloads the current grouped, version 2 sequence as `sequence.json`. The file picker and export stay in the renderer.
- **Legacy data:** Clicking **读取旧版序列** asks the host to read only the legacy default `sequence.json` via private IPC (1 MiB source, 64 KiB normalized). It replaces the draft without saving, sending or running it. This option is unavailable with `--no-hardware`.
- **Host and run:** Clicking Run applies the current editor draft directly: if the host in-memory program differs, it writes that program, verifies the readback, and then starts once. There is no separate save-before-run step. Load host snapshot brings the host version back into the editor. The host request limit is 64 KiB, independent of the import limit. Run requires a controllable, fault-free live session with telemetry. Editing locks while running; the page shows progress, readings and events. Normal completion attempts to restore the starting setpoints and output state. Manual stop requests output off. A failed confirmation stops the plan without replaying the command and does **not** guarantee output is off. Check the panel and load. Emergency shutdown is a separate action.
- **DP200 readback:** After a successful write acknowledgement, a stale previous value or a transient busy/timeout may trigger one delayed read-only check within the original 1.6 s write budget. `writeVerificationPending` and `writeUnconfirmed` block ordinary control independently of `fault`. A device protection may coexist with either state.

In normal mode, M6 reads compatible preferences from `%LOCALAPPDATA%\PowerSupplyStudio\settings.json` only when its own `settings.rust.json` is absent. Compatible legacy recordings and capture archives remain readable. New settings and archives go to `%LOCALAPPDATA%\PowerSupplyStudio-Rust`. Unreadable or changed settings block overwrites. Import never starts an older host or relaxes API validation.

## Trigger, simulation and logs

Trigger observes live hardware or host simulation, never replay, and does not control output. Combine 1–8 conditions with All or Any, configure pre/post windows (0–300 s / 0–120 s), single or continuous capture and auto-save. Save before arming; disarm to edit. Select a complete or partial capture to inspect missing data, hover over voltage/current/power traces relative to trigger time zero, or save CSV to `captures/`. Continuous recordings and replay use `recordings/` instead.

Dashboard preview synthesizes data locally, even without a host. It does not run host automation or write recordings. For a live software session, stop scanning and replay, disconnect hardware, then choose **设备 → 启动仿真**. Host simulation supports output control, automation, triggers and recording. The Device page also sets simulated OVP/OCP/OPP and clears simulated faults. Preview does not disable host startup scanning; use `--no-hardware` to block hardware access.

### Diagnostics and desktop tools

Stopping monitoring does not switch output. Replay is read-only, but a live hardware or simulation session can remain connected behind it. Emergency stop requires that live session ID: it ends replay, aborts automation and attempts to turn off live output. Replay alone is not a control session. Check the device panel if shutdown is unconfirmed.

| Entry | Rust · 迁移 6 |
| --- | --- |
| 设备 → 设备诊断 | SDK status, data age and recovery counters over child stdio |
| 设备 → 宿主仿真 | Inline constant-resistance, pulse and staircase controls; load changes blocked during recording, automation or a latched fault |
| 系统 → 事件日志 | Search and filter 1,000 entries, export all matching sanitized rows as UTF-8 TXT, or clear |

`RuntimeLog.tsx` polls only on the System page and displays 50 rows per page. With `logHistory`, `src/hostLogs.ts` caches incremental `log-page` replies (up to 100 per request) per host process. The public JSON endpoint `GET /api/v1/logs` still returns at most 200 entries per request.

## Responsive discovery and page subscriptions

Startup enumerates USB HID and requests a 3-second BLE scan. The name filter accepts variants such as `Atk_DP-200`, but only one exact BLE match for `DP200` (ASCII case-insensitive) permits automatic connection. Manual scans and USB HID never auto-connect. Both transports expose device metadata; preset activation and Bluetooth name access require USB HID.

The Rust owner thread continues to handle state reads while a worker opens a device or while discovery is stopping. Wait for the actual confirmation, not just the end of a busy indicator. Never replay an uncertain write. The renderer keeps acquisition independent of the active page and subscribes separately to its resources. A late result cannot replace another visit or session. A cached selection, draft or archive can survive a failed read without authorizing a command. State and waveform transitions are reconciled in either order before showing a new live history. An outstanding meter failure disables ordinary actions without blocking emergency shutdown on a known session. Scanning sends an explicit start/stop intent. On shutdown or restart the host joins any scan or open worker; Electron waits for the actual child close event, not just a request to terminate it.

## Wave and capture transport

The renderer owns its accepted acquisition epoch and next cursor. A refreshed or superseded read cannot consume a later page on its behalf. The HTTP adapter retains the implicit cursor only for legacy callers. The public JSON API retains its 2,000-point page limit for telemetry and capture samples.

`src/wavePipe.ts` reads length-delimited binary bodies mixed with the original control lines. Do not set stdout to a text encoding. If framing is lost, the bridge disables the pipe rather than guessing where the next line starts; state polling and JSON reads can continue without closing the device. `renderer/src/wavePage.ts` reconstructs samples after IPC. Live batches contain up to 8,192 points and exact six-channel summaries for each 128-point acquisition block. `telemetryHistory.ts` binds summaries to immutable history, not a process-wide sequence key. Partial blocks, invalid summaries, local preview and out-of-order data keep the raw calculation path. No requests are made by the chart per animation frame.

The renderer keeps binary pages in 512-sample slabs with stable, lazy sample handles. A small live batch shares an append-only pool. Dense Canvas rebuilds reuse whole 128-sample summaries within a column; partial or edited blocks and missing values fall back to samples. Standard WebGL channels upload relative values from the packed data without converting history to JS records.

With `capturePlot: 1`, the private `capture-plot` reply carries only time, voltage, current and power. `triggerTrace.ts` reads up to 16,384 points per block, keeps four full-resolution columns and preserves raw hover and peak positions. Changing selection cancels further pages and discards late results. See [the Rust host guide](../rust/host/README.md) for offline tests, benchmarks, shutdown handling and archive limits.

## Development and packaging

Use Windows x64, Rust MSVC (edition 2024), Visual Studio C++ tools, Windows SDK, Node.js 20+ and the locked Electron dependencies. The M6 host and [CLI](../rust/cli/README.md) require neither .NET nor Python. The DP200 communication SDK and its supplied third-party notices remain bundled; the SDK redistribution rights still require verification (see the root third-party notices). See the [host guide](../rust/host/README.md) for offline tests and settings conflict handling.

```powershell
npm ci
npm run typecheck
npm test
npm run test:rust
npm run publish:host       # isolated artifacts/host-*/backend with native CLI
npm run package:win:dir    # independent artifacts/rust-*/win-unpacked
npm run package:win        # directory, ZIP and NSIS installer, verified after packaging
```

`package:win:stage` and `package:win:rust` are aliases for the directory build. Use the path printed by the build, not the old `release/` directory. A fresh backend is created in the Rust afterPack hook. It checks the exact backend tree, SDK, licenses, CLI, API, ASAR contents, multi-instance lifecycle, settings and hidden Electron copies (including rejection of mismatched packages). For a full release, `tests/rust-release.check.mjs` verifies the final installer blockmap, extracts the embedded 7z and ZIP into new temporary directories, checks CRC and all hashes, and reruns offline API and CLI checks. It does not install, launch the desktop client, or alter existing shortcuts. Extract the ZIP into a new directory, never over an existing installation.

`npm run dev` starts the UI offline unless `PSS_BACKEND_EXE` points to a trusted M6 host. Set that variable to the absolute **Verified Rust host** path printed by `npm run publish:host`. Normal startup may scan and auto-connect; for offline testing prefer the packaged app with `--no-hardware`.

Set `$dir` to the new `win-unpacked` directory and run `node tests/rust-electron.check.mjs $dir --reject-host` from `electron/`. Isolated Electron copies test missing, mixed and wrong-version backends with a development override present, without the device SDK. None is allowed to spawn a child. `--restart-budget` instead starts a real, offline Rust child, closes it immediately after each handshake and asserts three automatic restarts followed by one manual restart. Both are release gates.

## Agent access

In **系统 → Agent 接入**, copy the credential-free prompt for a trusted local Agent. It points to the running installation and pins its instance ID. Read `SKILL.md` and `references/guide.md` in `resources/backend/skills/dp200-studio`; optional user-level installation copies only `SKILL.md`. Never overwrite another skill or download a client. From this directory, `& .\bin\dp200.exe inspect` checks the contract and state without changing anything. With multiple hosts, use `--instance <id> inspect` from the intended window. `--base-url` is an alternative filter, not a way around discovery. Authenticate separately via a trusted secret manager or hidden input in a local terminal. Never paste credentials into chat. Get fresh instructions and credentials after any host restart. Offline and renderer-local preview modes disable both buttons.

The host atomically registers a non-secret record in `%LOCALAPPDATA%\PowerSupplyStudio\runtime\<instanceId>.json` and removes its own record on exit. The client checks the process creation time, installation path, loopback listener and established server-side socket owner before sending headers. `tests/rust-instances.check.mjs` isolates the registry via `PSS_OFFLINE_RUNTIME_DIR` on the no-hardware test host and client. `npm run publish:host` builds the native client.

## Host bridge and safety

- `window.pss` is a typed, allow-listed IPC surface declared in `src/shared/pss.ts` and exposed by `preload.ts`. Renderer code receives neither Node APIs nor endpoint/token values.
- In development, the default start is disconnected and does not spawn a backend. Missing telemetry, settings, logs, trigger data and workflows remain empty or `--`; action IPC replies explicitly that no device command was sent. Packaged builds automatically start their bundled backend host.
- In development `PSS_BACKEND_EXE` locates the M6 executable. Packaged builds only launch `resources/backend/PowerSupplyStudio.exe`. The child is started with `--electron-host`, piped stdio and `windowsHide: true`. `--no-hardware` is passed through when explicitly supplied to Electron; the backend also rejects device scan/connect/disconnect requests with `hardware_disabled` while this mode is active.
- Before spawning, main checks for a regular executable (at most 128 MiB), an `MZ` header and the M6 protocol marker. It rejects mixed directories containing managed runtime files such as `*.deps.json` or `*.runtimeconfig.json`. These checks do not authenticate the binary.
- Main validates the `PSS_ELECTRON_BOOTSTRAP` stdout line: `hostProtocol: 'PSS_RUST_HOST_M6'`, `rustTools: true`, `logHistory: true`, `compactWave: 1`, `capturePlot: 1`, `settingsGuard: 1`, a boolean `managedSequence`, a loopback endpoint and a 64-hex-digit token. Legacy desktop or diagnostic pipe fields invalidate the handshake. No other host is tried.
- Only a separate user click on **复制本机 API 令牌** copies the token from main-process memory to the clipboard. It is never sent back through IPC, logged, or embedded in the prompt. The main process then uses a strict loopback HTTP adapter with a fresh `Idempotency-Key` for every mutation and requires `outcome: confirmed`; it never retries an uncertain write. On shutdown, main writes a newline to child stdin and closes it, then waits for host cleanup within a bounded grace period. An unconfirmed termination prevents a replacement. Only on application exit, after the termination request and another five seconds without close, the UI warns that the host may still be running and stops waiting. If the host exits unexpectedly, main restarts the same executable up to three times with backoff (reset after 60 seconds of uptime following a valid handshake) and the renderer resumes polling and reloads full state; `window.pss.restartHost()` (also triggered by refresh while offline) requests an immediate restart.
- Packaged renderer content loads through the local `pss://app/` protocol with a restrictive CSP (no inline scripts or external connections). Development serves Vite only on loopback and adds a development-only inline React HMR preamble plus the local WebSocket origin; production does not relax those CSP directives. `contextIsolation`, `sandbox`, `webSecurity` are enabled; `nodeIntegration` and remote windows are disabled.

## Main files

- `main.ts` — secure BrowserWindow, local protocol, allow-listed IPC host lifecycle and Rust tool dispatch.
- `preload.ts` — typed `window.pss` API with no raw IPC exposure.
- `src/shared/pss.ts` — shared data contracts, action union and IPC channels.
- `renderer/src/App.tsx` — six-page application shell, polling, host state, local preview, ambient cursor glow and sliding navigation indicator.
- `renderer/src/styles/global.css` — liquid-glass surfaces, animated aurora backdrop, spring/nonlinear easing tokens, staggered page/card entrances, button sheen, status/recording pulses, toast motion and reduced-motion fallbacks.
- `renderer/src/pages/` — Dashboard, Scope, Trigger, Automation, Device and System pages.
- `renderer/src/components/TelemetryCanvas.tsx` and `renderer/src/pages/Dashboard.tsx` — gauge gestures, draft handling and setpoint submission.
- `renderer/src/useDp200Config.ts`, `renderer/src/components/Dp200Panel.tsx` and `renderer/src/components/SessionTools.tsx` — device snapshots, grouped saves, simulation and tool entry points.
- `renderer/src/automation/` — sequence editor, program validation, local library and JSON conversion.
- `renderer/src/pages/TriggerPage.tsx`, `triggerRules.ts` and `triggerTrace.ts` — rule editing, capture archive and trace inspection.
- `renderer/src/components/ScopeWorkbench.tsx` / `ScopeChart.tsx` — interactive six-channel analysis chart: smooth live scrolling between batches on WebGL2 and Canvas2D (no sample interpolation; direct tracking with reduced motion or the toggle off), time-base wheel zoom anchored at the pointer, drag-to-pan with automatic pause, vertical Y-axis zoom / pan / auto-range (Shift + wheel, Shift + drag, Shift + double-click, plus chart-toolbar buttons), adaptive incremental 50 ms bucket cache when the view is dense and each bucket fits within one visible time column (including typical 1 min+ windows), stacked/overlay layout animation, per-lane upper-left selected-statistic readouts (min/max/average/RMS/peak-to-peak plus optional population standard deviation / AC RMS, absolute peak, coefficient of variation, crest factor and window delta), 12 time bases from 500 ms to 1 h, draggable X1/X2/Y1/Y2 cursors with delta read-outs, hover tooltip, per-channel statistics, grid toggle, keyboard shortcuts and CSV replay/recording controls.

## License and third-party scope

Original project content is licensed under [Apache-2.0](../LICENSE). See [NOTICE](../NOTICE), [third-party notices](../THIRD_PARTY_NOTICES.md) and the [open-source checklist](../OPEN_SOURCE_CHECKLIST.md). This does not relicense the DP200 SDK or other dependencies. SDK redistribution rights remain unverified; existing release packages were not rebuilt by this documentation change.
