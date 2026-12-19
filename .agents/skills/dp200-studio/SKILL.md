---
name: dp200-studio
description: Inspect and operate the local Power Supply Studio DP200 API. Use whenever the user asks about DP200/PowerSupplyStudio status, BLE scan or monitoring, telemetry/scope, DP200 hardware settings, protection thresholds (OVP/OCP/OPP/OTP), display, buzzer, recording, simulation, output/setpoint control, or telemetry-trigger capture. Trigger actions observe data only and never send device commands. The bundled client is read-only by default; real output changes require explicit --write and a fresh session check.
---

# DP200 Studio 本机 API

使用本 Skill 访问当前 Windows 用户运行的 Power Supply Studio 本机 API。先通过 API 读状态；不要假定 API 编译成功、应用正在运行、设备已连接或读数已可用。源码路径是独立的 `D:\BDdwon\1.0.5\PowerSupplyStudio`；本 Skill 的接口基准为同应用内嵌的 `Api\openapi.json`，而非已弃用的 `skills/powersupplystudio-local-api`。功能路径和业务条件已对照 `Api\ApiHost.cs`、`Api\MainViewModelApiBackend.cs`、`ViewModels\MainViewModel.Api.cs`。

## 何时使用 / 边界

- 观察会话状态、实时遥测/波形样本、设置/预设、自动化状态、BLE 扫描快照、脱敏日志与触发捕获；控制仅限 API 已提供的扫描、仿真、输出/设定值、录制、设置和触发捕获操作。
- API 基址为应用 System 页所示的实际 `http://127.0.0.1:<动态端口>`；所有应用 API 的路径均以 `/api/v1` 开头（契约根路径例外 `/openapi.json`），契约版本 `1.2.0`、OpenAPI `3.1.0`，共 33 项操作（含 8 项 trigger 路由）。端口是运行时分配值，不能采用文档 server 默认值替代实际值。
- 服务只监听 IPv4 loopback。客户端必须固定到 `http://127.0.0.1:<port>`，拒绝其他 scheme、主机名/IP、路径前缀、代理和重定向；不得把 token 或请求转发到其他地址。
- token 每个进程随机生成，只能由应用“系统”页的“复制本机 API 令牌”按钮复制到剪贴板。客户端未配置 `DP200_API_TOKEN` 时会显示隐藏输入提示，输入不回显；也可通过可信本机 secret manager 安全注入该环境变量。不要把 token 放在命令行参数、URL、脚本、日志、提交、对话输出或 shell 命令示例中。token 是本进程的不透明 Bearer 凭据，应用退出后失效；不自动探测、提取或回显 token。
- `ApiHost.cs` 对远程、错误 Host、缺失/错误 Bearer、Cookie、跨站写入、非 JSON 写入、超大请求、重复幂等键、并发过载实施拒绝；客户端不绕过这些保护。每个写请求要新建 16–128 字符 `Idempotency-Key`，重复/不确定写操作先读状态，**不得自动重放**。
- 写请求的 body 必须是 JSON 对象，且契约声明的必填属性必须全部出现且非 null；缺字段返回 422 `invalid_request`，**不会**按 0 / false 默认值下发。无参数写路由只接受空对象 `{}`，多出属性同样 422。字段类型不符（应为数字/布尔/字符串/整数）也是 422。已知长度或分块（未知长度）body 超过 64 KiB 都返回 413 `body_too_large`。
- 返回 504 `operation_unknown`、网络超时/中断、或响应并非 `outcome: confirmed` 时，设备状态可能未知：停止后续写入，重新 GET 状态/设置并报告未确认；不生成新键自动再次下发。

## 服务与凭据检查

1. 在 Power Supply Studio “系统”页查看状态与真实监听 URL；若没运行/报错，先打开应用或处理页面所示错误。不可猜测端口。
2. 仅在信任本机调用进程时点击“复制本机 API 令牌”，按钮一次点击即复制纯令牌（不含 Bearer 前缀），页面仅显示成功/失败提示；API 未启动、正在停止或已停止时不可复制。在不记录内容的情况下将令牌置入仅当前调用进程继承的 `DP200_API_TOKEN`，使用完清空剪贴板。不得将令牌保存到 skill 目录或粘贴入 shell 命令。
3. 只读检查：`python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> state`。客户端没有安全注入的 `DP200_API_TOKEN` 时会以隐藏提示读取令牌；不要使用命令行令牌参数。
4. 预期版本端点 `GET /openapi.json`（不是 `/api/v1/openapi.json`）。查看 `info.version` 与 `openapi`，再读 `state` 确认 `sourceKind`、`sessionId`、`isConnected`、`isSimulated`、`isReplaying`、`canControl`、`hasTelemetry`、`controlSurface`、`fault` 与 `outputOn`。

示例的 `<页面端口>`、`<当前会话ID>` 是说明性占位文本，不是可直接复制的认证凭据。客户端提示会隐藏输入，不回显 token：

