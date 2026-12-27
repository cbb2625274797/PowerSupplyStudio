# Power Supply Studio 独立 Rust 宿主（Windows x64 候选版）

该程序是 Electron 启动的后端子进程，不是单独打开的电源控制程序。开发文件名是 `pss-host.exe`，打包时保留 `resources/backend/PowerSupplyStudio.exe` 的入口名。默认安装包仍使用 .NET 10，`PssRustReplay` 和 `PSS_REPLAY_MANAGED` 只控制 .NET 版的 CSV 解析器。

## 启动和回退

- 用整个 `win-unpacked` 目录运行，启动根目录的 `Power Supply Studio.exe`。不要直接启动后端、替换原安装目录的 DLL，或让多个客户端同时占用一台电源。正常启动会扫描设备，只有唯一精确匹配 DP200 的 BLE 候选才可能自动连接；手动扫描不会自动打开设备。
- 仅离线试用：在该目录执行 `& '.\Power Supply Studio.exe' --no-hardware`。宿主不访问硬件，设置、录制和触发档案改用独立临时目录。
- 回退前确认面板上的实际输出，停止需要停止的任务，退出候选版后打开原 .NET 客户端。退出或断开手动会话不等于关断输出。两个版本不共享活动会话，不能在运行时切换。
- Rust 本地目录为 `%LOCALAPPDATA%\PowerSupplyStudio-Rust`。没有 `settings.rust.json` 时尝试读取原目录 `PowerSupplyStudio\settings.json` 中的兼容偏好（不写设备），之后的设置保存到 Rust 目录。可读取原目录的兼容 CSV 和触发档案，新数据只写 Rust 目录；切回旧版不会自动导入新文件。实例发现仍使用原应用的 runtime 目录。

## 接口与硬件边界

- 复用 [OpenAPI 1.4.0](../../Api/openapi.json) 和本机客户端。HTTP 仅监听随机回环端口；设备命令与诊断进入同一个串行执行队列。紧急关断单独排队，同样要匹配当前会话并核实关断结果。不要记录或复制启动管道中的凭据。
- BLE 与 USB HID 均通过官方 Windows x64 `AtkDpNative.dll`（ABI 1）访问。不是 .NET 版的 WinRT BLE 路径。不支持原始 GATT/帧浏览与任意写入；蓝牙改名、直接启用设备预设组仅限 USB HID。设备诊断、仿真负载与日志工具在 Electron 中使用，不需 WPF。
- 设置、预设、统计、输出等事务要求匹配会话，按操作核验版本、状态和读回。结果未知时不重发。等待数据不会自动重连、恢复输出或重放旧自动化步骤。若已提示操作未确认，应先核对设备面板。
- 暂停采集不代表输出已关闭，也不阻止显式紧急关断。成功关断的一次性直接读回可短暂标记为 `offReadbackOnly`，不代表采集已恢复，不能用于开启输出或启动自动化。

## 蓝牙掉线怎么判断

| 日志或状态 | 含义与处理 |
| --- | --- |
| `SDK -3` / `-7` / 单帧异常 | 超时或取消、资源忙、异常样本不直接结束会话。跳过异常数据，对读取错误退避，按类别限频记录。 |
| 等待数据 | 连接和采集意图仍在，仪表信息暂不可用；过期仪表不能靠波形补齐。输出未知不是关闭，禁止普通写入。 |
| 采集暂停 | 用户暂停采集，保留句柄，不后台重启；通过设备诊断恢复采集。显式暂停和恢复会更新会话标识。 |
| 原连接重启采集 / 监控数据已恢复 | 直接读取证明设备在线但监控停滞时，限频重启同一连接的监控，等新帧后复用原会话。不会补造丢失样本。 |
| `SDK -4` | SDK 报设备断开或句柄失效，停止使用该句柄；不是对蓝牙物理故障的单独证明。 |
| 链路超时 | 两路均长时间没有有效数据，且多次直接读取失败。检查电源面板、蓝牙状态及其他客户端占用，按需重新扫描连接。 |

BLE 合并查询间隔最低 200 ms，并非波形采样周期。当前恢复策略见 [sdk/monitor.rs](src/sdk/monitor.rs)：仪表约 2.3 秒未更新后尝试只读回查（超时参数 550 ms，间隔至少 2 秒）；3 秒过期，监控流重启间隔至少 10 秒。无有效数据达到 12 秒且至少 3 次回查失败才因静默判失联。SDK 明确返回 -4 不等待此窗口。失效期间不会把过期状态当成有效遥测，运行计划过期或到期步骤无法安全执行时中止。

读取设备预设时仍串行调用 SDK，但在每组之间处理监控、触发和只读状态请求，避免十组慢响应一起堵住界面。十组核验全部成功才返回一个完整版本。遇到急停、会话切换或需要处理其他设备操作时，可以中止读取，不会自动重复。保存或选择预设仍保持独占事务，写前检查和写后回读不拆开。

如再次掉线，保留「系统」页的启动、告警、恢复或失联日志；「设备诊断」显示最近 SDK 返回码、仪表与波形年龄、异常/丢样数、回查和监控重启次数。不要分享令牌或完整设备标识。

## 构建和离线验证

从仓库根的 x64 MSVC 开发终端执行。需要 Rust（支持 edition 2024 的当前 MSVC 工具链）、Windows SDK、Node.js 及项目 Electron 依赖；打包还需 Windows x64 Python 3.11+ 和 PyInstaller 6.19.0。依赖已缓存时可设 `CARGO_NET_OFFLINE=true`。

```powershell
cargo fmt --manifest-path rust/host/Cargo.toml -- --check
cd electron
npm ci  # 首次安装依赖
npm run typecheck
npm test
npm run test:rust         # 单测 + 无硬件子进程的回环 API
npm run test:rust:ble     # MSVC 编译假 SDK，故障注入
npm run package:win:rust  # 只生成新目录，不覆盖 .NET 包或桌面快捷方式
```

构建会核对独立后端文件、官方 DLL、许可、CLI 和渲染资源，再用打包后的宿主执行无硬件 API 回归。使用构建输出的完整路径进一步验证：

```powershell
# 当前目录仍为 electron，替换成构建日志中 Verified Rust directory 的路径
$dir = '完整路径\win-unpacked'
$hostExe = Join-Path $dir 'resources\backend\PowerSupplyStudio.exe'
node tests/rust-ble.check.mjs $hostExe
node tests/rust-ble.check.mjs $hostExe 60000 intermittent
node tests/rust-electron.check.mjs $dir
node tests/rust-electron.check.mjs $dir --fake-ble-test
```

假 SDK 只放在新的临时目录，配合同一份宿主 EXE 的副本使用。不导入真实设备库，不修改发布目录或用户配置。覆盖单次错误、异常仪表/波形、仅波形、静默后恢复、持续失联、监控停滞与重启失败。长测 `intermittent` 在同一 100 Hz 波形会话中第 3、14、48 秒分别注入 -3、-7、-8；这些是测试输入，不是对历史掉线原因的推断。Electron 联调另检查每组预设延迟 350 ms 时的状态响应与新波形、切页、配置读取次数、会话与历史 epoch、过期时禁用普通控制、恢复与最终 -4。以上均不能替代真机 BLE 稳定性验证。
