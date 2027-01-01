# 伏序 VoltHelm 独立 Rust 宿主（Windows x64）

该程序是 Electron 启动的后端子进程，不是单独打开的电源控制程序。开发文件名是 `pss-host.exe`，打包时保留 `resources/backend/PowerSupplyStudio.exe` 的入口名。发布目录、安装包和 ZIP 只使用此宿主和原生 Rust CLI。不发布或启动其他后端。

## 启动和数据位置

- 用整个 `win-unpacked` 目录运行，启动根目录的 `VoltHelm.exe`。不要直接启动后端、替换原安装目录的 DLL，或让多个客户端同时占用一台电源。正常启动会扫描设备，只有唯一精确匹配 DP200 的 BLE 候选才可能自动连接；手动扫描不会自动打开设备。
- 仅离线试用：在该目录执行 `& '.\VoltHelm.exe' --no-hardware`。宿主不访问硬件，设置、录制和触发档案改用独立临时目录。
- 请核对面板上的实际输出。退出应用或断开手动会话不等于关断输出。
- Rust 本地目录为 `%LOCALAPPDATA%\PowerSupplyStudio-Rust`。没有 `settings.rust.json` 时尝试读取原目录 `PowerSupplyStudio\settings.json` 中的兼容偏好（不写设备），之后的设置保存到 Rust 目录。可读取原目录的兼容 CSV 和触发档案，新数据只写 Rust 目录，旧版文件只用于数据导入。实例发现仍使用原应用的 runtime 目录。

## 迁移 6：单后端与升级保护

- **桌面入口**：系统 → 客户端安全显示 `1.0.5 · Rust · 迁移 6`。启动前检查宿主文件标记和相邻运行时，握手要求 `hostProtocol: "PSS_RUST_HOST_M6"`、`settingsGuard: 1` 和配套的工具、日志及二进制能力。缺失、混装或握手不符时保持离线，不启动旧后端。文件标记只防误混装，不代替发行签名。旧文件名 `PowerSupplyStudio.exe` 不是判断 .NET 的依据。
- **升级**：优先读取 Rust 设置。首次读取 .NET 设置时，兼容 `CaptureCondition` 省略的上限、持续时间、启用标志。这些默认值只在导入旧文件时生效，HTTP 校验不变。旧值不合法时按项目记录回退，电压/电流无效的快捷预设保持禁用；有修复的首次导入不在退出时自动落盘。主动保存采集设置、程序、触发或预设会在 Rust 目录建立完整的偏好快照，包含已修复项；之后不再重读旧设置，更不会改写旧文件。加载普通旧序列文件的可选步骤字段与读取旧默认序列一致，缺少输出意味着保持，绝不默认开启。
- **保存**：所有整份配置写入（含刷新率、程序、触发和预设）先在锁内核对读取时的源文件，落盘前再次核对。首次读取失败或源文件无法复核时返回 409 `settings_unreadable`，其他实例修改后返回 409 `settings_changed`，不覆盖冲突文件。在安全退出后核对并备份设置，然后重新打开客户端。设置保存时故障不会触发设备写入重试。如果监控参数已确认改变但之后本地提交失败，返回 409 `refresh_not_saved`，本次会话显示已应用的档位，不声称已保存。随后保存其他项目或退出不会顺带写入此前保存失败的档位。外部编辑器和旧客户端不共享锁，仍不要同时修改设置。
- **仿真与日志**：手动设定、输出、负载、限值和快捷预设的确认日志来自已验证的仿真状态，不打印标识、文件内容或用户输入的名称，不逐采样刷屏。
- **依赖边界**：发行包不部署 CoreCLR/WPF，不启动 .NET 或 Python 子进程；DP200 通信 DLL 仍是独立组件，随附 .NET、HidSharp 等许可，并非供应商库也重写为 Rust。

## 迁移 5：连接响应、按页订阅、长窗口和原生客户端