```powershell
$base = 'http://127.0.0.1:<页面端口>'
python .\scripts\dp200.py --base-url $base state
python .\scripts\dp200.py --base-url $base samples --limit 200
```

## 安全使用 bundled client

标准库客户端 `scripts/dp200.py` 可作为直接运行示例。它没有依赖项；从本 Skill 根目录运行。只读默认；任何变更动作必须显式加 `--write`，并在请求前输出“写入动作及非秘密参数”供调用者核对。token 永不输出。Mutating methods use unique `Idempotency-Key`; client timeout/non-2xx uses nonzero exit, no retry. Client does not use environment proxy settings and disallows redirects.

```powershell
python .\scripts\dp200.py --base-url $base state
python .\scripts\dp200.py --base-url $base samples --cursor 0 --limit 200
python .\scripts\dp200.py --base-url $base --write simulate-start
```

等效 curl（PowerShell 的 curl 是别名时请用 `curl.exe`）。为免凭据写入命令历史/进程参数，先从受信任秘密管理器在当前 shell 环境设置 `DP200_API_TOKEN`；不要在 curl 命令里硬编码值。curl 写入不跟随重定向，设置 `--noproxy 127.0.0.1`，并为每个写请求提供唯一 `Idempotency-Key`：

```sh
curl --noproxy 127.0.0.1 --max-time 20 --fail-with-body \
  -H "Authorization: Bearer ${DP200_API_TOKEN:?set in process environment}" \
  -H 'Accept: application/json' \
  http://127.0.0.1:<页面端口>/api/v1/state
```

curl 样例只读。控制写入优先使用客户端：它约束 loopback、不使用代理、打印动作提示并处理退出码；若使用 curl 手工写入，必须先新 GET 当前状态及必要读数、人工核实 `sessionId` 与目标参数、加 `Content-Type: application/json`、新幂等键且禁止自动重试。curl 不会验证应用业务 `outcome` 或 ACK/回读确认，调用后必须 GET 状态再判定。不要在这里构造/复制真实令牌。

## 功能组与接口契约

所有请求需 `Authorization: Bearer <token>`。所有写请求还需 `Content-Type: application/json`、新建且唯一的 16–128 字符 `Idempotency-Key` (ASCII 字母数字、`.`、`_`、`-`)；重复键与同键异请求均为 409，键在操作完成/失败后也不会释放或重放。遇到 504/未知结果不要再次生成新键重试，先读设备状态。API 不接收 Cookie/query-token，不支持 CORS。下列成功响应为 JSON。`Operation` 是 `{operationId: UUID, sessionId: string, outcome: "confirmed", state: State}`；不要仅凭 HTTP 200 之外的回执推断设备动作成功。

### 观察：状态、遥测、示波器

| 方法与路径 | 请求 | 成功响应要点 |
|---|---|---|
| `GET /api/v1/state` | 无 | `sessionId` (无会话时是字符串 sentinel `"none"`), `sourceKind` (`none/hardware/simulation/replay`), `controlSurface` (`none/simulation-generic/dp200-dedicated-edit`), `isConnected`, `isSimulated`, `isReplaying`, `canControl`, `hasTelemetry`, `isScanning`, `isBusy`, `isRecording`, `isAutomationRunning`, `model`, `transport`, `maskedSerial`, `fault`, `outputOn`, `voltageSetpoint`, `currentSetpoint`, `limits`, `sampleRateHz`, `automationStatus`, `automationProgress`。无会话时 limits=null；hardware/replay 也返回 limits=null，硬件阈值通过独立 DP200 设备设置/预设组事务读取；仅仿真返回实际模型阈值。 |
| `GET /api/v1/telemetry/latest` | 无 | `{sourceKind, sample}`；无有效样本时 `sample: null`。 |
| `GET /api/v1/telemetry/samples?cursor=0&limit=200&epoch=<GUID>` | cursor ≥ 0，limit 1–2000 (默认 200)，epoch 可省略；epoch 必须 GUID | `{sourceKind, epoch, requestedCursor, nextCursor, oldestCursor, lostSamples, samples[]}`。按 `nextCursor` 翻页并传原 epoch；epoch 变更时重置游标/重新读取；检查 `lostSamples` 并报告数据缺口。 |
| `GET /api/v1/settings` | 无 | `{voltageSetpoint,currentSetpoint,meterIndex,waveIndex,presets[]}`；每个预设 `{index,name,voltage,current,enabled}`，共十项。 |
| `GET /api/v1/automation` | 无 | `isRunning, progress, status, currentStep, events[]`；事件有界、最多最近 100 项。仅观察状态，不提供 API 启停序列。 |
| `GET /api/v1/ble/devices` | 无 | `[{address,name,rssi,lastSeenUtc}]` 当前扫描快照；BLE 地址属于设备信息，切勿传播或放入日志。扫描不会 API 自动连接。 |
| `GET /api/v1/logs?limit=100` | limit 1–200 (默认 100) | 脱敏日志数组 `{timestamp,level,message}`；Windows/POSIX 路径命中后会将路径所在余行整体替换为 `[path]`，含分隔符 MAC 与 12 位 compact BLE 地址替换为 `[address]`，消息最长 512 字符。 |

