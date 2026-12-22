# Power Supply Studio

面向 Windows 的 DP200 数控电源桌面控制软件。项目由两部分组成：

- **Electron 桌面客户端**（`electron/`）：Electron + React + TypeScript，提供仪表盘、交互式波形、触发、自动化、设备和系统页面，以及液态玻璃风格界面和非线性动效。
- **.NET 9 / WPF 宿主**（仓库根目录）：负责 BLE 设备发现、DP200 协议与 GATT 通信、遥测环形缓冲、输出与保护控制、自动化、录制/回放，以及仅监听本机回环地址的 HTTP API。

Electron 进程不直接访问 BLE。硬件操作始终由 .NET 宿主在 WPF 调度线程上执行，Electron 主进程通过受保护的本地回环桥接与宿主通信；渲染进程只拿到白名单内的类型化 IPC 接口。

当前版本：`1.0.5`

## 功能特性

- **仪表盘**：连接/仿真/故障状态、电压/电流/功率/温度读数、Canvas 仪表与分轨多通道实时趋势（60 秒窗口，历史不足时自动适配）、输出开关、设定值下发、保护限值、快捷预设、录制控制与紧急停止。
- **宿主自动恢复**：Electron 宿主进程异常退出后会自动重启并重新连接设备；顶栏刷新按钮在宿主离线时会触发重启。宿主窗口始终隐藏，不会出现在任务栏或 Alt-Tab 中。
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
  - 悬停十字线与读数浮窗、通道统计（最小/最大/平均/有效值/当前值）、网格开关。
  - 快捷键：空格暂停/继续、`C` 游标、`G` 网格、`R` 回到实时、`+`/`-` 缩放、`Esc` 清除游标。
  - 侧栏集成开始/停止录制与 CSV 回放。
- **触发**：配置多条件采集规则、启用/禁用触发、查看最近采集元数据。
- **自动化**：序列、扫描、定时程序编辑与运行控制；序列支持分组、循环和“完成后关闭输出”策略（默认不勾选）。
- **设备**：BLE 扫描（15 秒后自动停止，连接前确认扫描已停止）、按地址连接/断开、查看设备与会话信息、从应用录制目录选择 CSV 回放。
- **系统**：采集刷新档位、客户端安全状态、宿主事件日志；WPF 经典界面中还可查看并复制本机 API 令牌。
- **预览模式**：仪表盘连接条上的“开始预览”使用渲染进程本地合成的 10 分钟仿真数据，不访问硬件，也不会调用设备控制桥接；已连接真实设备时该按钮隐藏。
- **启动行为**：默认启动后自动扫描附近 BLE 设备；发现唯一一台名称为 `DP200` 的设备并经过短暂确认后会尝试连接，不会修改输出状态或设定值。发现多台同名设备时不会自动选择。

## 安全设计