- **连接与停止扫描**：手动连接和启动自动连接共用一个后台打开槽。等待 SDK 时 `GET /api/v1/state` 仍可返回 `isBusy=true`。只有设备线程成功接管句柄后才确认连接。请求接收端已关闭、超过 18 秒期限或正在停机时丢弃迟到的句柄，不自动重开。按钮传递明确的开始或停止意图；扫描已结束时，迟到的停止操作不会反过来启动新扫描。收到停止请求后不再自动连接；在 USB、BLE 各次 SDK 调用之间检查取消，已打开的扫描句柄仍须关闭。停止请求最多等 6 秒，未确认时保留扫描槽，直到 SDK 结束才允许再次扫描。退出和重启会等待扫描或建链线程真正结束。Electron 收到 `PSS_ELECTRON_FLUSH scan` 或 `connect` 后将强制结束前的宽限延至 25 秒，触发档案收尾独立延至 60 秒。请求强制结束不等于子进程退出，未收到关闭事件前不会启动替代宿主。仅整个应用退出时，强制结束后再等 5 秒仍无确认则告警并结束等待，此时应核对进程和设备面板。宿主意外退出最多连续重启 3 次（0.7、1.5、3 秒）；握手成功后需稳定运行 60 秒才重置预算。此优化不缩短物理建链时间，也没有并行化设备写事务。
- **切页与恢复**：状态、仪表和采集游标与页面生命周期分离。设备、回放文件、自动化、触发和设置按页读取；各流失败独立处理，换页、换会话和回放切换使旧结果失效。本页的草稿、设备和文件选择可以跨会话保留，但须收到当前会话的新结果才重新允许操作；失效目标不会改选列表首项。状态或仪表请求失败时锁定普通操作，保留已知会话的紧急关断入口。回放与实时采集切换时，状态和波形的新一代数据相互核对；不会把上一来源的曲线标成当前实时读数。手动暂停的历史画面仍按用户选择冻结。
- **历史与波形**：大批量原始双精度样本以 512 点页保存，常态小批量共用只追加的缓冲区。暂停快照不会被实时尾页覆盖。Canvas 长窗口按投影列聚合，整块复用 128 点摘要，边界、断点与失效摘要逐点计算；WebGL2 标准通道直接从紧凑页生成上传数据，仍先以双精度减去时间/数值原点。保留 JSON、缺少摘要和非标准通道路径。
- **触发预览**：握手同时声明 `compactWave: 1` 和 `capturePlot: 1` 后，可使用只读私有 `capture-plot`。一行四个 `f64`（UTC 毫秒、V、A、W），每页最多 16384 点；实时页、完整档案和公共 JSON 不裁列。HTTP 样本仍提供完整数据。单次预览不混合格式，失败后不自动重复整批读取。
- **随包客户端**：[rust/cli](../cli/README.md) 实现全部 50 条 API 操作与 `inspect`，与宿主共用拒绝嵌套重复键的 JSON 解析器。公开 API 仍为 1.4.0；契约补记原有的可选统计秒数与已恢复档案的回放来源，未增加回放控制权限。

## 迁移 4：波形与触发档案