`GET /api/v1/state` 当前无会话时返回 `sessionId: "none"`（不是 null）；该 sentinel 仅表示无会话，不能用于会话保护的写 API。调用写操作前必须以刚读到的真实活动 session ID 为准。硬件遥测中的 `voltageSetpoint/currentSetpoint` 来自 DP200 设备读回；硬件 `limits` 为 null，不能据此推断保护关闭。样本包含 `timestamp,voltage,current,power,temperature,energyWh,capacityAh,outputOn,mode`；latest 的 `sample` 还可为空。

推荐采集：GET state 确认 `hasTelemetry=true`、来源不为 replay；GET latest 检查样本；按 samples 首次不传 epoch/cursor (或 cursor 0)，之后持续传响应的 `epoch` 与 `nextCursor`。样本来自实际采集或明确标记的 simulation，不可将仿真读数写成实机测量。limit 大小按所需选择，绝不超过 2000。

`GET /api/v1/telemetry/samples` 对 cursor/limit 越界和 epoch 格式错误返回 422 `invalid_request`；不同/缺失 epoch 从当前 `oldestCursor` 开始，不返回 409。当前 epoch 内的已覆盖数据通过 `lostSamples` 表示，`requestedCursor` 会夹到当前已写索引；`nextCursor` 用于下一页。契约和此行为相符。

### 智能触发捕获（观察遥测，不控制设备）

触发捕获仅依据当前 live hardware/simulation 遥测形成样本窗口。**读取/配置规则/布防/解除布防/保存捕获都不发送设备命令，不切换输出或设定值；配置和启停仅影响本机监听与应用状态。** 不可对回放会话布防；arm/disarm 写调用不要求 `canControl`，但要求当前有效、非回放实时会话和正确的 `expectedSessionId`。操作前读 `/api/v1/state`；自动化运行不阻止触发观察动作。

| 方法与路径 | 请求 | 成功响应/约束 |
|---|---|---|
| `GET /api/v1/trigger/config` | 无 query | 返回完整 `CaptureRuleSet`。 |
| `PUT /api/v1/trigger/config` | 直接传整个 `CaptureRuleSet` JSON（不包装）；必填所有字段 | 返回 `Operation` 且 `outcome: confirmed`；配置持久化到应用本机设置；监听/捕获中不可更改。独立幂等键。 |
| `GET /api/v1/trigger/status` | 无 query | `{isArmed,isCapturing,progress,status,activeCaptureId,canArm,saveError}`。 |
| `POST /api/v1/trigger/arm`、`POST /api/v1/trigger/disarm` | `{expectedSessionId}` | 返回 `Operation` 且 `outcome: confirmed`；当前非回放实时会话，允许自动化，不检查 `canControl`。各自使用独立幂等键。 |
| `GET /api/v1/trigger/captures` | 无 query | 捕获元数据数组，最新在前；字段为 `{id,sessionId,sourceKind,reason,triggeredAt,completedAt,triggerIndex,preTriggerComplete,postTriggerComplete,isComplete,incompleteReason,csvFileName,sampleCount,configuration}`。最多保留近期 32 条，内存样本总上限 500000。 |
| `GET /api/v1/trigger/samples?captureId=<GUID>&cursor=0&limit=200` | 只接受 `captureId`、`cursor`、`limit`；cursor 0..total，limit 1..2000 | `{captureId,nextCursor,total,samples}`；样本字段 `timestamp,voltage,current,power,temperature,energyWh,capacityAh,outputOn,mode`。以 `nextCursor` 请求下一页。 |
| `POST /api/v1/trigger/save` | `{captureId}` | 返回 `Operation` 且 `outcome: confirmed`；仅保存至固定 `%LOCALAPPDATA%\\PowerSupplyStudio\\captures`，不接受路径。独立幂等键。 |

`CaptureRuleSet` 字段必须完整提供：`matchMode` (`All` / `Any`)、`conditions` (1..8，至少启用一项)、`preTriggerSeconds` (0..300)、`postTriggerSeconds` (0..120)、`singleShot`、`autoSave`。每项 `CaptureCondition` 也必须包括全部六个字段：`signal`、`comparison`、`threshold`、`upperThreshold`、`durationMilliseconds` (0..600000)、`enabled`。枚举区分大小写且必须使用 PascalCase 字符串：signal=`Voltage|Current|Power|CurrentSlewRate|Temperature|Protection|OperatingMode|Output|ConnectionLoss|SampleGap`；comparison=`GreaterThan|GreaterThanOrEqual|LessThan|LessThanOrEqual|Equal|NotEqual|InsideRange|OutsideRange|RisingEdge|FallingEdge|Changed`。阈值必须有限，除 `CurrentSlewRate` (-10000..10000) 外均为 0 到对应最大值：Voltage 30、Current 10、Power 300、Temperature 200、Protection 6、OperatingMode 3、Output/ConnectionLoss 1、SampleGap 60000。区间比较要求 `upperThreshold > threshold`，边沿/变化比较时 duration 必须为 0；`ConnectionLoss` 是瞬时断连事件，`durationMilliseconds` 必须为 0。`ConnectionLoss` / `SampleGap` 不支持 `Equal`、`NotEqual` 或区间比较。新增规则约束以源模型更新为准，不能推断其他枚举或字段。