- **回环 API**：仅监听 `127.0.0.1` 的动态端口，使用每进程随机生成的 256 位 Bearer 令牌；要求 `Host` / `Origin` / `Content-Type` 校验、请求体大小限制、并发限制和服务端超时。
- **写入确认**：每个修改请求必须携带唯一 `Idempotency-Key`；操作结果必须为 `confirmed`。超时或结果未知时不会自动重试设备写入，由客户端重新读取状态。
- **设备事务**：输出与保护设定经过会话校验、ACK 和回读确认；DP200 设置/预设编辑不会隐式切换输出或应用预设。
- **紧急停止**：独立的取消并关闭输出事务，会先校验会话、停止回放/自动化写入路径并确认输出关闭。
- **Electron 隔离**：`contextIsolation`、`sandbox`、`webSecurity` 开启，`nodeIntegration` 关闭；生产包通过 `pss://app/` 本地协议和严格 CSP 加载页面；宿主令牌只保存在主进程内存中，不暴露给渲染进程、日志或 URL。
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
│ .NET 9 WPF Host（PowerSupplyStudio.exe）                     │
│ MainViewModel · BLE/DP200 · 遥测环形缓冲 · 自动化 · 录制/回放  │
│ 回环 Kestrel API（/openapi.json，API 1.4.0）                  │
└─────────────────────────────────────────────────────────────┘
```

- Electron 主进程以 `--electron-host` 启动 `PowerSupplyStudio.exe`。宿主创建一个 1×1 的离屏 WPF 窗口以持有调度线程和 `MainViewModel`，窗口加载后立即隐藏，不会留下可见窗口、任务栏或 Alt-Tab 条目；宿主通过标准输出发送一次性的 `PSS_ELECTRON_BOOTSTRAP { endpoint, token }` 引导信息。
- 宿主意外退出时，主进程会按退避策略自动重启宿主（最多连续 3 次），渲染层持续轮询并在桥接恢复就绪后自动重新加载完整状态；也可以手动点击顶栏刷新。
- 关闭窗口时，主进程向子进程标准输入写入换行并关闭，宿主据此优雅退出。
- 经典 WPF 界面仍然保留，可直接运行 `PowerSupplyStudio.exe` 使用。
- 运行时数据位于 `%LOCALAPPDATA%\PowerSupplyStudio\`：设置、录制文件（`recordings\`）和触发采集（`captures\`）。构建产物和运行时数据均不应提交到 Git。

## 目录结构

```text
PowerSupplyStudio/
├─ Api/                    本地回环 API、OpenAPI 文档与 ViewModel 后端适配
├─ Automation/             自动化引擎（序列 / 扫描 / 定时）
├─ Bluetooth/              BLE 发现、DP200 协议与设备会话
├─ Controls/ Views/ Theme/ WPF 经典界面与自定义控件
├─ Core/                   遥测模型、环形缓冲、后端契约
├─ Recording/ Storage/     CSV 录制/回放、触发采集存储、设置存储
├─ ViewModels/             MainViewModel 及 API 专用方法
├─ backend-check/          离线验证项目（ApiCheck / PanelCheck / ProtocolCheck / ElectronHostCheck）
├─ electron/               Electron + React + TypeScript 客户端
│  ├─ main.ts              主进程、窗口、协议、CSP、宿主桥接
│  ├─ preload.ts           window.pss 类型化桥接
│  ├─ src/shared/          共享数据契约与 IPC 通道
│  └─ renderer/src/        React 页面、Canvas 波形/仪表、样式
├─ App.xaml.cs             启动参数（--no-hardware / --electron-host）
├─ ElectronHostBootstrap.cs
└─ PowerSupplyStudio.csproj
```

## 环境要求

- Windows 10 19041 及以上或 Windows 11，x64
- 开发/构建 .NET 宿主：.NET 9 SDK（含 Windows SDK 投影包，项目固定 `WindowsSdkPackageVersion 10.0.26100.87`）
- 开发/构建 Electron 客户端：Node.js 20 或更高版本
- 真实设备：支持 BLE 的适配器与 DP200 电源；仅使用仿真/预览模式时不需要硬件

## 快速开始

### 1. 直接运行 Electron 打包版

打包后的程序位于 `electron/release/`（该目录被 `.gitignore` 忽略，需要本地构建）：

- 免安装目录版：`electron/release/win-unpacked/Power Supply Studio.exe`
- NSIS 安装包：`electron/release/PowerSupplyStudio-1.0.5-Setup.exe`

打包版内置自包含的 .NET 宿主（`resources/backend/`），目标机器无需预装 .NET 运行时。启动后会自动拉起后端宿主并开始 BLE 扫描。

### 2. 运行经典 WPF 版

```powershell
dotnet run --project PowerSupplyStudio.csproj -c Release
```

构建 Release 输出：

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
dotnet publish ..\PowerSupplyStudio.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=false -o ..\bin\Release\publish
$env:PSS_BACKEND_EXE = (Resolve-Path ..\bin\Release\publish\PowerSupplyStudio.exe)
npm run dev
```

也可以在启动 Electron 时传入 `--electron-host`。需要完全离线、禁止 BLE 操作时追加 `--no-hardware`。

### 4. 打包 Windows 安装包

```powershell
cd electron
npm ci
dotnet publish ..\PowerSupplyStudio.csproj -c Release -r win-x64 --self-contained true -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=false -o ..\bin\Release\publish
npm run typecheck
npm run build
npm run package:win:dir   # 生成 release/win-unpacked/
npm run package:win       # 生成 release/PowerSupplyStudio-1.0.5-Setup.exe
```

`package.json` 的 `extraResources` 会把 `../bin/Release/publish` 复制到安装包的 `resources/backend/`。发布目录和 Electron 构建产物不要提交到仓库，也不要提交任何运行时引导令牌。

## 使用说明

