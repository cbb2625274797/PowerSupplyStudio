# Power Supply Studio

面向 Windows 的 DP200 上位机软件。**主界面和设备诊断窗口使用 Electron**，默认搭配 .NET 10 宿主，也可单独构建 [Rust 宿主候选版](rust/host/README.md)。两种包各自独立，不在运行时热切换。

- **Electron 桌面客户端**（`electron/`）：Electron + React + TypeScript，提供仪表盘、交互式波形、触发、自动化、设备和系统页面，以及液态玻璃风格界面和非线性动效。
- **.NET 10 宿主**（仓库根目录）：负责 BLE 与 USB HID 设备发现、DP200 协议、GATT 与原生 SDK 通信、遥测环形缓冲、输出与保护控制、宿主仿真、触发、自动化、录制/回放，以及仅监听本机回环地址的 HTTP API。
- **Rust 宿主候选版**（`rust/host/`）：独立实现同一回环契约和设备会话，BLE 与 USB HID 均使用官方 `AtkDpNative.dll`。无需启动 .NET/WPF 宿主；不等同于只加速 CSV 解码的 `rust/replay/`。

Electron 不直接访问 BLE 或 USB HID。设备会话和写入事务由所选宿主独占；Electron 主进程通过受保护的本地回环桥接与宿主通信，渲染进程只拿到白名单内的类型化 IPC 接口。

当前版本：`1.0.5`

## 功能特性

- **仪表盘**：显示电压、电流、功率、板载温度、累计能量（Wh）和容量（Ah），并列出输出状态、CV/CC 模式、故障与保护限值。分轨趋势最多显示最近 60 秒。支持设定值调节、输出开关、待机、本地快捷预设、录制和紧急停止。
- **实时刷新与布局**：渲染层以约 30 Hz 拉取增量遥测样本，波形和仪表盘数值保持实时更新；左侧导航栏可像任务管理器一样收起为图标栏（状态保存在本地），波形页采用满高布局让示波器占据主要空间，右上角只保留连接状态与刷新按钮。
- **液态玻璃与非线性动效**：全局半透明磨砂玻璃材质、镜面高光边框、静态面板高光与缓慢漂移的背景光晕；切页与卡片分批错落入场；侧栏选中项滑动高亮；按钮弹簧按压与扫光、输入聚焦光晕、状态点呼吸与录制脉冲、Toast 弹簧入场和计时进度条等，并完整支持 `prefers-reduced-motion`。
- **多通道示波器（波形页）**：
  - 电压、电流、功率、温度、能量（Wh）、容量（Ah）六个通道，可独立显隐。
  - 500 ms 到 1 h 共 12 档时基。
  - 滚轮以鼠标位置为锚点缩放时基，带非线性缩放动画和缩放指示。
  - 按住左右拖动平移波形；实时状态下拖动会自动暂停，双击图表、按 `R` 或点击“回到实时”恢复跟随。
  - 纵轴缩放：波形顶部工具栏提供放大 / 缩小 / 自适应按钮；在波形区域 `Shift + 滚轮` 以鼠标高度为锚点缩放纵轴（分轨模式负责鼠标所在通道，叠加模式负责全部可见通道或高亮通道），`Shift + 按住拖动` 上下平移纵轴，`Shift + 双击` 恢复该轨自动量程；手动量程会在轨道标签与通道卡片上显示“Y手动”。
  - 当视窗样本数明显超过可见像素列数时，使用增量 50 ms 桶缓存；仅当桶宽不超过每像素列代表的时间跨度时才聚合，峰值横坐标不会被压到更粗的时间分辨率。约 1 分钟及以上的常见窗口可在缓存路径处理，减少长窗口重复聚合开销；小窗口或高像素密度窗口仍逐样本绘制。
  - 分轨 / 叠加两种布局，带平滑过渡；叠加模式下悬停通道图例或卡片可突出对应曲线。
  - X1/X2 与 Y1/Y2 测量游标，可拖动顶部/左侧三角手柄；实时显示 `Δt`、各通道差值、`Y1/Y2/ΔY`；支持重置、清除与右键清除。
  - 悬停十字线与读数浮窗、网格开关；统计可选最小值、最大值、平均值、有效值、峰峰值，以及默认关闭的总体标准差（交流有效值）、绝对峰值、波动率、峰值因数和窗口变化量。统计按可见窗口内的有效样本计算，暂停后使用冻结快照；无有效分母的比值显示 `--`。图内左上角与右侧卡片只显示已勾选项目。
  - 快捷键：空格暂停/继续、`C` 游标、`G` 网格、`R` 回到实时、`+`/`-` 缩放、`Esc` 清除游标。
  - 侧栏集成开始/停止录制与 CSV 回放。