每个 trigger 写操作均有自己新的幂等键；发生超时、409、非 `outcome: confirmed` 或响应字段不符时，不自动重试。典型冲突为 409 `trigger_armed`、`trigger_not_armed`、`no_live_telemetry`、`capture_not_found`、`save_failed`、`stale_session`、`busy`；参数/额外 query 错误为 422 `invalid_request`。`trigger-config-update` 客户端会先检查 trigger status， armed/capturing 时不发 PUT；arm/disarm 会先读当前 state 并核对 session、live source、有效遥测与非回放，不会检查 `canControl`。

### 会话：扫描 / 仿真 / 当前不支持的连接断开

| 方法与路径 | 请求 | 结果/约束 |
|---|---|---|
| `POST /api/v1/ble/scan/start` | `{}` | 启动 API 专用 scan-only 扫描，不触发唯一设备自动连接。 |
| `POST /api/v1/ble/scan/stop` | `{}` | 停止扫描。 |
| `POST /api/v1/simulation/start` | `{}` | 启动内置仿真，不接受客户端路径/设备地址；若已有连接会返回 `session_exists` 冲突。 |

**API 未提供 BLE 地址连接、DP200 monitor start/stop、断开会话接口。** 用应用 UI：Device 页开始扫描，选中 DP200 并点击“连接并采集 DP200”/连接监控；可在 UI 停止采集或断开。API 的 BLE scan/start 只扫描，不连接。UI 上 DP200 可进入专用 `dp200-dedicated-edit` 控制面，但 API 仍报告 `canControl=false`（BLE `CanControl` 固定 false）；这不是缺陷，不可用通用控制能力替代专用输出/设定值 endpoint。仿真 API 启动同样不能替代先在 UI 断开现有会话。

### 输出与设定值（有真实负载供电效果）

**自动化期间禁止手动切换输出或修改设定值**（`isAutomationRunning=true`，409 `busy`）。下文 DP200 专属设置与预设组的例外不适用于这两个控制接口。

**安全条件：** 写入会改变实际 DP200 输出或设定，可能影响所接负载。仅经用户明确授权的目标操作可写。操作前先 GET `/state` 与 `/settings`（实机设定有时以 latest telemetry 中 `sample` 表示），确认 `sourceKind=hardware`、`isConnected=true`、`isReplaying=false`、有有效遥测、`sessionId` 为当前值且未变化、无锁存 fault；输出动作还须 `controlSurface=dp200-dedicated-edit` 且设备 API 已处于 DP200 测量通道就绪状态。不满足就停下，不自动连接/解锁。用户确认目标、先按设备铭牌/负载/当前保护条件核算，勿臆测“合理小幅”。

- `PUT /api/v1/control/output` body `{ "expectedSessionId": "<state.sessionId>", "enabled": true|false }`。成功 `Operation` 表示请求输出开关确认，后端 DP200 要求当前专用通道 `IsMeasuring && CanEditOutput`；输出写入的读回核对当前实际输出匹配。设备故障保护下只能请求关断，绝不能开输出。
- `PUT /api/v1/control/setpoints` body `{ "expectedSessionId": "<state.sessionId>", "voltage": <V>, "current": <A> }`，三个属性都必须显式给出（缺一个即 422，不会按 0 下发）。需有限值、最多三位小数，电压 0–30 V、电流 0–10 A。实机额外要求电压不超过设备实时 MaxMillivolts，若输出开着则 `voltage × current ≤ 200 W`。后端先检查新鲜基线和保护状态，DP200 通过唯一串行专用事务发出指令、`AckStatus==0` 后再读回两设定；禁止 ClearCapacity 位，并且不自动重试。输出开启时任何保护码禁止写；保护中仅允许关闭输出。
- 两个实机 API 动作返回成功前均要经过专用 ACK/readback 后端逻辑；`Operation.state` 是确认后状态。仍应随后 GET state/latest/settings 做独立核对。如果 HTTP 超时、非 200、非 `outcome="confirmed"`、状态/设定不符或回读不完整，必须报告“未确认/状态未知”、不要宣称成功或重发；按设备面板确认当前状态。
- `PUT /api/v1/control/limits` `{expectedSessionId,ovp,ocp,opp}` 的 OVP/OCP/OPP 必须正数，只支持 simulation，不是实机保护限值设置。
- `POST /api/v1/control/fault/clear` `{expectedSessionId}` 仅支持仿真。确认清除后输出仍然关闭；不暴露实机故障复位。

客户端先用 `--write` 才开放以上写动作，并在调用前打印参数预览。例子仅说明请求类型，不构成建议目标：