- **传输**：启动握手 `compactWave: 1` 表示支持私有只读命令 `wave-block`（最多 8192 点）和 `capture-block`（最多 16384 点）。每条 `PSS_ELECTRON_BLOCK` 控制行后是指定字节数的小端二进制载荷（最大 1 MiB），不能整流按文本或换行分割。非波形工具仍用原来的逐行 JSON。两类命令只读当前缓存；实时环只复制本页及最多 127 个分块前缀，档案用 `Arc` 共享不可变数据，编码和统计在管道线程上执行，不增加 SDK 查询、不改变急停优先级。50 项 HTTP 契约、JSON 字段及每页 2000 点上限不变。
- **样本和统计**：每点 8 个 64 位字：与原界面一致的 UTC 毫秒时间、V/A/W/℃/Wh/Ah 六个 `f64`、精确表示的 `workSeconds × 8 + mode × 2 + outputOn`。档案及触发运算仍保留 100 ns 刻度。实时页还携带按绝对序号每 128 点一组的首尾值、极值、和、平方和、Welford 均值与 M2、极值时间。统计不取绘图降采样结果，窗口两端按实际点数计算。丢失前缀的摘要标记为不可用，前端回到原始样本。
- **续读**：以渲染端实际接纳的 `epoch` 和 `nextCursor` 为准。中途失败可保留成功页，刷新或操作后失效的批次不会跳过样本。数据源切换或确证本机时钟回拨会重建波形基准。真实环覆盖仍按 `lostSamples` 处理。波形不能让过期仪表恢复为可控。
- **恢复和预览**：启动时后台从新旧目录合计最多 64 个最近候选校验，最多保留 32 条、合计 50 万点。先验证再认领 ID，损坏的副本不阻止其他有效副本；有读取或校验错误时仅记录汇总，原始文件不变。实时捕获优先。预览按批读取四列原始绘图数据，不按像素均值替代尖峰或悬停读数。切换记录会放弃上一请求的迟到结果，停止继续翻页。
- **触发**：当批仪表事件与波形按时间归并，仪表事件本身不是采样点。重复、倒退和缺失样本不能伪造正常后窗口；无波形的状态触发到期后也保留部分记录。连续模式保持边沿基线，结束点不重复触发。停止监听、采集暂停、断线、回放切换和退出均保留具体中断原因。
- **保存**：两个后台写入槽，等待队列受保留区限制。自动写失败不重放；用户可检查磁盘后手动重试。若只发布了 CSV，须逐字节符合本次规范输出才补全 JSON，绝不覆盖冲突文件。正常退出先释放设备再排空捕获；仅在收到保存收尾标志时 Electron 将剩余等待上限延至 60 秒。磁盘失败、超时或外部强制结束均不能保证落盘；关闭时收到失败标志会尝试发出系统通知。

## 迁移 3：旧数据与桌面工具

- **快捷预设**：导入旧设置时按字段修复。无效名称换为默认名，保留有效设定；电压或电流缺失、无效时仅回退异常值并禁用该组。请按日志中的组号核对后再启用。此处理不涉及设备 M0–M9。
- **仿真设定记忆**：正常退出时，若手动确认或应用本地预设的仿真电压、电流已变化，且设置读取无误、无待核对的预设修复、源文件也没有变化，会保存到 Rust 本地设置。写入冲突时跳过自动保存。不会把自动化中间值、实机读数、输出开关作为下次仿真的初始状态。
- **自动化 → 读取旧版序列**：仅点击时通过私有命令 `managed-sequence` 读取 `%LOCALAPPDATA%\PowerSupplyStudio\sequence.json`（UTF-8，最多 1 MiB）。支持无版本 `Steps` 和 V2 `Groups`，转换后的草稿最多 64 KiB。只替换编辑器草稿，不保存、不下发、不运行；`--no-hardware` 下不提供此入口。
- **录制与触发**：回放支持 UTF-8、带 BOM 的 UTF-16 LE/BE、列重排和带引号字段。每行最多 64 KiB（不含换行），超长表头拒绝加载；超长或损坏的数据行跳过并计数。触发档案仍严格校验元数据和配套 UTF-8 CSV，兼容 .NET 与旧 Rust 的浮点文本。触发窗口、条件持续时间和变化率计算保留 .NET 时间戳的 100 ns 刻度，不代表硬件采样精度。
- **仿真负载**：恒阻 0.2–100000 Ω；脉冲在 10/4 Ω 间以 2 Hz 循环，阶梯从 2 Ω 到 20 Ω 循环，每 2 秒增 2 Ω。动态负载保留已确认的恒阻值，忽略未应用的输入。录制、自动化运行或故障锁定期间不能更改负载。
- **系统 → 事件日志**：宿主内存保留最近 1000 条，Electron 主进程按游标通过私有 `log-page` 增量读取，每批最多 100 条。可搜索、按级别筛选、分页、导出全部匹配的脱敏 TXT 或清空。HTTP `GET /api/v1/logs` 仍最多 200 条，未增加 HTTP 路由。
- **自动化 → 最近事件**：显示循环位置、定时或长停留步骤的剩余时间。最近 100 条运行事件独立保存，区分保持、仿真和已确认的 SDK 操作，不以日志代替设备回读。快速扫描不会把每个点都写进系统日志。

## 接口与硬件边界