- **触发**：按多条件规则监听实时遥测，查看捕获进度、历史波形和完整性，保存 CSV。触发只采集数据，不改变输出。
- **自动化**：分组序列、电压或电流扫描、定时程序、本地序列库、序列 JSON 导入导出、宿主快照与运行事件。
- **设备**：BLE 与 USB HID 扫描/连接、DP200 设备设置、预设组启用、设备信息与蓝牙改名、累计统计清零、宿主仿真、设备诊断窗口入口和录制文件回放。
- **系统**：Agent 接入、仪表与波形刷新档位、客户端安全状态、日志搜索与级别筛选。

## 安全设计

- **回环 API**：仅监听 `127.0.0.1` 的动态端口，使用每进程随机生成的 256 位 Bearer 令牌；要求 `Host` / `Origin` / `Content-Type` 校验、请求体大小限制、并发限制和服务端超时。
- **写入确认**：每个修改请求必须携带唯一 `Idempotency-Key`；操作结果必须为 `confirmed`。超时或结果未知时不会自动重试设备写入，由客户端重新读取状态。
- **设备事务**：输出与保护设定经过会话校验、ACK 和回读确认；DP200 设置/预设编辑不会隐式切换输出或应用预设。预设启用、统计清零和蓝牙改名使用独立确认事务与回读校验；统计清零要求输出已关闭且无故障，蓝牙改名仅 USB HID 支持。
- **紧急停止**：独立的取消并关闭输出事务，会先校验会话、停止回放/自动化写入路径并确认输出关闭。
- **Electron 隔离**：`contextIsolation`、`sandbox`、`webSecurity` 开启，`nodeIntegration` 关闭；生产包通过 `pss://app/` 本地协议和严格 CSP 加载页面；只有用户单独点击「复制本机 API 令牌」时，主进程才将该凭据写入剪贴板。它不会通过 IPC 返回给渲染进程，也不会进入提示词、日志或 URL。
- **无硬件模式**：`--no-hardware` 跳过启动扫描，并在后端直接拒绝 BLE 扫描/连接/断开请求（返回 `hardware_disabled`），用于离线验证。

## 架构概览

```text
┌─────────────────────────────────────────────────────────────┐
│ Electron Renderer (React + TypeScript)                      │
│ 仪表盘 / 波形 / 触发 / 自动化 / 设备 / 系统                  │
└───────────────────────────┬─────────────────────────────────┘
                            │ window.pss 类型化 IPC（preload 白名单）
┌───────────────────────────▼─────────────────────────────────┐
│ Electron Main                                               │
│ BrowserWindow、pss:// 协议、CSP、HostController、HttpHostBridge │
└───────────────────────────┬─────────────────────────────────┘
                            │ http://127.0.0.1:<动态端口>
                            │ Bearer 令牌 + Idempotency-Key
┌───────────────────────────▼─────────────────────────────────┐
│ .NET 10（默认）或 Rust（候选）PowerSupplyStudio.exe           │
│ BLE / USB HID · 遥测环形缓冲 · 自动化 · 触发 · 录制/回放      │
│ Kestrel / Axum 回环 API（/openapi.json，API 1.4.0）          │
└─────────────────────────────────────────────────────────────┘
```