```powershell
# 先读 sessionId 和现有状态，人工核验后再执行；输出设定会改变实机负载。
python .\scripts\dp200.py --base-url $base --write setpoints --session '<当前会话ID>' --voltage 5 --current 0.5
```

setpoints 示例值不得误当成普适目标；正式调用前应由用户确认。**客户端仅执行经调用明确指出的动作；不主动补发用户没要求的输出开关。**

### DP200 设备设置与预设组（契约 1.1.0）

先 GET `/openapi.json` 确认以下操作存在，再读 `/api/v1/state`。仅限已连接、正在采集且有有效遥测的 DP200 硬件专用通道，非回放、非仿真。这里的设备预设不是应用 `/settings` 本地预设；`/control/limits` 仍是仿真专用。以下说明依据源码与离线测试，不代表实机或当前运行版本已验证。

| 路径 | GET（唯一查询参数 `expectedSessionId`） | PUT（只收 JSON，不带查询参数） |
|---|---|---|
| `/api/v1/dp200/settings` | `{sessionId,revision,settings}`：实读系统参数 | `{expectedSessionId,expectedRevision,patch}`；只修改下列系统参数 |
| `/api/v1/dp200/presets` | `{sessionId,revision,activeIndex,groups}`：实读十组，每组 `{index,setMillivolts,setMilliamps,ovpMillivolts,ocpMilliamps}` | `{expectedSessionId,expectedRevision,index,patch}`；`index` 整数 0..9（M0..M9），仅改这一组，不选择或应用组。`activeIndex` 为活动组号，设备未指明时为 null |

**自动化与事务：** 上述两个资源的 GET、PUT 均可在 `isAutomationRunning=true` 时请求。设备访问与自动化按单笔事务串行，不独占整段自动化；紧急关断或实际事务忙仍可能拒绝请求。不要把自动化运行等同于 `isBusy=true`，也不要假定 GET 与 PUT 之间设备状态不变。

**UI 与快照：** 设置页首次显示且已有有效采集后，UI 自动只读一次设置和预设组。编辑草稿、切组和读回均不下发写命令。API GET 实读设备，不填充或覆盖 UI 草稿。同一会话内，API 读到相同配置时 UI 快照仍可用；UI 读到相同配置时 API `revision` 也仍有效。

`expectedSessionId` 必须是刚读到的活动 `state.sessionId`；`expectedRevision` 使用同会话、同资源最新 API GET 的 `revision`（均为 32 位十六进制字符串）。每次新 API GET 都替换该资源的旧 API `revision`，即使值相同。写尝试消耗一次性版本，即使超时或未确认也不得复用；配置值或会话变化同样使旧基线失效。不得在 PUT 前自动刷新并替换已核对的版本。

`patch` 只能含用户明确要求的字段，至少一项且须有变化；禁止 null、重复、附加字段、字符串数字和小数。除反接、开机自动输出、面板锁为 JSON 布尔，其余均为整数：

- `settings`：`overpowerDeciwatts` 100..2150（0.1 W/单位，10.0..215.0 W），`overheatCelsius` 50..80 ℃，`reverseProtectionEnabled` true/false；`backlightLevel` 2..20（每档 5%，非 UI 索引），`screenOffLevel` 0..6 依次不暗屏/30/60/300/600/1800/3600 秒，`volumeLevel` 0..3 关/低/中/高。
- `autoOutputEnabled`（开机自动输出）和 `panelLocked`（面板锁）各自只允许单字段独立请求，均需已关输出、无故障。开机设置不是即时开关，但**下次上电可能直接给负载供电**；实机操作必须另获用户对该项的明确授权，绝不根据一般设置请求推断。锁面板可能影响现场操作，也需明确指定。
- `presets`：`setMillivolts` 0..30000 mV、`setMilliamps` 0..10000 mA 仅可改已知非活动组（`activeIndex` 为 null 或等于 `index` 时禁止改 V/I，409 `preset_not_inactive`）。`ovpMillivolts` 新设 0..30000 mV，回读允许至 30500 mV（修改其他项时省略该字段，原值保留）、`ocpMilliamps` 0..10000 mA；无独立开关，**不可把 0 当成关闭保护**。禁止写未证实字段、即时输出、原始标志位或任意帧。

写入需要明确授权、无故障且事务通道可用；修改任何预设组、开机配置、面板锁或保护字段（包括反接）时要求输出已经关闭。仅亮度、暗屏、音量可在输出开启时单独调整。绝不自动关输出或清容量。后端复读完整基线与仪表，单次下发，设备 ACK 成功、整份设置和仪表复核匹配后才返回 `Operation` 加 `settings` 或 `activeIndex` 和 `groups` 并同步 UI。客户端另做一次同资源 GET 核对，不重试。409 `stale_session` / `stale_revision` / `not_controllable` / `output_active` / `fault_latched` / `busy` / `operation_unconfirmed`、422 `invalid_request`、504 或读回不符均须停止；不使用新键盲目重发。