- 复用 [OpenAPI 1.4.0](../../Api/openapi.json) 和本机客户端。HTTP 仅监听随机回环端口；设备命令与诊断进入同一个串行执行队列。紧急关断单独排队，同样要匹配当前会话并核实关断结果。不要记录或复制启动管道中的凭据。
- BLE 与 USB HID 均通过 Windows x64 `AtkDpNative.dll`（ABI 1）访问。不是 .NET 版的 WinRT BLE 路径。不支持原始 GATT/帧浏览与任意写入；蓝牙改名、直接启用设备预设组仅限 USB HID。设备诊断、仿真负载与日志工具在 Electron 中使用，不需 WPF。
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

BLE 仪表的自动、5 Hz、10 Hz 三档均按 200 ms 间隔请求合并查询（最高 5 Hz），波形采样率独立。当前恢复策略见 [sdk/monitor.rs](src/sdk/monitor.rs)：仪表约 2.3 秒未更新后尝试只读回查（超时参数 550 ms，间隔至少 2 秒）；3 秒过期，监控流重启间隔至少 10 秒。无有效数据达到 12 秒且至少 3 次回查失败才因静默判失联。SDK 明确返回 -4 不等待此窗口。失效期间不会把过期状态当成有效遥测，运行计划过期或到期步骤无法安全执行时中止。

读取设备预设时仍串行调用 SDK，但在每组之间处理监控、触发和只读状态请求，避免十组慢响应一起堵住界面。十组核验全部成功才返回一个完整版本。遇到急停、会话切换或需要处理其他设备操作时，可以中止读取，不会自动重复。保存或选择预设仍保持独占事务，写前检查和写后回读不拆开。

如再次掉线，保留「系统」页的启动、告警、恢复或失联日志；「设备诊断」显示最近 SDK 返回码、仪表与波形年龄、异常/丢样数、回查和监控重启次数。不要分享令牌或完整设备标识。

## 构建和离线验证

从仓库根的 x64 MSVC 开发终端执行。需要 Rust（支持 edition 2024 的当前 MSVC 工具链）、Windows SDK、Node.js 及项目 Electron 依赖；独立 Rust 包不需要 .NET、Python 或 PyInstaller。依赖已缓存时可设 `CARGO_NET_OFFLINE=true`。

```powershell
cargo fmt --manifest-path rust/host/Cargo.toml -- --check
cargo fmt --manifest-path rust/cli/Cargo.toml -- --check
cd electron
npm ci  # 首次安装依赖
npm run typecheck
npm test
npm run test:rust         # 单测 + 无硬件子进程的回环 API
npm run test:rust:ble     # MSVC 编译假 SDK，故障注入
npm run test:rust:connect # 手动连接与停止扫描不阻塞状态读取
npm run test:rust:cli     # 隔离的真实 CLI 进程、假 BLE 与 USB SDK
npm run publish:host      # 独立宿主和 CLI，输出到 artifacts/host-*/backend
npm run package:win:dir   # 只生成新目录，不覆盖历史包或桌面快捷方式
npm run package:win       # 另外生成并验证 ZIP 和 NSIS；不执行安装器
```

构建会核对独立后端文件、官方 DLL、许可、CLI 和渲染资源，再用打包后的宿主执行无硬件 API 回归。使用构建输出的完整路径进一步验证：

