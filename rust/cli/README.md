# DP200 本机客户端（Windows x64）

迁移 5 的 Rust 包使用此原生 `dp200.exe`。它是 Power Supply Studio 随包的本机 API 命令行工具，不是设备驱动，也不启动或扫描设备。默认 .NET 10 构建仍使用 [Python 后备实现](../../.agents/skills/dp200-studio/scripts/dp200.py)。请使用当前安装中已经配套的程序，不替换运行中客户端的文件。

## 接入与行为

1. 从可信应用的「系统 → Agent 接入」定位本次实例和随包目录，先读同一目录的 [指南](../../.agents/skills/dp200-studio/references/guide.md)。只在本机交互终端隐藏输入认证信息，或由可信秘密管理器给当前进程注入；不通过命令行、脚本、日志、粘贴到聊天或明文管道传递。客户端不读取剪贴板。
2. 在其 `skills\dp200-studio` 目录内先只读运行 `& .\bin\dp200.exe --instance <本次实例ID> inspect`。该组合命令校验契约再读状态，不算额外的 API 路由。`outputOn: null` 表示未知。`--help` 列出所有命令，`<子命令> --help` 查看参数。
3. 仅使用规范注册的同一安装实例，核对进程创建时间、可执行文件路径、回环监听者及实际连接的服务端归属。多开必须明确选择，旧实例失效不换目标。仅使用 IPv4 回环，无重定向、代理或端口扫描。
4. [OpenAPI 1.4.0](../../Api/openapi.json) 的 50 个操作各有一个固定命令。只读为默认值，变更操作须有用户明确意图并在子命令前加 `--write`；参数预览不是试运行。客户端按命令检查会话、版本、来源和操作条件；一次调用至多发出一条写请求。收到不确定结果时停止，单独只读核实，不自行再次发送。设备设置等读取会产生新的资源版本，不要在确认写入前自动替换用户核对的版本。

命令结果写入标准输出（UTF-8 JSON）；变更时先输出一份独立预览文档，只有检查通过才发布确认结果。不能只看第一份 JSON。退出码：0 通过，2 参数、实例或预检问题，3 HTTP/契约问题，4 传输/输出错误，5 确认或回读不符。非零不代表实机未执行。

## 构建与离线验证

使用支持 Rust 2024 的 MSVC x64 工具链、Windows SDK 和已安装依赖的 Electron 工程。仓库根目录：

```powershell
cargo fmt --manifest-path rust/cli/Cargo.toml -- --check
cargo test --locked --manifest-path rust/cli/Cargo.toml
cargo run --locked --manifest-path rust/cli/Cargo.toml -- --self-test
npm --prefix electron run test:rust:cli
npm --prefix electron run package:win:rust
```

- `--self-test` 使用内嵌 OpenAPI 和内存模拟传输，逐命令核对解析、请求顺序、载荷、写门禁、错误、脱敏、回读与禁止重试。不读取运行实例或认证信息，不连接网络。
- `test:rust:cli` 在全新临时目录使用子进程副本和独立登记目录。覆盖仿真、录制、触发、自动化、回放及新编译的 BLE / USB SDK 测试替身。USB 测试核对设备调用顺序，包含拒绝和 ACK 后读回不符。不是实机测试。
- `package:win:rust` 以 `--locked` 和静态 CRT 构建两个 Rust 程序，校验最终目录、契约、自检和宿主联调。不会调用 Python 或 PyInstaller。

使用打包日志中的完整目录再次验证，以下脚本均只对临时副本操作：

```powershell
$dir = '新包完整路径\win-unpacked'
$backend = Join-Path $dir 'resources\backend\PowerSupplyStudio.exe'
$client = Join-Path $dir 'resources\backend\skills\dp200-studio\bin\dp200.exe'
node electron/tests/rust-cli.check.mjs $backend $client
node electron/tests/rust-usb.check.mjs $backend $client
node electron/tests/rust-cli-compat.check.mjs $dir $client
node electron/tests/rust-cli-compat.check.mjs $dir $client --simulation-stress
$managed = '.NET 10 完整路径\win-unpacked'
node electron/tests/rust-cli-compat.check.mjs $managed $client
node electron/tests/rust-cli-compat.check.mjs $managed $client --simulation-stress
$pythonClient = Join-Path $managed 'resources\backend\skills\dp200-studio\bin\dp200.exe'
node electron/tests/rust-cli-compat.check.mjs $managed $pythonClient --simulation-stress
$previous = '迁移4完整路径\win-unpacked\resources\backend\skills\dp200-studio\bin\dp200.exe'
node electron/tests/rust-cli.bench.mjs $backend $previous $client 9
```

`--simulation-stress` 只针对临时副本中的内置仿真会话。它连续交替开关 400 次，每次均由客户端独立读回，不自动重试。旧版 .NET 后端可能在显示刷新前读到上一帧的开关值；本版在实时仿真时改读会话的同步状态，硬件和回放的确认规则不变。

性能对照在两份相同的离线宿主上交替启动旧、新 CLI 进程，分别计时帮助、契约加状态、单次状态读取。包含进程创建和正式实例核验，不代表常驻 API 的请求吞吐或物理通信速度。