```powershell
python .\scripts\dp200.py --base-url $base dp200-settings --session '<当前会话ID>'
python .\scripts\dp200.py --base-url $base dp200-presets --session '<当前会话ID>'
# 以下仅为参数形式；须有用户明确指定的目标，禁止直接照抄下发
python .\scripts\dp200.py --base-url $base --write dp200-settings-update --session '<当前会话ID>' --revision '<设置revision>' --volume-level '<目标档位>'
python .\scripts\dp200.py --base-url $base --write dp200-preset-update --session '<当前会话ID>' --revision '<组revision>' --index '<组号>' --ovp-millivolts '<毫伏>'
```

系统参数其他开关：`--overpower-deciwatts`、`--overheat-celsius`、`--reverse-protection-enabled true|false`、`--backlight-level`、`--screen-off-level`。`--auto-output-enabled true|false` 与 `--panel-locked true|false` 必须各自独立调用。预设组另支持 `--ocp-milliamps`、`--set-millivolts`、`--set-milliamps`。不要依据本地预设、旧版本或仿真读数拼装实机写入。

### 录制、示波器刷新率、预设与保存

| 方法与路径 | 请求 | 成功/限制 |
|---|---|---|
| `POST /api/v1/recording/start` | `{expectedSessionId}` | 要求当前有效 live simulation/hardware telemetry，不能回放；固定应用默认目录，不接受客户端路径。 |
| `POST /api/v1/recording/stop` | `{expectedSessionId}` | 必须正在录制；刷新并停止。 |
| `PUT /api/v1/settings/refresh` | `{meterIndex,waveIndex}`，二者都须 0,1,2 | 返回更新保存后的 settings。两索引的标签：仪表 `0=随波形, 1=5 Hz, 2=10 Hz`；波形 `0=10 Hz, 1=50 Hz, 2=100 Hz`。UI 将 MeterIndex 转成内部间隔 `{0:0,1:200,2:100}` ms、WaveIndex 转成 Hz `{0:10,1:50,2:100}`；simulation 不模拟蓝牙采样调度。 |
| `PUT /api/v1/settings/presets/{index}` | `index=0..9`，body `{name,voltage,current,enabled}`；name 非空且最长 64 字符；值 voltage 0..30 / current 0..10 | 保存预设并返回 settings；预设范围在此 endpoint 受限。 |
| `POST /api/v1/settings/presets/{index}/apply` | index 0..9, body `{expectedSessionId}` | **只允许仿真**且目标 preset enabled；预设应用设置 simulation 设定值。 |
| `POST /api/v1/settings/save` | `{}` | 保存当前应用设置到应用自己的固定目录，不接收路径。 |

刷新率/预设修改与 save 都是持久化本机设置的写操作，先确认用户要求；不触发 BLE 任意读写。录制只可开始于有 live telemetry 的当前会话。示波器绘图通道/暂停/游标/缩放/可见性仍是 UI 本地状态，无对应 API endpoint。

触发命令均从 Skill 根目录运行；只读命令不加 `--write`，所有四项写操作都必须有全局 `--write`。`trigger-config-update` 的完整 CaptureRuleSet JSON 是直接作为参数传入，不要在 `--rules-json` 外再加包装对象。以下为调用格式示例，不应复制敏感信息或用于运行真实 API 的离线测试：

```powershell
python .\scripts\dp200.py --base-url $base trigger-config
python .\scripts\dp200.py --base-url $base trigger-status
python .\scripts\dp200.py --base-url $base trigger-captures
python .\scripts\dp200.py --base-url $base trigger-samples --capture-id '<捕获GUID>' --cursor 0 --limit 200
python .\scripts\dp200.py --base-url $base --write trigger-config-update --rules-json '<完整CaptureRuleSet JSON>'
python .\scripts\dp200.py --base-url $base --write trigger-arm --session '<当前会话ID>'
python .\scripts\dp200.py --base-url $base --write trigger-disarm --session '<当前会话ID>'
python .\scripts\dp200.py --base-url $base --write trigger-save --capture-id '<捕获GUID>'
```

`--rules-json` 应包含全部 camelCase 字段和 PascalCase 枚举值；CLI 拒绝额外/缺失字段、重复 JSON 属性、非法边界或枚举。四项写入每项生成独立幂等键，客户端会显示非秘密参数预览，不会自动重试；save 不接受任何目录参数。

## 示例调用（随复制目录）

脚本支持所有契约中的实现动作；只读子命令无需 `--write`。变更子命令 (`dp200-settings-update`,`dp200-preset-update`,`trigger-config-update`,`trigger-arm`,`trigger-disarm`,`trigger-save`,`scan-start`,`scan-stop`,`simulate-start`,`output`,`setpoints`,`limits`,`fault-clear`,`record-start`,`record-stop`,`refresh`,`preset-update`,`preset-apply`,`settings-save`) 必须在全局选项后指定 `--write`。需先在本机确认操作影响；不重复执行已用过的幂等键操作。客户端不处理设备发现连接/断开，因 API 不提供接口。