```powershell
# 当前目录仍为 electron，替换成构建日志中 Verified Rust directory 的路径
$dir = '完整路径\win-unpacked'
$hostExe = Join-Path $dir 'resources\backend\PowerSupplyStudio.exe'
$client = Join-Path $dir 'resources\backend\skills\dp200-studio\bin\dp200.exe'
node tests/rust-instances.check.mjs $dir   # 只读多实例、重启、退出注销
node tests/rust-settings.check.mjs $hostExe # 双实例、旧配置、损坏配置；可追加旧 Rust 宿主 EXE
# 若是完整 package:win 的输出，可单独复查解压内容和 blockmap
node tests/rust-release.check.mjs (Split-Path $dir)
node tests/rust-cli.check.mjs $hostExe $client
node tests/rust-usb.check.mjs $hostExe $client
node tests/rust-navigation.check.mjs $dir
node tests/rust-navigation.check.mjs $dir --switch-stress  # 6 页 × 20 轮，同时注入三次读故障
node tests/rust-navigation.check.mjs $dir --switch-soak    # 6 页 × 600 轮，至少 30 分钟；记录采样、IPC 与工作集
node tests/rust-navigation.check.mjs $dir --quit-opening
node tests/rust-navigation.check.mjs $dir --restart-quit
node tests/rust-navigation.check.mjs $dir --quit-scan
node tests/rust-navigation.check.mjs $dir --restart-scan
node tests/rust-navigation.check.mjs $dir --stop-scan
node tests/rust-ble.check.mjs $hostExe
node tests/rust-ble.check.mjs $hostExe 60000 intermittent
node tests/rust-electron.check.mjs $dir
node tests/rust-electron.check.mjs $dir --restart-budget # 4 次离线子进程退出，最多自动启动 3 次，再手动恢复
node tests/rust-electron.check.mjs $dir --fake-ble-test
node tests/rust-electron.check.mjs $dir --scope-test
node tests/rust-electron.check.mjs $dir --scope-test --allow-gpu
# 暂停时替换整段历史，分别检查两种渲染路径；实际后端以报告中的 renderer 为准
node tests/rust-electron.check.mjs $dir --scope-wrap-test
node tests/rust-electron.check.mjs $dir --scope-wrap-test --allow-gpu
# 在同一源码构建的包中对照两种传输，生成 40 万点回放并逐字段比较
node tests/rust-electron.check.mjs $dir --wave-test 7
# 与迁移 4 的完整目录交替测建链期间的状态请求、档案恢复和真实页面预览
$old = '迁移4完整路径\win-unpacked'
$oldHost = Join-Path $old 'resources\backend\PowerSupplyStudio.exe'
node tests/rust-connect.check.mjs $hostExe $oldHost 7
node tests/rust-archive.bench.mjs $oldHost $hostExe 7
node tests/rust-wave-ui.bench.mjs $old $dir 7 --m5
node tests/rust-electron.check.mjs $dir --reject-host  # 缺失、错版或混装时不派生宿主
node --expose-gc tests/packed-history.bench.mjs 5 bulk
node --expose-gc tests/packed-history.bench.mjs 5 live
node --expose-gc tests/packed-history.bench.mjs 7 webgl  # CPU 缓冲准备；逐字节核对上传，不测 GPU 帧率
```

`--scope-wrap-test` 使用 100 万行合成回放（含 1 行未来占位），暂停在最初 40 万点上，核对六通道末值与游标冻结。其后 599999 点覆盖原窗口，落后游标应只报告一次覆盖缺口，首次读取则从保留区最早一点开始。对剩余 40 万点按 200 页逐点校对 JSON、紧凑数据与已知输入，恢复跟随后确认已切到新的末值。这里的覆盖不是设备丢包。

档案基准在每个新宿主中并发轮询状态和档案列表，使用本次实例独享的两条回环连接，分页核验后关闭；不跨实例复用，不重试失败的请求。不要直接与早期逐请求新建连接的耗时相减。

假 SDK 只放在新的临时目录，配合同一份宿主 EXE 的副本使用。不导入真实设备库，不修改发布目录或用户配置。覆盖单次错误、异常仪表/波形、仅波形、静默后恢复、持续失联、监控停滞与重启失败。长测 `intermittent` 在同一 100 Hz 波形会话中第 3、14、48 秒分别注入 -3、-7、-8；这些是测试输入，不是对历史掉线原因的推断。`--switch-stress` 在隐藏的发行包副本中通过真实页面点击切换，约每 500 ms 一次，在相同的时间点附近注入相同读故障，并核对原会话、连续波形游标、零上报丢样及仅一次连接与收尾。Electron 联调另检查每组预设延迟 350 ms 时的状态响应与新波形、切页、配置读取次数、会话与历史 epoch、过期时禁用普通控制、恢复与最终 -4。以上均不能替代真机 BLE 稳定性验证。

## License and third-party scope

Original project content is licensed under [Apache-2.0](../../LICENSE). See [NOTICE](../../NOTICE), [third-party notices](../../THIRD_PARTY_NOTICES.md) and the [open-source checklist](../../OPEN_SOURCE_CHECKLIST.md). This does not relicense the DP200 SDK or other dependencies. SDK redistribution rights remain unverified; existing release packages were not rebuilt by this documentation change.