- Electron 主进程以 `--electron-host` 启动 `PowerSupplyStudio.exe`。宿主并行初始化本地 API 和应用状态；两者均完成后才通过私有父子进程管道报告回环地址和凭据。宿主和 Electron 界面按需分页保留当前采集会话最近 400,000 个原始点（100 Hz 时约 66 分 40 秒，覆盖 1 小时/屏），不改变 API 分页、epoch、游标及丢样语义。缓存不跨会话；需要长期保存时请使用 CSV 录制。
- .NET 版通过 `window.pss.openDesktopTool` 打开 WPF 仿真负载与日志工具，设备诊断使用 `DiagnosticPipe.cs` 的私有命名管道。Rust 版在 Electron 内显示工具，诊断与工具命令共用宿主子进程管道，不提供原始 GATT 浏览或写入。两者都不为这些工具增加 HTTP 路由。
- 宿主意外退出时，主进程会按退避策略自动重启宿主（最多连续 3 次），渲染层持续轮询并在桥接恢复就绪后自动重新加载完整状态；也可以手动点击顶栏刷新。
- 关闭窗口时，主进程向子进程标准输入写入换行并关闭，宿主据此优雅退出。
- 从 Electron 启动应用，不要直接启动 `resources/backend/PowerSupplyStudio.exe`。宿主重启不代表设备已重新连接，应以当前会话和遥测为准。
- .NET 数据位于 `%LOCALAPPDATA%\PowerSupplyStudio\`；Rust 的设置、录制文件和触发采集另存于 `%LOCALAPPDATA%\PowerSupplyStudio-Rust\`。构建产物和运行时数据均不应提交到 Git。

## 目录结构

```text
PowerSupplyStudio/
├─ Api/                    本地回环 API、OpenAPI 文档与 ViewModel 后端适配
├─ Automation/             自动化引擎（序列 / 扫描 / 定时）
├─ Bluetooth/              BLE 发现、DP200 协议与设备会话
├─ Controls/ Views/ Theme/ 旧 WPF 面板（仅 PanelCheck / 旧分支历史保留，不进入正式版）
├─ DesktopToolWindows.cs   原生窗口管理（仿真负载与运行日志）
├─ DiagnosticPipe.cs       设备诊断窗口的私有命名管道（只读 GATT / 停止恢复采集）
├─ SimulationToolWindow.cs 仿真负载与结束仿真
├─ ElectronToolPipe.cs     原生工具命令分派
├─ Core/                   遥测模型、环形缓冲、后端契约
├─ Recording/ Storage/     CSV 录制/回放、触发采集存储、设置存储
├─ ViewModels/             MainViewModel 及 API 专用方法
├─ backend-check/          离线验证项目（ApiCheck / PanelCheck / ProtocolCheck / ElectronHostCheck）
├─ rust/host/              独立 Rust 宿主（候选版）
├─ rust/cli/               Rust 版随包 dp200.exe 本机客户端
├─ rust/replay/            .NET 版的可选 CSV 回放解析器
├─ electron/               Electron + React + TypeScript 客户端
│  ├─ main.ts              主进程、窗口、协议、CSP、宿主桥接
│  ├─ preload.ts           window.pss 类型化桥接
│  ├─ src/shared/          共享数据契约与 IPC 通道
│  └─ renderer/src/        React 页面、Canvas 波形/仪表、样式
├─ App.xaml.cs             启动参数（--no-hardware / --electron-host）
├─ ViewModels/MainViewModel.Diagnostics.cs 诊断窗口恢复采集监控
├─ ElectronHostBootstrap.cs
└─ PowerSupplyStudio.csproj
```

## 环境要求

- Windows 10 19041 及以上或 Windows 11，x64
- 开发/构建 .NET 宿主：.NET 10 SDK（含 Windows SDK 投影包，项目固定 `WindowsSdkPackageVersion 10.0.26100.87`）
- 开发/构建 Electron 客户端：Node.js 20 或更高版本
- 终端用户运行 Electron 和随包 `dp200.exe` 都无需安装 Python。构建 Windows 包时开发机需 x64 Python 3.11+，使用 `python -I -m pip install PyInstaller==6.19.0` 安装打包工具。源码客户端的离线自检只用标准库。
- 真实设备：支持 BLE 的适配器与 DP200 电源；仅使用仿真/预览模式时不需要硬件

## 快速开始

### 1. 直接运行 Electron 打包版

打包后的程序位于 `electron/release/`（该目录被 `.gitignore` 忽略，需要本地构建）：

- 免安装目录版：`electron/release/win-unpacked/Power Supply Studio.exe`
- NSIS 安装包：`electron/release/PowerSupplyStudio-1.0.5-Setup.exe`

打包版内置自包含的 .NET 宿主（`resources/backend/`），目标机器无需预装 .NET 运行时。启动后会自动拉起后端宿主并开始 BLE 扫描。

### 2. 单独构建 .NET 宿主

```powershell
dotnet build PowerSupplyStudio.csproj -c Release
```

### 3. Electron 开发模式

```powershell
cd electron
npm ci
npm run dev
```

默认情况下开发模式不启动后端，界面处于离线状态；此时可以使用仪表盘连接条上的“开始预览”查看本地仿真数据。若要连接真实 .NET 宿主，先发布后端，再通过环境变量指定可执行文件：

```powershell
npm run publish:host
$env:PSS_BACKEND_EXE = (Resolve-Path ..\bin\Release\publish-net10\PowerSupplyStudio.exe)
npm run dev
```

开发模式需指定 `PSS_BACKEND_EXE`；安装版始终使用随包宿主。禁止 BLE 操作时向 Electron 传入 `--no-hardware`。

### 4. 打包 Windows 安装包

```powershell
cd electron
npm ci
npm run typecheck
npm test
npm run package:win:dir   # 生成 release/win-unpacked/
npm run package:win       # 生成 release/PowerSupplyStudio-1.0.5-Setup.exe
```

`npm run package:win:stage` 先生成 `electron/artifacts/stage-net10/win-unpacked/`，不覆盖正在使用的发布目录。在仓库根目录执行 `dotnet run --project backend-check/ElectronHostCheck -c Release -- --packaged --staged` 验证候选包。打包时只保留简中、繁中和英文资源；校验 .NET 10 自包含运行时、USB SDK 和随包 Skill。发布目录和 Electron 构建产物不要提交到仓库。

### 5. CSV 回放与可选 Rust 模块

默认构建不要求 Rust。`Recording/ReplayRow.cs` 按固定列读取本软件录制的 CSV；非标准表头、引号和其他不适用的行仍由兼容解析器处理。可选的 `rust/replay` 只解析回放行中的数值和状态，不接管文件访问、采样、设备连接、写入或触发档案校验。未启用、模块缺失或接口不匹配时使用托管解析器。

```powershell
# 在仓库根目录，.NET 10 SDK、Rust stable (MSVC x64)、Visual Studio C++ 工具与 Windows SDK
cargo test --offline --locked --manifest-path rust/replay/Cargo.toml
$env:PssRustReplay = 'true'
dotnet run --project backend-check/ProtocolCheck -c Release -- --require-rust --bench-replay
$env:PSS_REPLAY_MANAGED = '1'
dotnet run --project backend-check/ProtocolCheck -c Release --no-build -- --bench-replay
Remove-Item Env:PSS_REPLAY_MANAGED
npm --prefix electron run package:win:stage
Remove-Item Env:PssRustReplay
```

基准使用 10 万行合成录制、预热两轮、交替读取五轮取中位数，不连接设备。构建时的 `PssRustReplay` 决定是否编译并随包携带 DLL；运行时设置 `PSS_REPLAY_MANAGED=1` 后重启可切回托管路径。

### 6. 构建独立 Rust 宿主候选版

在 Windows x64 的 MSVC 开发终端中，准备 Rust（MSVC x64）、Windows SDK、Node.js 与 Electron 依赖。迁移 5 同时构建 [原生 Rust 客户端](rust/cli/README.md)，此打包路径不运行 dotnet publish、Python 或 PyInstaller。默认 .NET 10 安装包的构建要求不变。

```powershell
cd electron
npm ci  # 首次构建
npm run test:rust
npm run test:rust:ble      # 隔离的假 SDK，不访问设备
npm run test:rust:connect  # 连接、取消、过期、扫描收尾
npm run test:rust:cli      # 原生命令行、离线仿真和假 USB SDK
npm run package:win:rust
```

每次产生独立的 `electron/artifacts/rust-*/win-unpacked/`。退出正在使用同一台 DP200 的旧客户端后，启动新目录下的 `Power Supply Studio.exe`。切回 .NET 版只需退出候选版并打开原客户端，勿混拷 `resources/backend`。详见 [兼容边界、蓝牙状态和离线验证](rust/host/README.md)。

## 使用说明

### 连接、预览与宿主仿真

- **连接实机**：启用硬件时，宿主启动后会扫描 BLE 并列出 USB HID 设备。发现唯一一台名为 `DP200` 的设备并经过短暂确认后会尝试连接，不主动更改输出或设定值。多台同名设备需在「设备」页选择。USB HID 连接使用 ATK-DP200 原生 SDK（`AtkDpNative.dll`），可读取完整设备信息、启用预设组和修改蓝牙名称；BLE 连接提供基础设备信息、统计清零和既有设置/预设编辑。扫描约 15 秒后自动停止，连接前等待扫描停止。缺失的测量值不按零显示。
- **只看界面**：在仪表盘点「开始预览」，当前窗口用合成数据展示仪表和波形。预览操作仅改变本地状态，不运行宿主自动化，也不生成实际录制文件。预览不等于禁用启动扫描；需要禁止 BLE 时使用 `--no-hardware`。
- **联动仿真**：结束回放、停止扫描并断开设备后，在「设备 → 宿主仿真」点「启动仿真」。该会话可联动输出控制、自动化、触发和录制。页面可调整仿真 OVP/OCP/OPP、复位仿真故障；这些操作不修改 DP200 硬件保护。

### 仪表盘：圆环与输入框的区别

- **圆环松手即应用**：拖动电压或电流手柄时只预览，按住 `Shift` 吸附整数，按 `Esc` 取消。正常松手且值有变化、校验通过时提交一次，无需再点「应用」。另一项沿用已确认的设定值，不会顺带提交输入框中另一项的草稿。功率环只显示读数。
- **输入框需点「应用」**：电压和电流上限一起提交。「还原设定」只丢弃未应用的修改。实机输出开启时，电压 × 电流上限不得超过 200 W。显示「确认中」或「未确认」不代表已生效。
- **十个本地快捷预设**：可编辑名称、电压、电流和启用状态。保存只更新本地设置；点击可用预设会应用电压和电流，不切换输出，也不改写设备 M0–M9。

### 设备 → DP200 设备设置

有效采集后自动读取系统设置与预设组。仪表盘从当前组读取 OVP/OCP，从系统设置读取 OPP/OTP；当前组未知时不能推断过压、过流限值。「重新读取」会还原未保存的草稿。故障时只读。

在**仪表盘 → 保护限值**中点击数字即可输入。每次编辑一项，按 `Enter` 或点「保存」提交，按 `Esc` 或点「取消」还原。输出开启时可先编辑，但必须关闭输出后再主动保存；软件不会自动关输出或补发。OVP 可写 0–30 V、OCP 0–10 A（最多三位小数），OPP 10–215 W（最多一位小数），OTP 50–80 °C（整数）。设备原有的 30.500 V 过压读数会原样显示，保存其他项不会改动它。

| 分页 | 修改范围与生效条件 |
| --- | --- |
| 显示与声音 | 背光、自动暗屏、设备按键音量；可在输出开启时单独保存。 |
| 保护与预设 | 关闭输出后，分别保存系统 OPP、OTP、反接保护和 M0–M9 各组 OVP/OCP。仅明确为非当前组时可改该组预设电压、电流。浏览或保存不会切换或应用组。 |
| 开机与面板 | 关闭输出后分别保存开机自动输出、面板锁定。开启自动输出可能在下次上电时直接给负载供电。 |

「设备信息与维护」面板只读显示型号、脱敏序列号、硬件/固件版本原值、启动/应用版本、SDK 版本、通道状态、累计统计时间和监控丢弃样本；仅 USB HID 提供完整字段。清零累计统计要求输出已关闭且无故障，不改设定值或输出状态。蓝牙名称读写仅 USB HID 支持，名称限 1–19 个可打印 ASCII 字符，改名后重新扫描请使用新的广播名称。保护码 7 映射为 RCP 反向电流保护；未识别保护码保持未知，不按普通保护处理。

在「保护与预设」页，仅 USB HID 会话会显示“启用 Mx”按钮，用于把当前浏览的非活动组设为活动组；要求输出已关闭并经过设备回读确认。仪表盘另显示设备累计统计时间。

### 自动化：从编辑到运行

1. **编排**：新建序列或载入示例。分组与步骤可折叠、复制、删除、移动和拖排；把步骤拖到另一组的组头可跨组追加。每组先完成组内循环，再进入下一组；组间循环控制总轮数。每步可设停留时间，电压、电流留空表示保持，输出可选保持、开启或关闭。扫描按起点、终点、步长和停留时间执行；定时保持当前输出，不自动开启。
2. **保存到本地**：序列、扫描、定时各有独立恢复副本，重启只恢复编辑器。序列还可按名称「另存入库」、覆盖同名、载入或删除，最多 32 份。删除库条目保留编辑器内容。程序库位于 Electron 的 `localStorage`，不是宿主程序列表。
3. **导入导出**：仅针对序列。「导入 JSON」接受不超过 8 MiB 的 UTF-8 文件，支持 `Version: 2` 的 `Groups` 和无版本的旧版 `Steps`（转为单组）。「导出 JSON」将当前序列保存为分组版 `sequence.json`。Rust 迁移 3 起还可点「读取 .NET 序列」，读取旧版默认的 `%LOCALAPPDATA%\PowerSupplyStudio\sequence.json`。两种导入都只替换当前草稿，不自动入库、下发或运行。
4. **同步并运行**：「保存到宿主」更新宿主内存程序；「载入宿主快照」将宿主版本读回编辑器。程序超过宿主 64 KiB 请求上限时不能下发。点击左侧「运行」会直接使用当前编辑的程序：内容未同步到宿主时自动写入宿主内存并核对一致，然后启动，无需先点保存；写入失败或回读不一致不会运行。运行仍需可控、无故障且遥测有效的实时会话。运行时编辑锁定，可查看进度、读数和事件。
5. **结束**：自然完成时尝试恢复启动时确认的电压、电流与输出开关；手动「停止并关输出」或异常时尝试关断，不恢复输出。「紧急关断」是独立操作，须以最终回读为准。

### 触发、波形与录制

- **规则**：在硬件或宿主仿真实时会话中配置 1–8 个条件，选择全部或任一匹配。可按信号设置阈值、区间、边沿或持续时间，设置触发前 0–300 秒、触发后 0–120 秒，选择单次或连续捕获、自动保存。先保存规则再启用触发，监听期间规则锁定；回放不能布防。
- **捕获档案**：选择记录，查看触发原因、前后窗口是否完整及部分保全原因。以触发时刻为 0 秒，悬停检查电压、电流、功率波形上的样本。「保存 CSV」写入应用数据目录的 `captures` 子目录。
- **波形与录制**：滚轮缩放时基，拖动平移并暂停，`R` 回到实时；按住 `Shift` 配合滚轮、拖动或双击调节或重置纵轴。连续录制写入 `recordings` 子目录。停止录制后可选择 CSV 回放，回放不控制设备输出。

**Rust 候选版 · 迁移 5** 不需要切换设置。手动建链和等待扫描停止不再占住状态查询；连接中可以切页，不必重复点击连接。后台采集与页面订阅分离，只在相关页面读取自动化、设备列表或触发档案。短暂查询失败时可保留已显示的内容，但不会拿旧的选择或默认草稿直接执行操作。

桌面版按已接收的位置续读波形，切换页面、刷新和确认设定值不会提前消费未显示的下一页。长窗口统计优先使用 Rust 对原始六通道样本的分块计算；仍保留最多 40 万点原始数据供暂停、缩放和游标检查。触发档案在后台校验，显示「正在恢复历史档案」时不要把暂时的空列表当作档案丢失。预览按批读取，切换记录后不再接收上一条的迟到结果。

触发后的采样中断、采集暂停、连接结束或应用关闭可能留下部分档案，以实际完整性和保存结果为准。自动保存失败不循环重试，检查磁盘后可手动保存仍在保留区的记录。新传输仅用于配套 Electron 客户端；迁移 4 的 Rust 宿主仍可使用八列触发块，迁移 5 只传预览需要的时间、电压、电流、功率四列；更旧的 Rust 和 .NET 宿主使用 JSON。公开 API 仍为 1.4.0，单次查询波形/触发样本上限都是 2000 点。

正常运行时，应用数据目录为 `%LOCALAPPDATA%\PowerSupplyStudio`（.NET）或 `%LOCALAPPDATA%\PowerSupplyStudio-Rust`（Rust）。Rust 也可读取旧目录的兼容录制和触发档案，不回写旧文件。

### 设备诊断、仿真负载与日志

| 入口 | Rust 候选版 · 迁移 5 | .NET 10 版 |
| --- | --- | --- |
| 设备 → 设备诊断 | Electron 窗口显示 SDK 状态、数据年龄和恢复计数，不提供原始帧 | Electron 窗口可查看 GATT 服务、特征值与最近收发帧 |
| 设备 → 宿主仿真 | 在页内应用恒阻、脉冲或阶梯负载，或结束仿真 | 点「负载设置与结束仿真」打开 WPF 工具 |
| 系统 → 事件日志 | 可搜索、按级别筛选最近 1000 条，分页查看、导出全部匹配的脱敏 TXT 或清空 | 页内最近 200 条；点「完整日志与清空」在 WPF 窗口查看最近 1000 条或清空 |

两版都可在诊断窗口停止或恢复采集监控。停止采集不等于关断输出。HTTP `GET /api/v1/logs` 每次仍最多返回 200 条。

## Agent 快速接入（Electron）

1. 在已运行的 **系统 → Agent 接入** 点 **复制 Agent 提示词**，粘贴给同一 Windows 用户下的可信本机 Agent。提示词含当前实例 ID、API 版本和动态解析的随包目录，不含令牌，不用手填端口。离线、预览模式下请勿接入。
2. 无需安装 Skill 即可直接读随包 `SKILL.md` 与 `references/guide.md`。可选的用户级安装只复制 `SKILL.md` 到 `dp200-studio` 目录；同名冲突时优先使用随包文件，不覆盖用户副本。入口通过运行中的宿主进程定位指南和客户端，不依赖开发机目录、下载或 Python。
3. 认证与提示词分开：用可信秘密管理器向客户端进程注入 `DP200_API_TOKEN`，或在本机终端的隐藏输入提示下使用 **复制本机 API 令牌**，用完清空剪贴板。不要把令牌粘贴到聊天或命令行。纯云端对话无法直接访问本机服务。

在随包 Skill 目录执行 `& .\bin\dp200.exe inspect` 可只读检查契约和状态，不发设备指令。多开时不猜目标，使用目标窗口提示词中的 `--instance <实例ID> inspect`。兼容选项 `--base-url http://127.0.0.1:<端口>` 只能筛选已登记并通过验证的实例。宿主重启后重新复制提示词和令牌；不要重放未确认的写入。