```sh
python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> state
python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> samples --limit 200
python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> settings
python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> --write scan-start
python scripts/dp200.py --base-url http://127.0.0.1:<页面端口> --write record-start --session '<当前会话ID>'
```

上面的示例端口仅展示命令形式，实际端口必须替换为 System 页当前 URL；scan/record 示例虽然写出形式有效，但会改变状态，只有用户明确要求时执行。PowerShell 等效只读 GET 示例及 curl 已见“服务与凭据检查”；写操作不用 curl 示例，以避免复制产生错误 session/key。

## 错误与退出码

API 错误 JSON 为 `{code,message,requestId}`；不要输出 Bearer header/token。通用真实服务错误包括：

- `401 unauthorized`；403 `loopback_only`、`invalid_host`、`cookie_auth_forbidden`、`cross_site_forbidden`；405 `method_not_allowed`；415 `json_required`；413 `body_too_large`。
- 400 `idempotency_key_required`、`invalid_json`、`invalid_request`；409 `duplicate_operation`、`idempotency_conflict`、`busy` 或业务会话/确认冲突；429 `idempotency_capacity`、`too_many_requests`；503 `stopping`、`unavailable`；504 `operation_unknown`；500 `internal_error`。
- 业务错误 `invalid_request` (422)、`session_exists`、`no_device`、`stale_session`、`replay_read_only`、`not_controllable`、`fault_latched`、`busy`、`operation_unconfirmed`、`no_telemetry`、`no_live_telemetry`、`already_recording`、`not_recording`、`preset_disabled` (HTTP 409/422 按具体路由定义)。运行时只把已确认的操作返回 `outcome: confirmed`；UI/API 调度冲突 `OperationBusyException` 和 AutomationEngine 的手动写门冲突均转换为 409 `busy`。未知异常才归为 500。
- 客户端退出码：0 表示请求成功且 JSON 成功；非零为本地输入/安全校验、HTTP/API 错误或超时。写请求超时的返回码不等于设备失败，必须单独核对当前状态。
- 客户端采用 20 秒超时（API 单请求上限 15 秒）；`--self-test` 为离线测试，全通过退出 0、失败退出非零。

按路由可遇到的业务错误（middleware 的认证/请求格式/并发错误仍可能叠加）：

| 路由 | 源码已定义的典型业务失败 |
|---|---|
| `GET /api/v1/telemetry/samples`、`GET /api/v1/logs` | 参数越界或 epoch 格式无效：422 `invalid_request`；不同/缺失 epoch 从 oldest cursor 恢复，不是 409，详见分页规则。 |
| `POST /api/v1/simulation/start` | 已有连接会话：409 `session_exists`；启动后未确认仿真：409 `operation_unconfirmed`。 |
| `PUT /api/v1/control/output`、`PUT /api/v1/control/setpoints` | 409 `no_device`、`stale_session`、`replay_read_only`、`not_controllable`、`fault_latched`（仿真输出/设定）、`operation_unconfirmed`；设定超范围/精度：422 `invalid_request`。 |
| `PUT /api/v1/control/limits`、`POST /api/v1/control/fault/clear`、`POST /api/v1/settings/presets/{index}/apply` | 非仿真/不可控/错误会话：409 `not_controllable` 等会话冲突；越界限值/索引：422 `invalid_request`；未启用预设：409 `preset_disabled`；结果未确认：409 `operation_unconfirmed`。 |
| `POST /api/v1/recording/start`、`POST /api/v1/recording/stop` | 409 `no_live_telemetry`、`already_recording`、`not_recording`、`no_device`、`stale_session` 或 `replay_read_only`；未确认：409 `operation_unconfirmed`。 |
| `PUT /api/v1/settings/refresh`、`PUT /api/v1/settings/presets/{index}` | 范围/索引/name 非法：422 `invalid_request`。 |
| `POST /api/v1/ble/scan/start`、`POST /api/v1/ble/scan/stop`、`POST /api/v1/settings/save` | busy/重复键等中间件错误；stop 若 watcher 报错或仍处于 Started/Stopping 返回 409 `operation_unconfirmed`，不会伪报 confirmed。 |
| `/api/v1/trigger/*` | 409 `trigger_armed`、`trigger_not_armed`、`no_live_telemetry`、`capture_not_found`、`save_failed`、`stale_session`、`busy`；body/query/rule 校验错误 422 `invalid_request`。 |