1. **连接设备**：启动后会扫描 BLE，扫描会在 15 秒后自动停止；发现唯一一台名称为 `DP200` 的设备并经过短暂确认后会自动连接，在“设备”页也可以手动扫描、选择设备并连接/断开。连接前会等待扫描进入确认停止状态。未连接或离线时，遥测显示为 `--`，控制按钮保持禁用，不会发送设备命令。若宿主进程意外退出，应用会自动重启宿主并恢复连接；顶栏刷新按钮也可手动恢复。
2. **预览模式**：点击仪表盘连接条上的“开始预览”进入本地仿真，页面会明确标注“仿真预览”，所有数据只存在于当前窗口。
3. **波形页操作**：
   - 滚轮缩放时基；实时模式锚定右边缘，暂停模式锚定鼠标所在时间点。
   - 在图表区域按住左键左右拖动平移；实时拖动会自动暂停。
   - 纵轴：`Shift + 滚轮` 缩放、`Shift + 拖动` 上下平移、`Shift + 双击` 恢复自动量程；也可使用波形顶部工具栏的纵轴按钮。
   - 点击“游标”开启测量；拖动顶部三角移动 X 游标，拖动左侧三角移动 Y 游标；右键或“清除”移除游标，“重置”恢复默认位置。
   - 右侧面板切换分轨/叠加、选择时基、显隐通道、查看统计，并控制录制与回放。
4. **输出与保护**：仪表盘设置电压/电流设定值后点击“应用”；保护限值与输出开关受会话和权限状态约束；异常时优先使用“紧急停止”。
5. **自动化**：在“自动化”页编辑序列/扫描/定时程序，保存后运行；序列默认不勾选“完成后关闭输出”。
6. **录制与回放**：录制写入 `%LOCALAPPDATA%\PowerSupplyStudio\recordings\`；回放只接受该目录中的 CSV 文件名，不会控制设备输出。

## 本地回环 API

- OpenAPI 文档：`GET /openapi.json`（当前版本 `1.4.0`）。
- 默认仅监听 `http://127.0.0.1:<动态端口>`，所有请求需要 `Authorization: Bearer <token>`；修改请求还需要唯一的 `Idempotency-Key` 和完整 JSON 对象。
- 经典 WPF 界面的“系统”页提供“复制本机 API 令牌”。Electron 模式下令牌保存在主进程内存中，不向渲染进程暴露。
- 遥测采样接口使用有界游标分页，单次最多 2000 条；服务端超时返回 `504` / `operation_unknown`，调用方不得自动重试写入。
- API 不提供任意 BLE 原始写入或任意文件路径。

## 验证与测试

以下验证均为离线测试，使用合成会话、临时存储和仿真数据，不会连接或控制真实 DP200：

```powershell
# 后端 Release 构建（0 警告 / 0 错误）
dotnet build PowerSupplyStudio.csproj -c Release

# 回环 API 与工作流集成测试（真实 Kestrel + ViewModel 后端）
dotnet run --project backend-check/ApiCheck/ApiCheck.csproj -c Release

# WPF 面板/绑定/示波器交互与遥测历史测试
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
npm run build
```

`ElectronHostCheck` 依赖 `bin/Release/net9.0-windows10.0.19041.0/PowerSupplyStudio.exe`，请先完成 Release 构建。

## 源码提交与发布文件

- Git 中保留应用源码、OpenAPI 文档、离线验证项目、`package-lock.json` 和必要的图标资源。`electron/build/icon.ico` 同时供 WPF 和 Electron 打包使用，`electron/renderer/public/icon.svg` 供渲染界面使用，它们不是临时构建产物。
- `.gitignore` 已排除 .NET 的 `bin/obj`、Electron 的 `node_modules/out/release`、日志、录制数据和本地环境覆盖文件。安装包及免安装目录版作为单独的发布附件保留，不加入源码提交。
- 不要把 `%LOCALAPPDATA%\PowerSupplyStudio\` 中的设置、录制、触发采集或任何 API 令牌复制进仓库。分享截图和诊断信息前，也应检查是否含有本机路径、设备地址或其他不宜公开的信息。
- 提交前检查：

```powershell
git diff --check
git ls-files -ci --exclude-standard  # 正常应无输出；用于检查已跟踪但被忽略的文件
git status --short
```

## 许可证

当前仓库未包含 `LICENSE` 文件。在补充明确的开源许可证之前，默认保留所有权利；如需以特定许可证发布，请在仓库根目录添加对应的 `LICENSE` 文件。