宿主就绪时向 `%LOCALAPPDATA%\PowerSupplyStudio\runtime\<实例ID>.json` 原子写入版本、实例 ID、PID、启动时间和端口，不存凭据或可执行路径。客户端核验启动时间、同一安装的宿主路径、回环监听及已建立连接的进程归属。正常退出删除本实例记录；失效记录不用于认证。只信任已核实来源的安装，登记文件不是签名或凭据。

仓库以 [dp200-studio](.agents/skills/dp200-studio/SKILL.md) 为入口，[随包指南](.agents/skills/dp200-studio/references/guide.md) 列出 50 项操作。Rust 包用 `npm run package:win:rust` 同时构建宿主和客户端；.NET 的 `dotnet publish` 本身不构建独立客户端，开发时请在 `electron/` 运行 `npm run publish:host`。完整安装包中的 `resources/backend/skills/dp200-studio/` 只含入口、指南和 `bin/dp200.exe`；宿主输出目录同时包含 `AtkDpNative.dll` 与 SDK 许可证。

## 本地回环 API

- OpenAPI 文档：`GET /openapi.json`（当前版本 `1.4.0`）。
- 默认仅监听 `http://127.0.0.1:<动态端口>`，所有请求需要 `Authorization: Bearer <token>`；修改请求还需要唯一的 `Idempotency-Key` 和完整 JSON 对象。
- Electron 系统页的两个按钮分别复制接入说明和本机凭据。IPC 只返回状态，令牌不出现在页面或提示词中。
- 遥测采样接口使用有界游标分页，单次最多 2000 条；服务端超时返回 `504` / `operation_unknown`，调用方不得自动重试写入。
- API 不提供任意 BLE 原始写入或任意文件路径。