常见故障：
1. “页面没有监听/连接拒绝”：启动应用并从 System 页复制本次动态端口；不得尝试默认端口或扫描其他主机。
2. `unauthorized`：token 过期/输错或进程已重启；回到 System 页按需重新复制，再安全更新进程环境。
3. `no_telemetry` / 设备没有有效测量：Device 页选择 DP200 并点“连接并采集 DP200”，待有效样本到达；API 不能连接设备。
4. `stale_session`：重新 GET `/state`，确认会话仍为目标且用户意图仍有效后才发新命令、新幂等键；不要用旧 session 重试。
5. `not_controllable`：查看 `controlSurface`、`hasTelemetry`、是否测量启动；一般 API BLE `canControl=false` 是预期，需专用 DP200 通道。
6. `operation_unknown` / 网络中断 / `operation_unconfirmed`：设备状态可能未知；不自动重发，先从设备面板与只读 API 复核；若仍不确定停止控制并向用户说明。
7. build/startup error：当前 `ApiHost.StartAsync` 通过 `IEndpointRouteBuilder.DataSources` 读取映射路由，并在所有配置来源清除后显式绑定 `IPAddress.Loopback`；已在目标项目执行 Release build 与真实 API 集成检查。遇到本机端口冲突时查看 System 页错误；本 Skill 不假定当前进程已运行，不要连接设备验证 API。

## 离线自检

Bundled client: `python -I -X utf8 scripts/dp200.py --self-test`。仅使用脚本临时建立的本机 loopback 模拟 HTTP handler 与内存 DP200 / trigger 夹具；不访问真实 Power Supply Studio、实机或外网，不使用生产 token。用状态字段模拟自动化运行，检查 DP200 专属 GET/PUT 放行、危险设备写入和普通手动输出/设定值控制被拒绝，不启动自动化；并校验 DP200 设置/预设事务与读回。trigger 覆盖规则字段/枚举与重复 JSON 属性验证、ConnectionLoss 必须为零持续时间、GET/PUT 载荷、armed 配置拦截、canControl=false 的实时会话布防、解除布防/本机 save、严格 query、独立幂等键、样本分页/元数据、业务错误与 busy 不重试。**这不是应用 API 集成测试。**

`ApiHost` 当前映射包含 OpenAPI 在内的全部 33 项操作，8 项 `/api/v1/trigger/*` 路由与契约一致。应用源码/API 回归使用隔离项目：`dotnet run --project D:\BDdwon\1.0.5\PowerSupplyStudio\backend-check\ApiCheck\ApiCheck.csproj --configuration Release`。此检查启动真实 ASP.NET `ApiHost` 与 shipping `MainViewModelApiBackend`，但使用随机 loopback 端口、临时设置/录制目录、注入的假 BLE discovery 和仿真会话；不启动主窗口、不创建 `BluetoothLEAdvertisementWatcher`、不连接设备。覆盖运行时 OpenAPI/33 个操作映射（含契约自身）、Bearer/Host/Origin/CORS/重复键、无设备拒绝、仿真设定和遥测回读、录制目录限制、busy gate、扫描停止失败、日志脱敏、合成 DP200 ACK/回读与 ClearCapacity=0、缺失/畸形写请求体拒绝（不产生默认 0 值下发）、分块超大请求体 413、真实 15 秒 504 和关闭排空。它不是实机/Bluetooth/WPF 用户界面测试；该集成检查不属于本次允许的离线自检范围，本次未运行。

## 未暴露功能（不得猜造接口）

API 不提供 BLE 设备连接/断开、DP200 monitor start/stop、任意 GATT service/characteristic 读写、CCCD 通知订阅、SendRaw/RawWriteUnlocked、任意原始 BLE 命令；禁止用直接 BLE、隐藏 UI hook 或新增 URL 模拟这些 API。不要绕过 `Bluetooth\BleSession.cs` 及 `Bluetooth\Dp200Edit.cs` 的专用 DP200 安全/事务边界。也没有自动化序列创建/运行/停止端点（目前只有 GET automation 状态）、CSV 回放/加载、任意文件上传/下载、仿真负载模型设置、绘图 UI 状态写入。API 录制默认位置固定。不透传非 API 功能。

## 以契约更新

对目标项目维护者：`Api\openapi.json` 是版本化的机器可读来源；由 `OpenApiDocument.cs` 嵌入并通过 `GET /openapi.json` 提供。更新本 Skill 前：

1. 对照目标源码 `Api/openapi.json` 与 `Api/ApiHost.cs` 的实际方法/路由逐一核对；检查 `ApiModels.cs`、`MainViewModelApiBackend.cs`、`ViewModels/MainViewModel.Api.cs` 以及相关 BLE/仿真/录制代码验证字段、限值、安全边界、实际错误分支。
2. 必须将每个 OpenAPI route 与 ASP.NET mapped route 对照；发现不一致时标注文档/契约漂移，绝不臆造任何参数/端点。再对照运行时通过 localhost GET 的契约 (仅在服务启动可用时) 与源契约，准确说明验证是否运行。
3. 更新本 Skill 的功能表、字段、错误码、curl/client 样例、安全边界和配套客户端；从项目根以外的临时模拟端点运行 `python scripts/dp200.py --self-test`，确认没有访问应用或设备。避免运行任何硬件控制写操作作为文档测试。
4. 继续保持主文档 <500 行、复制目录内 `scripts/dp200.py` 相对路径有效、无 token/环境机密。错误码/endpoint/范围只写机器契约或当前实现源码明确可证的内容；标记未验证项目。