## 验证与测试

以下是可按需执行的命令，不代表当前工作树的测试结果或发布状态。

```powershell
# 后端 Release 构建
dotnet build PowerSupplyStudio.csproj -c Release

# 回环 API 与工作流集成测试（真实 Kestrel + ViewModel 后端）
dotnet run --project backend-check/ApiCheck/ApiCheck.csproj -c Release

# PanelCheck 配置下的面板回归
dotnet run --project backend-check/PanelCheck/PanelCheck.csproj -c Release
# 可选：单独运行某个分组（PSS_PANEL_CHECK=scope / trigger / sequence / settings / hardware / composition）
$env:PSS_PANEL_CHECK = "scope"; dotnet run --project backend-check/PanelCheck/PanelCheck.csproj -c Release

# DP200 协议与启动扫描测试
dotnet run --project backend-check/ProtocolCheck/ProtocolCheck.csproj -c Release

# Electron 宿主子进程：引导、Bearer 鉴权、--no-hardware 拒绝 BLE、优雅退出
dotnet run --project backend-check/ElectronHostCheck/ElectronHostCheck.csproj -c Release

# Electron 类型检查与构建
cd electron
npm run typecheck
npm test
npm run build
```

`ElectronHostCheck` 默认使用 `bin/Release/net10.0-windows10.0.19041.0/PowerSupplyStudio.exe`，请先完成 Release 构建。在 `electron/` 完成 Windows 打包后，回到仓库根目录运行下列命令，改用 `win-unpacked` 中的宿主和随包 Skill，在隔离目录验证免 Python 的 `inspect`、多实例选择、重启、伪造记录拒绝和退出清理。只使用本次测试子进程的临时凭据，不读取剪贴板或已安装应用的令牌。

```powershell
dotnet run --project backend-check/ElectronHostCheck/ElectronHostCheck.csproj -c Release -- --packaged
```

## 源码提交与发布文件

- Git 中保留应用源码、OpenAPI 文档、离线验证项目、`package-lock.json` 和必要的图标资源。`electron/build/icon.ico` 同时供宿主和 Electron 打包使用，`electron/renderer/public/icon.svg` 供渲染界面使用，它们不是临时构建产物。
- `.gitignore` 已排除 .NET 的 `bin/obj`、Electron 的 `node_modules/out/release`、日志、录制数据和本地环境覆盖文件。安装包和免安装目录不加入源码提交。
- 不要把 `%LOCALAPPDATA%\PowerSupplyStudio\` 中的设置、录制、触发采集或任何 API 令牌复制进仓库。分享截图和诊断信息前，也应检查是否含有本机路径、设备地址或其他不宜公开的信息。
- 提交前检查：

```powershell
git diff --check
git ls-files -ci --exclude-standard  # 正常应无输出；用于检查已跟踪但被忽略的文件
git status --short
```

## 许可证

当前仓库未包含 `LICENSE` 文件。在补充明确的开源许可证之前，默认保留所有权利；如需以特定许可证发布，请在仓库根目录添加对应的 `LICENSE` 文件。
